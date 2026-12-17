/**
 * Écriture par morceaux.
 *
 * Au lieu d'un appel géant (≈ 42 000 jetons envoyés, ≈ 6 000 attendus) que les modèles gratuits n'encaissent pas,
 * le jeu est écrit en deux temps :
 *   1. un CADRE (histoire, variables, notions, niveaux sans leur mini-jeu) ;
 *   2. un MORCEAU par niveau et par phase de boss : le mini-jeu et son objectif, avec la seule fiche de ce mini-jeu
 *      et la fiche complète de la mission jouée (objets réels, erreurs classiques, indicateur).
 * Chaque morceau tient dans les quotas gratuits, s'écrit en parallèle, et se réécrit seul s'il est raté.
 */
import { z } from "zod";
import { Mechanic, type Issue } from "@press-hire/cartridge";
import { Brief } from "./brief";
import { coerceToSchema } from "./coerce";
import { designSection } from "./design";
import { EXAMPLE_BRIEF, EXAMPLE_BRIEF_ARCADE } from "./example";
import type { JobModel } from "./job";
import { parseJsonReply, type Llm } from "./llm";
import type { GamePlan, PlannedLevel } from "./plan";

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);

/* ---------------- cadre ---------------- */

let frameSchema: string | null = null;
/** Schéma du brief où chaque « mechanic » est réduit à son type (rempli à l'étape suivante). */
export function frameSchemaText(): string {
  if (frameSchema) return frameSchema;
  const json = z.toJSONSchema(Brief, { io: "input", unrepresentable: "any" }) as unknown;
  const walk = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(walk);
    if (!isObj(n)) return n;
    const out: Obj = {};
    for (const [k, v] of Object.entries(n)) {
      if (k === "properties" && isObj(v)) {
        const props: Obj = {};
        for (const [pk, pv] of Object.entries(v)) {
          props[pk] = pk === "mechanic"
            ? { type: "object", description: "À CETTE ÉTAPE : seulement { \"type\": \"<mécanique prévue par le plan>\" }. Le contenu est écrit ensuite." }
            : walk(pv);
        }
        out[k] = props;
      } else out[k] = walk(v);
    }
    return out;
  };
  frameSchema = JSON.stringify(walk(json));
  return frameSchema;
}

export const FRAME_TASK = `ÉTAPE 1 SUR 2 : LE CADRE DU JEU.
Écris le brief JSON complet SAUF le contenu des mini-jeux : pour chaque niveau et chaque phase de boss, "mechanic" vaut seulement
{ "type": "<mécanique prévue par le plan>" } et "win" vaut []. Tout le reste est complet et soigné : design, histoire, state.vars
(une variable dédiée par niveau, start 0, et une par phase de boss), concepts, titres et intros des niveaux, boss, fin.
Les niveaux suivent le plan dans l'ordre, avec le requirementId prévu.`;

/** Les niveaux et phases dont le mini-jeu reste à écrire (ou est incomplet). */
export function missingPieces(frame: Obj): Array<{ kind: "level" | "phase"; index: number; type: string }> {
  const out: Array<{ kind: "level" | "phase"; index: number; type: string }> = [];
  const levels = Array.isArray(frame.levels) ? (frame.levels as Obj[]) : [];
  levels.forEach((l, i) => {
    if (!Mechanic.safeParse(l.mechanic).success) out.push({ kind: "level", index: i, type: String((l.mechanic as Obj | undefined)?.type ?? "") });
  });
  const boss = isObj(frame.boss) ? frame.boss : undefined;
  const phases = boss && Array.isArray(boss.phases) ? (boss.phases as Obj[]) : [];
  phases.forEach((p, i) => {
    if (!Mechanic.safeParse(p.mechanic).success) out.push({ kind: "phase", index: i, type: String((p.mechanic as Obj | undefined)?.type ?? "") });
  });
  return out;
}

/**
 * Impose les mini-jeux du plan : un niveau ou une phase vide, ou dont le mini-jeu n'est pas celui prévu, est remis à
 * { type prévu } et sera écrit en morceau. La variété voulue par le plan est respectée sans correction complète.
 */
