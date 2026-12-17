/**
 * Chaîne complète de création d'un jeu :
 *   offre → fiche du poste → plan déterministe → écriture → contrôles et corrections
 *         → relecture (praticien, débutant, joueur) → révision → contrôles → jeu prêt.
 * Écrite comme un générateur pour afficher la progression en direct, avec un budget de temps
 * (les étapes de qualité facultatives sautent si la génération traîne).
 */
import { makeSlug, validateCartridge, type Cartridge, type Issue, type ValidationResult } from "@press-hire/cartridge";
import { applyPlan, autoBalance, assemble, fixRequirements, repairBrief } from "./brief";
import { ANALYZE_SYSTEM, JobModel, jobSchemaJson, repairJob, requirementsFromJob, type JobModel as Job } from "./job";
import { chainHead, estimateTokens, parseJsonReply, type CallOpts, type Llm, type LlmError } from "./llm";
import { IDEA_ANALYZE_SYSTEM, analyzeIdeaPrompt, ideaOffer, ideaWriteRules, type IdeaOptions } from "./idea";
import { fetchOffer, mergeOffer, MIN_TEXT, type Offer } from "./offer";
import { companyText, researchCompany, type CompanyFacts } from "./company";
import { coerceToSchema } from "./coerce";
import { explainIssue, explainIssues } from "./explain";
import { candidateBlock, cartridgeProfile, extractProfile, matchProfile, offerFromProfile, type CvProfile, type WhyMe } from "./profile";
import { assemble as placePieces, imposePlan, LATER, FRAME_TASK, frameSchemaText, missingPieces, piecesToRewrite, writePieces } from "./compose";
import { designBrief } from "./design";
import { PACKS } from "./packs";
import { PITCH_SYSTEM, Pitch, pitchPrompt, pitchText } from "./pitch";
import { planGame, planSummary, type GamePlan, type Recent } from "./plan";
import {
  CRITIC_SYSTEM, Critique, FRAME_SYSTEM, SYSTEM_PROMPT, analyzePrompt, criticPrompt, needsRevision, repairPrompt, revisePrompt, userPrompt,
  type Critique as CritiqueT,
} from "./prompt";

export interface GenerateInput {
  offerUrl?: string;
  offerText?: string;
  company?: string;
  jobTitle?: string;
  notes?: string;
  contact?: { name: string; role?: string };
  /** mode idée : le jeu part d'une idée et d'options, sans offre d'emploi */
  idea?: IdeaOptions;
  /** mode CV : le jeu raconte le parcours du candidat (et, si une offre est fournie, pourquoi il est fait pour ce poste) */
  cv?: { text: string; showContact?: boolean };
}

export interface GenerateDeps {
  /**
   * Relais entre requêtes (Vercel coupe à 300 s) : chaque étape finie y est rangée et réutilisée à la reprise.
   * À sérialiser en JSON entre deux requêtes.
   */
  memo?: Record<string, unknown>;
  /** numéro du relais (0 = première requête) ; au-delà de MAX_RELAYS on ne passe plus la main */
  relay?: number;
  /** désactive l'écriture par morceaux (un seul gros appel, comme avant la v0.9) */
  oneShot?: boolean;
  llm: Llm;
  fetchImpl?: typeof fetch;
  now?: Date;
  rand?: () => number;
  /** nombre de tours de correction par le modèle */
  maxRepairs?: number;
  /** temps total autorisé (ms) : au-delà de 55 % on saute la relecture, au-delà de 70 % la révision */
  budgetMs?: number;
  /** désactive la relecture (tests, générations rapides) */
  skipCritique?: boolean;
  /** ce qui a servi dans les derniers jeux du compte : formats, mécaniques et boss à ne pas resservir */
  recent?: Recent;
  /** recherche sur l'entreprise (Wikipédia, site officiel) ; false pour la désactiver */
  research?: boolean;
}

export interface Scores { accuracy: number; pedagogy: number; fun: number; wow: number }

export type GenerateEvent =
  | { type: "step"; message: string }
  | { type: "warn"; message: string }
  | { type: "done"; cartridge: Cartridge; slug: string; issues: Issue[]; attempts: number; scores?: Scores; job?: Job; plan?: string[] }
  | { type: "fail"; message: string; issues?: Issue[] }
  /** le temps de cette requête est presque écoulé : l'état est dans deps.memo, relancer avec lui pour continuer */
  | { type: "pause"; message: string };

type Obj = Record<string, unknown>;
/** nombre de relais entre requêtes (chaque requête Vercel dure au plus 300 s) */
export const MAX_RELAYS = 3;
const pick = (o: unknown, ...path: string[]): string | undefined => {
  let cur: unknown = o;
  for (const k of path) cur = cur && typeof cur === "object" ? (cur as Obj)[k] : undefined;
  return typeof cur === "string" && cur.trim() ? cur.trim() : undefined;
};

const errorsOf = (issues: Issue[]) => issues.filter((i) => i.severity === "error");

/** Types de mécanique reconnaissables à leurs champs (quand le modèle oublie « type »). */
const ARCADE_LIKE = ["catch", "whack", "runner", "shooter", "rhythm", "gauge", "sequence"];