export function imposePlan(frame: Obj, plan: GamePlan): void {
  const levels = (Array.isArray(frame.levels) ? frame.levels : []) as Obj[];
  const planned = [...plan.levels].sort((a, b) => a.order - b.order);
  [...levels].sort((a, b) => Number(a.order) - Number(b.order)).forEach((l, i) => {
    const want = planned[i]?.mechanic;
    const m = l.mechanic as Obj | undefined;
    if (want && (m?.type !== want || !Mechanic.safeParse(m).success)) { l.mechanic = { type: want }; l.win = []; }
  });
  const phases = (isObj(frame.boss) && Array.isArray(frame.boss.phases) ? frame.boss.phases : []) as Obj[];
  phases.forEach((p, i) => {
    const want = plan.boss?.phases[i]?.mechanic;
    const m = p.mechanic as Obj | undefined;
    if (want && (m?.type !== want || !Mechanic.safeParse(m).success)) { p.mechanic = { type: want }; p.win = []; }
  });
}

/* ---------------- morceaux ---------------- */

export const PIECE_SYSTEM = `Tu es le game designer d'un studio de jeux rétro ET un praticien expérimenté du métier visé.
Tu écris UN SEUL mini-jeu d'un jeu de candidature 8-bit qui fait vivre le vrai travail du poste.
Tu réponds uniquement par un objet JSON : { "mechanic": { … }, "win": [ … ] }.

RÈGLES DU CONTENU
- Chaque élément (objet, dossier, question, réplique, note…) est un VRAI élément du métier, écrit comme on le verrait à l'écran,
  avec des valeurs plausibles. Utilise les objets réels, la décision et les erreurs classiques de la mission fournie.
- Les mauvaises réponses sont les erreurs que font vraiment les débutants (pas des absurdités). Chaque "why" explique en une phrase.
- Textes en français ET en anglais ({ "fr": …, "en": … }), courts et punchy, humour bienveillant, jamais de moquerie de l'entreprise.
- Ne cite aucun fait sur l'entreprise qui ne figure pas dans le contexte.

RÈGLES DE L'ÉQUILIBRAGE (vérifiées par simulation)
- Les effets (onCorrect, onHit, onGood, onWrong, onBad, onMiss…) font bouger la variable DÉDIÉE au niveau : les bonnes actions la font
  monter, les mauvaises la font baisser. Une mauvaise action ne doit jamais être gratuite.
- "win" porte sur cette variable dédiée, avec "scope": "level", et vaut environ 70 % du meilleur score possible : un joueur parfait
  gagne toujours, mais cliquer sur tout, ne rien faire ou répondre toujours la même chose ne gagne pas.
- Bonnes réponses réparties : pas toujours au même endroit, pas toutes du même côté.
- Respecte strictement le schéma : nombres d'éléments, longueurs de texte, identifiants.`;

/** Un exemple réel de mini-jeu du même type, s'il en existe un (forme seulement). */
function exampleOf(type: string): string {
  for (const b of [EXAMPLE_BRIEF_ARCADE, EXAMPLE_BRIEF] as unknown as Obj[]) {
    const levels = (Array.isArray(b.levels) ? b.levels : []) as Obj[];
    const phases = isObj(b.boss) && Array.isArray(b.boss.phases) ? (b.boss.phases as Obj[]) : [];
    const hit = [...levels, ...phases].find((l) => (l.mechanic as Obj | undefined)?.type === type);
    if (hit) return JSON.stringify({ mechanic: hit.mechanic, win: hit.win });
  }
  return "";
}

const schemaCache = new Map<string, string>();
function mechanicSchema(type: string): string {
  if (!schemaCache.has(type)) {
    const opt = Mechanic.options.find((o) => (o.shape.type as unknown as { value: string }).value === type);
    schemaCache.set(type, opt ? JSON.stringify(z.toJSONSchema(opt, { io: "input", unrepresentable: "any" })) : "");
  }
  return schemaCache.get(type)!;
}

export interface PieceContext {
  frame: Obj;
  kind: "level" | "phase";
  index: number;
  type: string;
  job?: JobModel;
  plan?: GamePlan;
  companyFacts?: string;
  /** mode CV : le héros est le candidat, son parcours vérifié */
  candidate?: string;
  /** erreurs du tour précédent, pour une réécriture ciblée */
  issues?: Issue[];
}

const fr = (x: unknown) => (isObj(x) ? String(x.fr ?? "") : typeof x === "string" ? x : "");

export function piecePrompt(c: PieceContext): string {
  const f = c.frame;
  const design = isObj(f.design) ? f.design : {};
  const state = isObj(f.state) ? f.state : {};
  const vars = (Array.isArray(state.vars) ? state.vars : []) as Obj[];
  const concepts = ((Array.isArray(f.concepts) ? f.concepts : []) as Obj[]).map((k) => ({ id: k.id, label: fr(k.label) }));
  const levels = (Array.isArray(f.levels) ? f.levels : []) as Obj[];
  const boss = isObj(f.boss) ? f.boss : {};
  const phases = (Array.isArray(boss.phases) ? boss.phases : []) as Obj[];
  const target = c.kind === "level" ? levels[c.index] : phases[c.index];
  const planned: PlannedLevel | undefined = c.kind === "level"
    ? [...(c.plan?.levels ?? [])].sort((a, b) => a.order - b.order)[c.index]
    : undefined;
  const reqId = String(target?.requirementId ?? planned?.requirementId ?? "");
  const mission = c.job?.missions.find((m) => m.id === planned?.missionId || m.id === reqId)
    ?? (c.kind === "phase" ? c.job?.missions[c.index % Math.max(1, c.job.missions.length)] : undefined);
  const mods = c.kind === "level" ? planned?.modifiers ?? [] : c.plan?.boss?.phases[c.index]?.modifiers ?? [];
  const tips = designSection("mechanics", c.type)?.body ?? "";
  const example = exampleOf(c.type);
  const who = c.kind === "level"
    ? `NIVEAU ${c.index + 1} : « ${fr(target?.title)} »\nIntro : ${fr(target?.intro)}`
    : `BOSS « ${fr(boss.name)} », PHASE ${c.index + 1} sur ${phases.length}${target?.intro ? `\nIntro : ${fr(target.intro)}` : ""}\nLe boss est le point de douleur du poste : ${c.plan?.boss?.painPoint ?? fr(boss.intro)}`;
  const dedicated = vars.filter((v) => Number(v.start) === 0).map((v) => v.id);
  return `MINI-JEU À ÉCRIRE : "${c.type}"${mods.length ? ` (modificateurs : ${mods.join(", ")})` : ""}

SCHÉMA JSON DE "mechanic" (respecte-le strictement) :
${mechanicSchema(c.type)}

CONSEILS DE GAME DESIGN POUR CE MINI-JEU :
${tips.slice(0, 1400)}
${example ? `\nEXEMPLE DE FORME (autre métier, NE COPIE PAS le contenu) :\n${example}\n` : ""}
LE JEU : « ${fr(design.title)} » — ${fr(design.tagline)}
Variables (id, libellé, départ, min, max) : ${JSON.stringify(vars.map((v) => [v.id, fr(v.label), v.start, v.min, v.max]))}
Variables dédiées disponibles (départ 0) : ${dedicated.join(", ") || "(aucune : utilise la variable la plus proche du thème)"}
Notions du jeu (conceptId possibles) : ${JSON.stringify(concepts)}

${who}
${mission ? `
MISSION JOUÉE (fiche du poste) :
- ${mission.label} — décision : ${mission.decision}
- Travail bien fait : ${mission.goodOutcome}
- Objets réels manipulés : ${mission.artifacts.join(" | ")}
- Erreurs classiques des débutants : ${mission.pitfalls.join(" | ")}
- Indicateur : ${mission.kpi.name} (${mission.kpi.definition})
` : ""}${c.candidate ? `\n${c.candidate.slice(0, 2500)}\nDans ce mini-jeu, rattache la mission à l'étape du parcours qui l'a préparée (sans rien inventer).\n` : ""}${c.job?.jargon.length ? `Jargon du métier : ${c.job.jargon.slice(0, 8).map((j) => j.term).join(", ")}\n` : ""}${c.companyFacts ? `\n${c.companyFacts.slice(0, 900)}\n` : ""}${c.issues?.length ? `
TA VERSION PRÉCÉDENTE A ÉTÉ REFUSÉE POUR CES RAISONS, corrige-les :
${c.issues.slice(0, 10).map((i) => `- ${i.path} : ${i.message}`).join("\n")}
` : ""}
Écris maintenant l'objet JSON { "mechanic": …, "win": [ … ] } de ce mini-jeu.`;
}