/**
 * Dernier recours : retire les niveaux qui portent les erreurs restantes (on garde au moins 2 niveaux,
 * 3 retirés au plus en tout) ; une phase de boss abîmée est retirée s'il en reste 2, sinon remplacée
 * par le mini-jeu d'un niveau sain. Rien si une erreur touche autre chose.
 */
export function salvageBrief(brief: Obj, issues: Issue[], alreadyDropped = 0): { brief: Obj; dropped: string[]; reasons: string[] } | null {
  const errs = errorsOf(issues);
  if (!errs.length) return null;
  const lv = new Set<number>();
  const ph = new Set<number>();
  for (const e of errs) {
    const l = e.path.match(/^levels[.[](\d+)/);
    const p = e.path.match(/^boss[.[]phases[.[](\d+)/);
    if (l) lv.add(Number(l[1]));
    else if (p) ph.add(Number(p[1]));
    else return null;
  }
  const levels = Array.isArray(brief.levels) ? (brief.levels as Obj[]) : [];
  const boss = (brief.boss ?? {}) as Obj;
  const phases = Array.isArray(boss.phases) ? (boss.phases as Obj[]) : [];
  if (alreadyDropped + lv.size > 3 || levels.length - lv.size < 2) return null;
  const name = (o: Obj | undefined) => {
    const t = (o?.title as Obj | undefined)?.fr;
    return typeof t === "string" && t ? ` « ${t.slice(0, 60)} »` : "";
  };
  const out = structuredClone({ ...brief, levels: levels.filter((_, i) => !lv.has(i)) }) as Obj;
  const dropped = [...lv].map((i) => `niveau ${i + 1}${name(levels[i])} retiré`);
  if (ph.size) {
    const keep = phases.filter((_, i) => !ph.has(i));
    if (keep.length >= 2) {
      (out.boss as Obj).phases = structuredClone(keep);
      dropped.push(...[...ph].map((i) => `phase ${i + 1} du boss retirée`));
    } else {
      // pas assez de phases saines : la phase abîmée reprend le mini-jeu d'un niveau sain (d'un autre type)
      const used = new Set(keep.map((p) => String((p.mechanic as Obj | undefined)?.type)));
      const healthy = (out.levels as Obj[]).filter((l) => isObjLike(l.mechanic) && !used.has(String((l.mechanic as Obj).type)));
      healthy.sort((a, b) => Number(ARCADE_LIKE.includes(String((b.mechanic as Obj).type))) - Number(ARCADE_LIKE.includes(String((a.mechanic as Obj).type))));
      const newPhases = structuredClone(phases);
      let h = 0;
      for (const i of [...ph].sort()) {
        const src = healthy[h++];
        if (!src) return null;
        newPhases[i] = { ...newPhases[i], mechanic: structuredClone(src.mechanic), win: structuredClone(src.win) };
        used.add(String((src.mechanic as Obj).type));
        dropped.push(`phase ${i + 1} du boss remplacée par le mini-jeu « ${(src.mechanic as Obj).type} »`);
      }
      (out.boss as Obj).phases = newPhases;
    }
  }
  // la compétence d'un niveau retiré reste rappelée en fin de partie
  fixRequirements(out);
  return { brief: out, dropped, reasons: [...new Set(errs.map(explainIssue))].slice(0, 2) };
}
const isObjLike = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);
const isBalance = (i: Issue) => i.rule.startsWith("balance-") || i.rule === "naive-win";
const onlyBalance = (issues: Issue[]) => errorsOf(issues).every(isBalance);
const anyBalance = (issues: Issue[]) => errorsOf(issues).some(isBalance);

const MECH_FR: Record<string, string> = {
  catch: "attrape-tout", whack: "tape-alerte", gauge: "jauge", sequence: "mémoire", inspection: "inspection", investigation: "enquête",
  triage: "tri", quiz: "quiz", dialogue: "échange", slider: "réglage", wheel: "roue",
  defense: "défense",
  pipes: "tuyaux",
  hunt: "chasse aux risques",
  runner: "course",
  shooter: "tir",
  rhythm: "rythme",
};

export async function* generate(input: GenerateInput, deps: GenerateDeps): AsyncGenerator<GenerateEvent> {
  const now = deps.now ?? new Date();
  const maxRepairs = deps.maxRepairs ?? 2;
  const budget = deps.budgetMs ?? 250_000;
  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;
  // tous les appels aux modèles respectent la même heure limite : la fonction n'est jamais coupée en silence
  const deadline = t0 + budget;
  const base = deps.llm;
  deps = { ...deps, llm: { ...base, name: base.name, complete: (s: string, u: string, o?: CallOpts) => base.complete(s, u, { ...o, deadline }) } as typeof base };
  const timeUp = (e: unknown) => (e as LlmError)?.expired === true;
  const minutes = Math.round(budget / 6000) / 10;
  const memo = deps.memo ?? {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(memo, k);
  const left = () => deadline - Date.now();
  /** on peut encore passer la main à une nouvelle requête */
  const canRelay = (deps.relay ?? 0) < MAX_RELAYS && !!deps.memo;
  const pauseMsg = (what: string) => `Relais ${(deps.relay ?? 0) + 1}/${MAX_RELAYS} : ${what} — on continue dans une nouvelle requête (tout ce qui est fait est gardé).`;

  const idea = input.idea;
  /* 0. mode CV : la fiche profil vérifiée (chaque fait est retrouvé dans le CV) */
  let cvProfile: CvProfile | undefined;
  let whyMe: WhyMe = [];
  // même seuil que la lecture de l'offre : un texte plus court n'est pas une offre exploitable
  const hasOffer = !!(input.offerUrl || (input.offerText && input.offerText.trim().length >= MIN_TEXT));
  if (input.cv) {
    yield { type: "step", message: "Lecture du CV : parcours, compétences, ce que tu as appris (chaque fait est vérifié dans le CV)…" };
    try {
      const v = has("profile") ? { profile: memo.profile as CvProfile, dropped: [] as string[] } : await extractProfile(deps.llm, input.cv.text);
      memo.profile = v.profile;
      cvProfile = v.profile;
      yield { type: "step", message: `Profil vérifié : ${cvProfile.experiences.length} étapes de parcours, ${cvProfile.skills.length} compétences, ${cvProfile.transferable.length} compétences transférables.` };
      if (v.dropped.length) yield { type: "warn", message: `Écarté car introuvable dans le CV : ${v.dropped.slice(0, 4).join(" ; ")}${v.dropped.length > 4 ? "…" : ""}` };
    } catch (e) {
      yield { type: "fail", message: timeUp(e) ? "Temps maximal atteint pendant la lecture du CV. Relance dans quelques minutes." : (e as Error).message };
      return;
    }
    if (!hasOffer) {
      const short = input.offerText?.trim();
      // un texte d'offre trop court pour être analysé seul reste une indication précieuse : on le garde en tête
      input = { ...input, offerText: [short ? `Poste visé : ${short}` : "", offerFromProfile(cvProfile)].filter(Boolean).join("\n\n"), jobTitle: input.jobTitle || cvProfile.headline || undefined, company: input.company };
      yield {
        type: "step",
        message: short
          ? "Texte de l'offre trop court pour une analyse complète : le jeu présente ton profil, orienté vers ce poste (colle l'offre entière pour un « pourquoi moi » détaillé)."
          : "Pas d'offre visée : le jeu présente ton profil et les postes qu'il vise.",
      };
    }
    input = { ...input, notes: [input.notes, candidateBlock(cvProfile, [])].filter(Boolean).join("\n\n") };
  }
  /* 1. l'offre (ou l'idée) */
  let fetched: Offer | null = null;
  if (idea) yield { type: "step", message: "Mode idée : pas d'offre à lire, on part de ton idée et de tes options." };
  else if (input.offerUrl) {
    yield { type: "step", message: "Lecture de la page de l'offre…" };
    try {
      const f = has("fetched") ? (memo.fetched as Awaited<ReturnType<typeof fetchOffer>>) : await fetchOffer(input.offerUrl, deps.fetchImpl);
      memo.fetched = f;
      fetched = f;
      yield { type: "step", message: fetched.source === "jsonld" ? "Offre lue (données structurées de la page)." : `Page lue : ${fetched.text.length} caractères de texte.` };
    } catch (e) {
      yield { type: "warn", message: `Page illisible : ${(e as Error).message}` };
    }
  }
  const offer = idea ? ideaOffer(idea) : mergeOffer(fetched, input.offerText, input.offerUrl);
  if (offer.thin) {
    yield {
      type: "fail",
      message: input.offerUrl
        ? "Le site n'a pas laissé lire l'offre (connexion obligatoire ou page en JavaScript). Colle le texte de l'offre dans le champ prévu et relance."
        : "Il faut le lien de l'offre ou son texte (au moins quelques paragraphes).",
    };
    return;
  }

  /* 2. fiche du poste */
  let job: Job | undefined;
  let plan: GamePlan | undefined;
  let pitch: Pitch | undefined;
  /* 1 bis. fiche entreprise : faits publics pour les clins d'œil (jamais en mode idée) */
  let company: CompanyFacts | null = null;
  const companyName = input.company || offer.company;
  if (!idea && deps.research !== false && companyName) {
    yield { type: "step", message: `Fiche entreprise : recherche de faits publics sur « ${companyName} » (Wikipédia, site officiel)…` };
    company = has("company") ? (memo.company as CompanyFacts | null) : await researchCompany(companyName, { companyUrl: offer.companyUrl, fetchImpl: deps.fetchImpl }).catch(() => null);
    memo.company = company;
    yield company
      ? { type: "step", message: `Fiche entreprise : ${company.sources.map((s) => (s.kind === "wikipedia" ? "Wikipédia" : "site officiel")).join(" + ")}.` }
      : { type: "warn", message: `Aucune source fiable sur « ${companyName} » : pas de clin d'œil à l'entreprise (rien n'est inventé).` };
  }
  const companyBlock = company ? companyText(company) : undefined;
  const allowedSources = new Set(company?.sources.map((s) => s.url) ?? []);

  yield {
    type: "step",
    message: idea ? "Analyse de l'idée : actions du héros, vrais objets du thème, notions à apprendre, grand méchant…" : "Analyse du poste : missions, documents manipulés, indicateurs, pièges…",
  };
  if (has("job")) job = (memo.job as Job | null) ?? undefined;
  else try {
    const raw = idea
      ? await deps.llm.complete(IDEA_ANALYZE_SYSTEM, analyzeIdeaPrompt(idea, jobSchemaJson()), { task: "analyze", temperature: 0.5 })
      : await deps.llm.complete(ANALYZE_SYSTEM, analyzePrompt(offer, input, jobSchemaJson()), { task: "analyze", temperature: 0.3 });
    const parsed = coerceToSchema(JobModel, repairJob(parseJsonReply(raw)));
    if (parsed.success) job = parsed.data;
    else yield { type: "warn", message: `Fiche incomplète (${parsed.error.issues.slice(0, 2).map((i) => i.path.join(".")).join(", ")}) : écriture directe depuis ${idea ? "l'idée" : "l'offre"}.` };
  } catch (e) {
    yield { type: "warn", message: `Analyse impossible (${(e as Error).message.slice(0, 120)}) : écriture directe depuis ${idea ? "l'idée" : "l'offre"}.` };
  }
  memo.job = job ?? null;
  if (cvProfile && job && hasOffer) {
    yield { type: "step", message: "Correspondance : chaque exigence du poste face aux preuves de ton CV…" };
    whyMe = has("whyMe") ? (memo.whyMe as WhyMe) : await matchProfile(deps.llm, cvProfile, job);
    memo.whyMe = whyMe;
    const n = (k: string) => whyMe.filter((w) => w.status === k).length;
    yield { type: "step", message: `Pourquoi toi : ${n("proven")} exigence(s) prouvée(s), ${n("partial")} en partie, ${n("gap")} à développer (dit honnêtement).` };
    input = { ...input, notes: [input.notes?.split("MODE CV — ")[0]?.trim(), candidateBlock(cvProfile, whyMe)].filter(Boolean).join("\n\n") };
  }
  let requirements: ReturnType<typeof requirementsFromJob> | undefined;
  if (job) {
    yield {
      type: "step",
      message: idea
        ? `Univers : « ${job.company} », le joueur est ${job.jobTitle} ; ${job.missions.length} actions, ${job.jargon.length} notion${job.jargon.length > 1 ? "s" : ""} à apprendre.`
        : `Fiche du poste : ${job.missions.length} missions, famille « ${(PACKS[job.family] ?? PACKS.generic).label} »${job.intermediary ? `, client final : ${job.clientSector ?? "à déduire"}` : ""}.`,
    };
    // trois variantes de structure, de formats différents ; le directeur créatif choisit
    const rnd = deps.rand ?? Math.random;
    const base = idea
      ? { levels: idea.levels, mechanics: idea.mechanics, skin: idea.skin, scene: idea.scene, boss: idea.boss, idea: true, difficulty: idea.difficulty }
      : {};
    const variants: GamePlan[] = [];
    if (has("plan")) {
      // reprise : le plan et le concept choisis à la requête précédente (le hasard ne doit pas les changer)
      plan = memo.plan as GamePlan;
      pitch = (memo.pitch as Pitch | null) ?? undefined;
    } else {
    for (let k = 0; k < 3; k++)
      variants.push(planGame(job, { ...base, recent: deps.recent, rand: rnd, avoidFormats: variants.map((v) => v.format) }));
    plan = variants[0]!;
    yield { type: "step", message: `Directeur créatif : choix entre ${variants.map((v) => `« ${v.format} »`).join(", ")} et écriture du concept…` };
    try {
      const raw = await deps.llm.complete(PITCH_SYSTEM, pitchPrompt(job, variants, idea ? offer.text : "", idea ? "idea" : "job"), { task: "pitch", temperature: 0.95 });
      const parsed = coerceToSchema(Pitch, parseJsonReply(raw));
      if (parsed.success) {
        pitch = parsed.data;
        plan = variants[pitch.choice] ?? variants[0]!;
        yield { type: "step", message: `Concept : « ${pitch.title} » — ${pitch.hook.slice(0, 160)}` };
      } else {
        const why = parsed.error.issues[0];
        yield { type: "warn", message: `Concept illisible${why ? ` (${why.path.join(".") || "réponse"} : ${why.message.slice(0, 80)})` : ""} : on garde la première variante.` };
      }
    } catch (e) {
      yield { type: "warn", message: `Concept impossible (${(e as Error).message.slice(0, 100)}) : on garde la première variante.` };
    }
    memo.plan = plan;
    memo.pitch = pitch ?? null;
    }
    requirements = requirementsFromJob(job);
    yield {
      type: "step",
      message: `Plan « ${plan.format} » : ${plan.levels.map((l) => `${l.day.fr} ${MECH_FR[l.mechanic]}${l.entry === "ambush" ? " (embuscade)" : l.entry === "call" ? " (appel)" : ""}${l.modifiers.length ? ` +${l.modifiers.join("+")}` : ""}`).join(" · ")}${plan.boss ? ` · boss ${plan.boss.archetype} : ${plan.boss.phases.map((p) => MECH_FR[p.mechanic]).join(" → ")}` : ""}`,
    };
  }

  /* 3. écriture */
  const user = userPrompt({
    offer, job, plan, requirements, company: input.company, jobTitle: input.jobTitle, notes: input.notes,
    idea: idea ? { rules: ideaWriteRules(idea) } : undefined,
    design: plan ? designBrief({
      format: plan.format,
      mechanics: [...plan.levels.map((l) => l.mechanic), ...(plan.boss?.phases.map((p) => p.mechanic) ?? [])],
      bossArchetype: plan.boss?.archetype,
    }) : undefined,
    concept: pitch ? pitchText(pitch) : undefined,
    companyFacts: companyBlock,
  });
  let slug: string | null = null;
  const days = plan?.levels.map((l) => l.day);
  const pieceName = (p: { kind: "level" | "phase"; index: number; type: string }) =>
    `${p.kind === "level" ? `niveau ${p.index + 1}` : `boss phase ${p.index + 1}`} (${MECH_FR[p.type] ?? p.type})`;
  const tooSlow = `Temps maximal atteint (${minutes} min) avant la fin de l'écriture : les modèles gratuits étaient surchargés ou trop lents. Relance dans quelques minutes.`;

  // Écriture par morceaux (quand un plan existe) : un cadre, puis un petit appel par mini-jeu, en parallèle.
  // Chaque appel tient dans les quotas gratuits ; l'ancien appel d'un seul bloc ne sert plus qu'en secours.
  let reply: string | undefined;
  let composed = false;
  if (plan && !deps.oneShot) {
    const frameUser = userPrompt({
      offer, job, plan, requirements, company: input.company, jobTitle: input.jobTitle, notes: input.notes,
      idea: idea ? { rules: ideaWriteRules(idea) } : undefined,
      design: designBrief({ format: plan.format, mechanics: [], bossArchetype: plan.boss?.archetype }),
      concept: pitch ? pitchText(pitch) : undefined,
      companyFacts: companyBlock,
      schema: frameSchemaText(),
      task: FRAME_TASK,
    });
    const size = estimateTokens(FRAME_SYSTEM) + estimateTokens(frameUser);
    // pas assez de temps pour le cadre dans cette requête : on passe la main (tout ce qui précède est gardé)
    if (!has("frame") && canRelay && left() < 110_000) { yield { type: "pause", message: pauseMsg("on écrit le cadre du jeu") }; return; }
    try {
      let frame: Obj;
      if (has("frame")) frame = structuredClone(memo.frame) as Obj;
      else {
        yield { type: "step", message: `Écriture 1/2 : le cadre du jeu (histoire, variables, niveaux) par ${chainHead(deps.llm, "frame", size)}…` };
        const raw = await deps.llm.complete(FRAME_SYSTEM, frameUser, { task: "frame" });
        frame = repairBrief(parseJsonReply(raw)) as Obj;
        frame = applyPlan(frame, requirements, days, {
          days: true,
          skin: plan.forcedSkin ? plan.skin : undefined,
          scene: plan.forcedScene ? plan.scene : undefined,
          plan,
        });
        // le cadre ne porte que le type des mini-jeux : on impose ceux du plan (variété garantie, sans appel en plus)
        imposePlan(frame, plan);
        memo.frame = structuredClone(frame);
      }
      const todo = missingPieces(frame);
      const key = (t: { kind: string; index: number }) => `piece:${t.kind}:${t.index}`;
      // mini-jeux déjà écrits lors d'une requête précédente
      const kept = todo.filter((t) => has(key(t))).map((t) => ({ ...t, result: memo[key(t)] as { mechanic: Obj; win?: unknown[] } }));
      const rest = todo.filter((t) => !has(key(t)));
      if (kept.length) frame = placePieces(frame, kept);
      if (rest.length) {
        if (canRelay && left() < 75_000) { yield { type: "pause", message: pauseMsg(`${rest.length} mini-jeux à écrire`) }; return; }
        yield { type: "step", message: `Écriture 2/2 : ${rest.length} mini-jeux en parallèle${kept.length ? ` (${kept.length} déjà écrits)` : ""} — ${rest.map(pieceName).join(", ")}…` };
        // on ne lance plus de nouveau mini-jeu quand il ne reste que 50 s : il sera écrit à la requête suivante
        const done = await writePieces(deps.llm, frame, rest, { job, plan, companyFacts: companyBlock, candidate: cvProfile ? candidateBlock(cvProfile, whyMe) : undefined }, 3, canRelay ? deadline - 50_000 : undefined);
        for (const d of done) if (!("error" in d.result)) memo[key(d)] = d.result;
        const late = done.filter((d) => "error" in d.result && (d.result.error === LATER || /temps maximal|trop lent/.test(d.result.error)));
        const ok = done.filter((d) => !("error" in d.result)).length + kept.length;
        if (late.length && canRelay) {
          yield { type: "step", message: `${ok}/${todo.length} mini-jeux écrits.` };
          yield { type: "pause", message: pauseMsg(`${late.length} mini-jeu${late.length > 1 ? "x" : ""} restant${late.length > 1 ? "s" : ""}`) };
          return;
        }
        for (const d of done) if ("error" in d.result) yield { type: "warn", message: `${pieceName(d)} : ${d.result.error.slice(0, 140)}` };
        yield { type: "step", message: `${ok}/${todo.length} mini-jeux écrits.` };
        frame = placePieces(frame, done);
      }
      composed = true;
      reply = JSON.stringify(frame);
    } catch (e) {
      if (timeUp(e)) {
        if (canRelay) { yield { type: "pause", message: pauseMsg("le cadre du jeu n'a pas eu le temps d'arriver") }; return; }
        yield { type: "fail", message: tooSlow };
        return;
      }
      yield { type: "warn", message: `Cadre impossible (${(e as Error).message.slice(0, 140)}) : écriture d'un seul bloc.` };
    }
  }
  if (reply === undefined) {
    const writeSize = estimateTokens(SYSTEM_PROMPT) + estimateTokens(user);
    yield { type: "step", message: `Écriture du jeu par ${chainHead(deps.llm, "write", writeSize)}… (la plus longue étape)` };
    try {
      reply = await deps.llm.complete(SYSTEM_PROMPT, user, { task: "write" });
    } catch (e) {
      yield { type: "fail", message: timeUp(e) ? tooSlow : (e as Error).message };
      return;
    }
  }

  /** Texte du modèle → cartouche valide (corrections automatiques, tours de correction, équilibrage de secours). */
  async function* toCartridge(text: string, repairs: number): AsyncGenerator<GenerateEvent, { cartridge?: Cartridge; issues: Issue[]; brief?: Obj; attempts: number }> {
    let issues: Issue[] = [];
    let briefText = text;
    // dernière version valide : une correction qui abîme le jeu ne doit pas faire perdre un jeu jouable
    let lastGood: { cartridge: Cartridge; issues: Issue[]; brief: Obj; attempts: number } | undefined;
    let lastBrief: Obj | undefined;
    let lastIssues: Issue[] = [];
    for (let attempt = 0; attempt <= repairs; attempt++) {
      let brief: Obj = {};
      try {
        brief = keepSourcedFacts(repairBrief(parseJsonReply(briefText)) as Obj, allowedSources, company?.name);
        brief = applyPlan(brief, requirements, days, {
          days: !!plan,
          skin: plan?.forcedSkin ? plan.skin : undefined,
          scene: plan?.forcedScene ? plan.scene : undefined,
          plan,
        });
      } catch (e) {
        issues = [{ rule: "json", severity: "error", path: "", message: (e as Error).message }];
      }
      if (!slug) {
        const company = idea ? idea.title || job?.company || pick(brief, "design", "title", "fr") || "jeu" : input.company || job?.company || pick(brief, "target", "company", "name") || offer.company || (idea ? "jeu" : "entreprise");
        const title = idea ? idea.hero || job?.jobTitle || ""
          : input.jobTitle || job?.jobTitle || pick(brief, "target", "job", "title") || offer.title || "poste";
        slug = (memo.slug as string | undefined) ?? makeSlug(company, title, deps.rand);
        memo.slug = slug;
      }
      if (Object.keys(brief).length) {
        const r = validateCartridge(assemble(brief, { slug, offerUrl: input.offerUrl, contact: input.contact, now }));
        issues = r.issues;
        const off = r.cartridge && plan ? planIssues(r.cartridge, plan) : [];
        // le plan n'est pas respecté (mécanique remplacée, boss classique) : on redemande tant qu'il reste des tours
        if (r.ok && off.length && attempt < repairs && elapsed() < budget * 0.7) {
          lastGood = { cartridge: r.cartridge!, issues: [...r.issues, ...off.map((i) => ({ ...i, severity: "warning" as const }))], brief, attempts: attempt + 1 };
          issues = [...r.issues, ...off];
          briefText = JSON.stringify(brief);
          yield { type: "step", message: `${off.length} écart${off.length > 1 ? "s" : ""} au plan à corriger (variété des mécaniques)…` };
          try {
            briefText = await deps.llm.complete(SYSTEM_PROMPT, `${user}\n\n${repairPrompt(briefText, off)}`, { task: "repair" });
          } catch (e) {
            yield { type: "warn", message: (e as Error).message };
            return { cartridge: r.cartridge, issues: [...r.issues, ...off.map((i) => ({ ...i, severity: "warning" as const }))], brief, attempts: attempt + 1 };
          }
          continue;
        }
        if (r.ok) return { cartridge: r.cartridge, issues: [...issues, ...off.map((i) => ({ ...i, severity: "warning" as const }))], brief, attempts: attempt + 1 };
        // l'équilibrage se règle sans le modèle : objectifs recalculés par simulation
        if (r.cartridge && anyBalance(r.issues)) {
          yield { type: "step", message: "Réglage automatique de la difficulté…" };
          let cur = r.cartridge;
          let balanced: ValidationResult = r;
          for (let round = 0; round < 3; round++) {
            const ids = errorsOf(balanced.issues)
              .map((i) => {
                const ph = i.path.match(/boss\.phases\[(\d+)\]/);
                if (ph) return `boss-phase-${Number(ph[1]) + 1}`;
                return cur.levels[Number(i.path.match(/levels\[(\d+)\]/)?.[1] ?? -1)]?.id;
              })
              .filter((x): x is string => !!x);
            cur = autoBalance(cur, ids, { singleGoal: round > 0 });
            balanced = validateCartridge(cur);
            if (balanced.ok || !balanced.cartridge || !anyBalance(balanced.issues)) break;
            cur = balanced.cartridge;
          }
          if (balanced.ok && balanced.cartridge) return { cartridge: balanced.cartridge, issues: balanced.issues, brief, attempts: attempt + 1 };
          issues = balanced.issues;
          // le modèle corrige le reste à partir de la version déjà rééquilibrée
          if (balanced.cartridge ?? cur) {
            const { meta: _meta, ...rest } = (balanced.cartridge ?? cur) as unknown as Obj;
            void _meta;
            brief = rest;
          }
        }
        briefText = JSON.stringify(brief);
        lastBrief = brief;
        lastIssues = issues;
      }
      if (attempt === repairs || elapsed() > budget * 0.85) break;
      const n = errorsOf(issues).length;
      // écriture par morceaux : si seuls des mini-jeux sont en cause, on ne réécrit que ceux-là (petits appels)
      const targeted = composed && lastBrief ? piecesToRewrite(issues, lastBrief) : null;
      if (targeted && lastBrief) {
        yield { type: "step", message: `Réécriture ciblée de ${targeted.length} mini-jeu${targeted.length > 1 ? "x" : ""} (${targeted.map(pieceName).join(", ")}) — tour ${attempt + 1}/${repairs}…` };
        const done = await writePieces(deps.llm, lastBrief, targeted, { job, plan, companyFacts: companyBlock, candidate: cvProfile ? candidateBlock(cvProfile, whyMe) : undefined });
        for (const d of done) if ("error" in d.result) yield { type: "warn", message: `${pieceName(d)} : ${d.result.error.slice(0, 140)}` };
        briefText = JSON.stringify(placePieces(lastBrief, done));
        continue;
      }
      yield { type: "step", message: `${n} correction${n > 1 ? "s" : ""} demandée${n > 1 ? "s" : ""} au modèle (tour ${attempt + 1}/${repairs})…` };
      try {
        briefText = await deps.llm.complete(SYSTEM_PROMPT, `${user}\n\n${repairPrompt(briefText, errorsOf(issues))}`, { task: "repair" });
      } catch (e) {
        yield { type: "warn", message: timeUp(e) ? "Temps presque écoulé : on arrête les corrections du modèle et on répare nous-mêmes." : (e as Error).message };
        break;
      }
    }
    if (lastGood) return lastGood;
    // dernier recours sans le modèle : on retire (ou remplace) ce qui reste abîmé, en plusieurs passes,
    // car retirer un niveau cassé peut révéler d'autres défauts que l'erreur de schéma masquait
    if (lastBrief && slug) {
      let cur: Obj = lastBrief;
      let curIssues = lastIssues;
      const dropped: string[] = [];
      const reasons: string[] = [];
      for (let pass = 0; pass < 4; pass++) {
        const saved = salvageBrief(cur, curIssues, dropped.length);
        if (!saved) break;
        dropped.push(...saved.dropped);
        reasons.push(...saved.reasons);
        cur = saved.brief;
        let r = validateCartridge(assemble(cur, { slug, offerUrl: input.offerUrl, contact: input.contact, now }));
        if (!r.ok && r.cartridge && anyBalance(r.issues)) {
          const c = r.cartridge;
          const all = c.levels.map((l) => l.id).concat((c.boss?.phases ?? []).map((_, k) => `boss-phase-${k + 1}`));
          const fixed = autoBalance(c, all, { singleGoal: true });
          r = validateCartridge(fixed);
          const { meta: _m, ...rest } = fixed as unknown as Obj;
          void _m;
          cur = rest;
        }
        if (r.ok && r.cartridge) {
          const why = [...new Set(reasons)].slice(0, 2).join(" ; ");
          yield { type: "warn", message: `Sauvetage : ${dropped.join(", ")} (${why}). Le reste du jeu est complet.` };
          const note: Issue[] = dropped.map((d) => ({ rule: "salvage", severity: "warning", path: "", message: `${d} : ${why}` }));
          return { cartridge: r.cartridge, issues: [...r.issues, ...note], brief: cur, attempts: repairs + 1 };
        }
        curIssues = r.issues;
      }
    }
    return { issues, attempts: repairs + 1 };
  }

  let first = yield* toCartridge(reply, maxRepairs);
  // le jeu reste bloqué : s'il reste du temps, on le fait réécrire entièrement une fois (une autre version, souvent saine)
  if (!first.cartridge && elapsed() < budget * 0.45) {
    const why = explainIssues(first.issues, 2);
    yield { type: "step", message: `Jeu bloqué${why.length ? ` (${why.join(" ; ")})` : ""} : nouvelle écriture complète…` };
    try {
      const again = await deps.llm.complete(SYSTEM_PROMPT, user, { task: "write", temperature: 0.8 });
      const second = yield* toCartridge(again, 1);
      if (second.cartridge) first = second;
    } catch (e) {
      yield { type: "warn", message: `Nouvelle écriture impossible (${(e as Error).message.slice(0, 120)}).` };
    }
  }
  if (!first.cartridge) {
    const why = explainIssues(first.issues);
    yield { type: "fail", message: `Le jeu n'a pas passé les contrôles après corrections${why.length ? ` : ${why.join(" ; ")}` : ""}.`, issues: errorsOf(first.issues) };
    return;
  }
  let best = first;
  let scores: Scores | undefined;

  /* 4. relecture par trois personnages, puis révision */
  if (!deps.skipCritique && elapsed() < budget * 0.55) {
    yield { type: "step", message: idea ? "Relecture par un expert du sujet, un débutant complet et un joueur exigeant…" : "Relecture par un praticien du métier, un débutant complet et un joueur exigeant…" };
    let critique: CritiqueT | undefined;
    try {
      const raw = await deps.llm.complete(CRITIC_SYSTEM, criticPrompt(JSON.stringify(first.brief), job, offer.text, idea ? "idea" : "job", companyBlock), { task: "critique", temperature: 0.2 });
      const parsed = Critique.safeParse(parseJsonReply(raw));
      if (parsed.success) critique = parsed.data;
    } catch (e) {
      yield { type: "warn", message: `Relecture impossible : ${(e as Error).message.slice(0, 120)}` };
    }
    if (critique) {
      scores = critique.scores;
      const s = critique.scores;
      yield { type: "step", message: `Notes : justesse ${s.accuracy}/10 · pédagogie ${s.pedagogy}/10 · plaisir ${s.fun}/10 · waouh ${s.wow}/10.` };
      if (needsRevision(critique) && elapsed() < budget * 0.7) {
        const weak = critique.levels.filter((l) => l.problems.length).length;
        yield { type: "step", message: `Révision : ${weak} niveau${weak > 1 ? "x" : ""} à améliorer, ${critique.global.length} correction${critique.global.length > 1 ? "s" : ""} globale${critique.global.length > 1 ? "s" : ""}…` };
        try {
          const revised = await deps.llm.complete(SYSTEM_PROMPT, `${user}\n\n${revisePrompt(JSON.stringify(first.brief), critique)}`, { task: "revise" });
          const second = yield* toCartridge(revised, 1);
          if (second.cartridge) {
            best = second;
            yield { type: "step", message: "Version révisée retenue." };
          } else yield { type: "warn", message: "La version révisée ne passait pas les contrôles : on garde la première." };
        } catch (e) {
          yield { type: "warn", message: `Révision impossible : ${(e as Error).message.slice(0, 120)}` };
        }
      }
      const notes = [
        `Relecture : justesse ${s.accuracy}/10, pédagogie ${s.pedagogy}/10, plaisir ${s.fun}/10, waouh ${s.wow}/10.`,
        ...critique.global.slice(0, 5),
      ].join("\n");
      best.cartridge = { ...best.cartridge!, review: { ...best.cartridge!.review, notes } };
    }
  }

  if (cvProfile && best.cartridge) {
    best.cartridge = {
      ...best.cartridge,
      profile: cartridgeProfile(cvProfile, whyMe, {
        showContact: !!input.cv?.showContact,
        target: hasOffer ? { job: (job?.jobTitle ?? input.jobTitle ?? "").slice(0, 120), company: (job?.company ?? input.company ?? "").slice(0, 120) } : undefined,
      }),
    };
  }
  yield {
    type: "done",
    cartridge: best.cartridge!,
    slug: slug!,
    issues: best.issues,
    attempts: best.attempts,
    scores,
    job,
    plan: plan ? [planSummary(plan)] : undefined,
  };
}

/** Écarts entre la cartouche écrite et le plan imposé (mécaniques des niveaux et du boss). */
export function planIssues(c: Cartridge, plan: GamePlan): Issue[] {
  const out: Issue[] = [];
  const levels = [...c.levels].sort((a, b) => a.order - b.order);
  plan.levels.forEach((pl, i) => {
    const l = levels[i];
    if (l && l.mechanic.type !== pl.mechanic)
      out.push({ rule: "plan", severity: "error", path: `levels[${c.levels.indexOf(l)}].mechanic`, message: `le plan impose la mécanique "${pl.mechanic}" pour le niveau ${i + 1} (écrit : "${l.mechanic.type}") : réécris ce niveau avec "${pl.mechanic}"` });
  });
  if (plan.boss) {
    if (!c.boss) out.push({ rule: "plan", severity: "error", path: "boss", message: "le plan impose un boss à plusieurs formes (boss.phases)" });
    else if (!c.boss.phases) out.push({ rule: "plan", severity: "error", path: "boss.phases", message: `le plan impose un boss à ${plan.boss.phases.length} phases (${plan.boss.phases.map((p) => p.mechanic).join(", ")}), pas une mécanique unique` });
    else plan.boss.phases.forEach((pp, i) => {
      const ph = c.boss!.phases![i];
      if (ph && ph.mechanic.type !== pp.mechanic)
        out.push({ rule: "plan", severity: "error", path: `boss.phases[${i}].mechanic`, message: `le plan impose "${pp.mechanic}" pour la phase ${i + 1} du boss (écrit : "${ph.mechanic.type}")` });
    });
  }
  return out;
}

/** Ne garde que les faits sur l'entreprise dont la source vient de la recherche (sinon : rien plutôt qu'une invention). */
export function keepSourcedFacts(brief: Obj, allowed: Set<string>, company?: string): Obj {
  const about = brief.about as Obj | undefined;
  if (!about || typeof about !== "object") return brief;
  const facts = Array.isArray(about.facts) ? (about.facts as Obj[]).filter((f) => typeof f.source === "string" && allowed.has(f.source)) : [];
  if (!facts.length || !company) delete brief.about;
  else brief.about = { company: typeof about.company === "string" && about.company ? about.company : company, facts: facts.slice(0, 4) };
  return brief;
}