const Piece = z.object({ mechanic: Mechanic, win: z.array(z.any()).min(1) });

/** Lit la réponse d'un morceau ; accepte aussi un mini-jeu seul (sans objectif). */
export function readPiece(text: string, type: string): { mechanic: Obj; win?: unknown[] } | { error: string } {
  let raw: unknown;
  try { raw = parseJsonReply(text); } catch (e) { return { error: (e as Error).message }; }
  if (isObj(raw) && !("mechanic" in raw) && "type" in raw) raw = { mechanic: raw };
  if (isObj(raw) && isObj(raw.mechanic) && typeof raw.mechanic.type !== "string") raw.mechanic.type = type;
  if (isObj(raw) && isObj(raw.mechanic) && raw.mechanic.type !== type)
    return { error: `mauvais mini-jeu : "${String(raw.mechanic.type)}" au lieu de "${type}"` };
  const r = coerceToSchema(Piece, raw);
  if (r.success) return { mechanic: r.data.mechanic as Obj, win: r.data.win };
  // le mini-jeu est bon mais l'objectif manque : l'équilibrage automatique le fixera
  const m = isObj(raw) ? coerceToSchema(Mechanic, raw.mechanic) : undefined;
  if (m?.success) return { mechanic: m.data as Obj };
  const why = r.error.issues.slice(0, 3).map((i) => `${i.path.join(".")} : ${i.message}`).join(" ; ");
  return { error: why || "réponse illisible" };
}

/** Écrit un morceau : un appel, et une seconde chance avec les erreurs de lecture si la première réponse est illisible. */
export async function writePiece(llm: Llm, c: PieceContext, spread = 0): Promise<{ mechanic: Obj; win?: unknown[] } | { error: string }> {
  let ctx = c;
  let last: { error: string } = { error: "aucune réponse" };
  for (let k = 0; k < 2; k++) {
    try {
      const reply = await llm.complete(PIECE_SYSTEM, piecePrompt(ctx), { task: "piece", temperature: 0.8, spread });
      const p = readPiece(reply, c.type);
      if (!("error" in p)) return p;
      last = p;
      ctx = { ...c, issues: [{ rule: "schema", severity: "error", path: "mechanic", message: p.error }] };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }
  return last;
}

/** Marque d'un mini-jeu pas lancé faute de temps : il sera écrit à la requête suivante. */
export const LATER = "__plus_tard__";

/** Écrit tous les morceaux manquants, quelques-uns à la fois (aucun nouveau lancé après stopAt). */
export async function writePieces(
  llm: Llm,
  frame: Obj,
  todo: Array<{ kind: "level" | "phase"; index: number; type: string; issues?: Issue[] }>,
  base: Omit<PieceContext, "frame" | "kind" | "index" | "type" | "issues">,
  concurrency = 3,
  stopAt?: number,
): Promise<Array<{ kind: "level" | "phase"; index: number; type: string; result: { mechanic: Obj; win?: unknown[] } | { error: string } }>> {
  const out: Array<{ kind: "level" | "phase"; index: number; type: string; result: { mechanic: Obj; win?: unknown[] } | { error: string } }> = [];
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const n = next++;
      const t = todo[n]!;
      if (stopAt && Date.now() > stopAt) { out.push({ ...t, result: { error: LATER } }); continue; }
      const result = await writePiece(llm, { ...base, frame, ...t }, n);
      out.push({ ...t, result });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  return out;
}

/**
 * Rebranche un morceau sur le cadre : une variable inconnue (erreur fréquente des modèles) devient la variable dédiée
 * à ce niveau ou à cette phase, une notion inconnue est retirée. Renvoie le nombre de corrections.
 */
export function bindPiece(frame: Obj, kind: "level" | "phase", index: number, piece: { mechanic: Obj; win?: unknown[] }): number {
  const state = isObj(frame.state) ? frame.state : {};
  const vars = ((Array.isArray(state.vars) ? state.vars : []) as Obj[]).map((v) => ({ id: String(v.id), start: Number(v.start) }));
  if (!vars.length) return 0;
  const known = new Set(vars.map((v) => v.id));
  const concepts = new Set(((Array.isArray(frame.concepts) ? frame.concepts : []) as Obj[]).map((k) => String(k.id)));
  const levels = (Array.isArray(frame.levels) ? frame.levels : []) as Obj[];
  // variable dédiée : la k-ième variable de départ 0 (niveaux d'abord, puis phases), sinon la première
  const zero = vars.filter((v) => v.start === 0).map((v) => v.id);
  const k = kind === "level" ? index : levels.length + index;
  const dedicated = zero.length ? zero[k % zero.length]! : vars[0]!.id;
  let fixes = 0;
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!isObj(n)) return;
    if (typeof n.var === "string" && !known.has(n.var)) { n.var = dedicated; fixes++; }
    if (typeof n.conceptId === "string" && concepts.size && !concepts.has(n.conceptId)) { delete n.conceptId; fixes++; }
    for (const v of Object.values(n)) walk(v);
  };
  walk(piece.mechanic);
  if (piece.win) walk(piece.win);
  return fixes;
}

/** Pose les morceaux écrits dans le cadre (un morceau raté laisse le mini-jeu incomplet : le sauvetage s'en charge). */
export function assemble(frame: Obj, pieces: Array<{ kind: "level" | "phase"; index: number; result: { mechanic: Obj; win?: unknown[] } | { error: string } }>): Obj {
  const out = structuredClone(frame);
  const levels = (Array.isArray(out.levels) ? out.levels : []) as Obj[];
  const phases = (isObj(out.boss) && Array.isArray(out.boss.phases) ? out.boss.phases : []) as Obj[];
  for (const p of pieces) {
    if ("error" in p.result) continue;
    const target = p.kind === "level" ? levels[p.index] : phases[p.index];
    if (!target) continue;
    const piece = structuredClone(p.result);
    bindPiece(out, p.kind, p.index, piece);
    target.mechanic = piece.mechanic;
    if (piece.win?.length) target.win = piece.win;
  }
  return out;
}

/** Les erreurs qui ne touchent que des niveaux ou des phases de boss, regroupées par morceau (sinon rien). */
export function piecesToRewrite(issues: Issue[], frame: Obj): Array<{ kind: "level" | "phase"; index: number; type: string; issues: Issue[] }> | null {
  const errs = issues.filter((i) => i.severity === "error");
  if (!errs.length) return null;
  const by = new Map<string, { kind: "level" | "phase"; index: number; type: string; issues: Issue[] }>();
  const levels = (Array.isArray(frame.levels) ? frame.levels : []) as Obj[];
  const phases = (isObj(frame.boss) && Array.isArray(frame.boss.phases) ? frame.boss.phases : []) as Obj[];
  for (const e of errs) {
    const l = e.path.match(/^levels[.[](\d+)/);
    const p = e.path.match(/^boss[.[]phases[.[](\d+)/);
    if (!l && !p) return null;
    const kind = l ? "level" : "phase";
    const index = Number((l ?? p)![1]);
    const target = kind === "level" ? levels[index] : phases[index];
    const type = String((target?.mechanic as Obj | undefined)?.type ?? "");
    if (!type) return null;
    const key = `${kind}${index}`;
    if (!by.has(key)) by.set(key, { kind, index, type, issues: [] });
    by.get(key)!.issues.push(e);
  }
  return [...by.values()];
}
