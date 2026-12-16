/**
 * Mode CV : du CV à une fiche profil vérifiée.
 *
 * Le modèle extrait le parcours en CITANT le CV pour chaque fait ; le code vérifie ensuite chaque citation dans le texte
 * du CV et écarte tout ce qui n'y figure pas. Les écrans Parcours et « Pourquoi moi » sont remplis par le code à partir
 * de cette fiche : rien d'inventé ne peut s'y glisser.
 */
import { z } from "zod";
import type { Cartridge } from "@press-hire/cartridge";
import { coerceToSchema } from "./coerce";
import type { JobModel } from "./job";
import { requirementsFromJob } from "./job";
import { parseJsonReply, type Llm } from "./llm";

/* ---------------- ce que le modèle extrait ---------------- */

const Quote = z.string().max(300);
export const CvProfile = z.object({
  name: z.string().min(1).max(60),
  headline: z.string().max(160).default(""),
  summary: z.string().max(600).default(""),
  experiences: z.array(z.object({
    id: z.string().min(1).max(40),
    kind: z.enum(["job", "education", "project"]).default("job"),
    title: z.string().min(1).max(120),
    org: z.string().max(120).default(""),
    period: z.string().max(60).default(""),
    did: z.array(z.string().max(200)).max(6).default([]),
    learned: z.array(z.string().max(200)).max(5).default([]),
    skills: z.array(z.string().max(60)).max(10).default([]),
    quote: Quote,
  })).min(1).max(14),
  skills: z.array(z.object({
    name: z.string().min(1).max(60),
    kind: z.enum(["hard", "soft", "tool", "language"]).default("hard"),
    evidence: z.array(z.string().max(40)).max(6).default([]),
  })).max(30).default([]),
  transferable: z.array(z.object({
    from: z.string().max(160),
    to: z.string().max(160),
    evidence: z.array(z.string().max(40)).max(4).default([]),
  })).max(8).default([]),
  traits: z.array(z.object({ trait: z.string().max(60), quote: Quote })).max(6).default([]),
  links: z.object({
    email: z.string().max(120).optional(),
    portfolio: z.string().max(300).optional(),
    linkedin: z.string().max(300).optional(),
    github: z.string().max(300).optional(),
  }).default({}),
});
export type CvProfile = z.infer<typeof CvProfile>;

export const PROFILE_SYSTEM = `Tu es un recruteur expérimenté et rigoureux. Tu lis un CV et tu en tires une fiche profil FIDÈLE.
Règle absolue : n'invente rien. Chaque expérience et chaque trait porte une citation ("quote") copiée MOT POUR MOT du CV
(une phrase ou un morceau de phrase, 8 à 40 mots). Si une information n'est pas dans le CV, elle n'est pas dans la fiche.
"name" : le prénom et le nom tels qu'écrits en tête du CV (ou le prénom seul s'il n'y a que lui).
"learned" : ce que la personne a appris ou maîtrisé dans ce poste, déduit honnêtement de ce qu'elle y a fait.
"transferable" : compétences d'un ancien métier utiles dans le métier visé (ex. : gestion d'incidents ferroviaires → astreinte data),
chacune rattachée aux expériences qui la prouvent ("evidence" = ids d'expériences).
"skills" : outils, savoir-faire et qualités, chacun rattaché aux expériences où il apparaît.
"links" : uniquement ce qui est écrit dans le CV.
Réponds uniquement par l'objet JSON.`;

export function profilePrompt(cvText: string): string {
  return `SCHÉMA JSON ATTENDU :
${JSON.stringify(z.toJSONSchema(CvProfile, { io: "input", unrepresentable: "any" }))}

CV (texte extrait du document) :
"""
${cvText.slice(0, 14000)}
"""

Écris la fiche profil JSON.`;
}

/* ---------------- vérification des citations ---------------- */

const norm = (s: string) =>
  s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9+#.]+/g, " ").trim();

/** Une citation est retrouvée si au moins 70 % de ses mots (de 3 lettres et plus) sont dans le CV, dans l'ordre approximatif. */
export function quoteFound(quote: string, cvNorm: string): boolean {
  const words = norm(quote).split(" ").filter((w) => w.length >= 3);
  if (words.length < 3) return false;
  // fenêtres de 3 mots consécutifs retrouvées telles quelles : signe d'une vraie citation, pas d'une paraphrase
  let hits = 0;
  for (let i = 0; i + 2 < words.length; i++) if (cvNorm.includes(`${words[i]} ${words[i + 1]} ${words[i + 2]}`)) hits++;
  const windows = Math.max(1, words.length - 2);
  const present = words.filter((w) => cvNorm.includes(w)).length / words.length;
  return present >= 0.7 && hits / windows >= 0.35;
}

/** Un nom (poste, entreprise, compétence) est présent si tous ses mots significatifs figurent dans le CV. */
export function nameFound(name: string, cvNorm: string): boolean {
  const words = norm(name).split(" ").filter((w) => w.length >= 2);
  return words.length > 0 && words.every((w) => cvNorm.includes(w));
}

export interface VerifiedProfile { profile: CvProfile; dropped: string[] }

/** Écarte tout ce que le CV ne prouve pas. */
export function verifyProfile(p: CvProfile, cvText: string): VerifiedProfile {
  const cv = norm(cvText);
  const dropped: string[] = [];
  const experiences = p.experiences.filter((e) => {
    const ok = quoteFound(e.quote, cv) && nameFound(e.title, cv) && (!e.org || nameFound(e.org, cv));
    if (!ok) dropped.push(`expérience « ${e.title}${e.org ? ` — ${e.org}` : ""} » (introuvable dans le CV)`);
    return ok;
  });
  const ids = new Set(experiences.map((e) => e.id));
  const skills = p.skills
    .map((s) => ({ ...s, evidence: s.evidence.filter((id) => ids.has(id)) }))
    .filter((s) => {
      // une compétence est un nom court (« Python », « gestion de crise »), pas une phrase recopiée
      if (s.name.trim().split(/\s+/).length > 5) { dropped.push(`compétence « ${s.name.slice(0, 40)}… » (phrase, pas une compétence)`); return false; }
      const ok = nameFound(s.name, cv) || s.evidence.length > 0;
      if (!ok) dropped.push(`compétence « ${s.name} » (absente du CV)`);
      return ok;
    });
  const transferable = p.transferable
    .map((t) => ({ ...t, evidence: t.evidence.filter((id) => ids.has(id)) }))
    .filter((t) => t.evidence.length > 0);
  const traits = p.traits.filter((t) => {
    const ok = quoteFound(t.quote, cv);
    if (!ok) dropped.push(`trait « ${t.trait} » (citation introuvable)`);
    return ok;
  });
  // liens : seulement s'ils sont écrits dans le CV
  const raw = cvText.toLowerCase();
  const links = Object.fromEntries(
    Object.entries(p.links).filter(([, v]) => typeof v === "string" && v && raw.includes(v.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, ""))),
  ) as CvProfile["links"];
  return { profile: { ...p, name: nameFound(p.name, cv) ? p.name : "Le candidat", experiences, skills, transferable, traits, links }, dropped };
}

export async function extractProfile(llm: Llm, cvText: string): Promise<VerifiedProfile> {
  const reply = await llm.complete(PROFILE_SYSTEM, profilePrompt(cvText), { task: "analyze", temperature: 0.2 });
  const parsed = coerceToSchema(CvProfile, parseJsonReply(reply));
  if (!parsed.success) {
    const why = parsed.error.issues.slice(0, 2).map((i) => `${i.path.join(".")} : ${i.message}`).join(" ; ");
    throw new Error(`CV illisible pour le modèle (${why})`);
  }
  const v = verifyProfile(parsed.data, cvText);
  if (!v.profile.experiences.length) throw new Error("Aucune expérience du CV n'a pu être vérifiée : le texte du CV est peut-être mal extrait (PDF scanné ?).");
  return v;
}

/* ---------------- exigences de l'offre ↔ preuves du CV ---------------- */

const Match = z.object({
  matches: z.array(z.object({
    requirementId: z.string(),
    status: z.enum(["proven", "partial", "gap"]),
    argument: z.string().max(280),
    evidence: z.array(z.string()).max(4).default([]),
  })).max(12),
});

export const MATCH_SYSTEM = `Tu es un recruteur honnête. Pour chaque exigence du poste, dis si le profil la PROUVE (expérience qui le montre),
la prouve EN PARTIE (compétence proche ou transférable) ou pas (manque, à développer). "evidence" = ids d'expériences du profil.
"argument" : une phrase, à la première personne du candidat, concrète, sans enjoliver ; pour un manque, comment il compte le combler
à partir de ce qu'il sait déjà faire. Jamais d'expérience qui n'est pas dans le profil. Réponds uniquement par l'objet JSON.`;

export function matchPrompt(p: CvProfile, job: JobModel): string {
  const reqs = requirementsFromJob(job).map((r) => ({ id: r.id, exigence: r.label.fr, priorite: r.priority }));
  const exps = p.experiences.map((e) => ({ id: e.id, poste: e.title, org: e.org, fait: e.did, appris: e.learned, competences: e.skills }));
  return `SCHÉMA : ${JSON.stringify(z.toJSONSchema(Match, { io: "input", unrepresentable: "any" }))}

POSTE VISÉ : ${job.jobTitle}${job.company ? ` chez ${job.company}` : ""}
EXIGENCES : ${JSON.stringify(reqs)}

PROFIL (vérifié) : ${JSON.stringify({ nom: p.name, titre: p.headline, experiences: exps, transferables: p.transferable })}

Écris l'objet JSON des correspondances.`;
}

export type WhyMe = NonNullable<Cartridge["profile"]>["whyMe"];

export async function matchProfile(llm: Llm, p: CvProfile, job: JobModel): Promise<WhyMe> {
  const reqs = requirementsFromJob(job);
  const ids = new Set(p.experiences.map((e) => e.id));
  try {
    const reply = await llm.complete(MATCH_SYSTEM, matchPrompt(p, job), { task: "check", temperature: 0.2 });
    const r = coerceToSchema(Match, parseJsonReply(reply));
    if (r.success) {
      return r.data.matches
        .map((m) => {
          const req = reqs.find((x) => x.id === m.requirementId);
          if (!req) return null;
          const evidence = m.evidence.filter((id) => ids.has(id));
          // « prouvé » sans preuve vérifiée : rétrogradé, on n'affirme rien qu'on ne montre pas
          const status = m.status === "proven" && !evidence.length ? "partial" : m.status;
          return { requirement: req.label.fr.slice(0, 160), status, argument: m.argument.slice(0, 280), evidence };
        })
        .filter((x): x is NonNullable<typeof x> => !!x)
        .slice(0, 12);
    }
  } catch { /* repli ci-dessous */ }
  return keywordMatch(p, job);
}

/** Repli sans modèle : rapproche exigences et expériences par mots communs. */
export function keywordMatch(p: CvProfile, job: JobModel): WhyMe {
  return requirementsFromJob(job).slice(0, 12).map((r) => {
    const words = norm(r.label.fr).split(" ").filter((w) => w.length >= 4);
    const hits = p.experiences.filter((e) => {
      const text = norm([e.title, ...e.did, ...e.learned, ...e.skills].join(" "));
      return words.some((w) => text.includes(w));
    });
    return {
      requirement: r.label.fr.slice(0, 160),
      status: hits.length ? "partial" as const : "gap" as const,
      argument: hits.length ? `Je l'ai pratiqué en tant que ${hits[0]!.title}${hits[0]!.org ? ` (${hits[0]!.org})` : ""}.` : "Point à développer, en m'appuyant sur ce que je sais déjà faire.",
      evidence: hits.slice(0, 3).map((e) => e.id),
    };
  });
}

/* ---------------- vers le jeu ---------------- */

/** Offre fictive tirée du profil, quand aucune offre n'est fournie (le jeu présente alors le profil lui-même). */
export function offerFromProfile(p: CvProfile): string {
  const exp = p.experiences.slice(0, 6).map((e) => `- ${e.title}${e.org ? ` (${e.org})` : ""} : ${e.did.join(" ; ")}`).join("\n");
  return `Poste : ${p.headline || "le prochain poste de " + p.name}
Missions (celles que la personne a déjà menées et veut continuer) :
${exp}
Compétences : ${p.skills.map((s) => s.name).join(", ")}`;
}

/** Consigne d'écriture : le héros est le candidat, chaque niveau s'appuie sur une étape vraie de son parcours. */
export function candidateBlock(p: CvProfile, whyMe: WhyMe): string {
  const steps = p.experiences.map((e) => ({ id: e.id, poste: e.title, org: e.org, periode: e.period, appris: e.learned }));
  return `MODE CV — LE HÉROS EST LE CANDIDAT : ${p.name}${p.headline ? ` (${p.headline})` : ""}.
Le jeu raconte son parcours et montre pourquoi il est la bonne personne pour le poste. Chaque niveau s'ouvre sur une étape VRAIE
de son parcours (ci-dessous) qui lui a appris ce que la mission demande ; le joueur (le recruteur) vit la mission avec ses réflexes.
N'invente AUCUN employeur, diplôme, date, chiffre ou réalisation : seulement ce qui figure ici. Ton chaleureux, fier sans fanfaronner.
Parcours vérifié : ${JSON.stringify(steps)}
Compétences transférables : ${JSON.stringify(p.transferable.map((t) => `${t.from} → ${t.to}`))}
${whyMe.length ? `Exigences du poste face au profil : ${JSON.stringify(whyMe.map((w) => `${w.status === "proven" ? "PROUVÉ" : w.status === "partial" ? "PARTIEL" : "À DÉVELOPPER"} : ${w.requirement}`))}
Le boss est le grand défi du poste ; la fin montre que le candidat a ce qu'il faut pour le relever.` : ""}`;
}

/** La section « profil » du jeu, remplie par le code (jamais par le modèle). */
export function cartridgeProfile(
  p: CvProfile,
  whyMe: WhyMe,
  opts: { showContact: boolean; target?: { job: string; company: string } },
): NonNullable<Cartridge["profile"]> {
  const slugId = (s: string, i: number) => (s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || `etape_${i}`).slice(0, 40);
  const idMap = new Map(p.experiences.map((e, i) => [e.id, slugId(e.id, i)]));
  const ids = (xs: string[]) => xs.map((x) => idMap.get(x)).filter((x): x is string => !!x);
  return {
    name: p.name.slice(0, 60),
    headline: p.headline.slice(0, 160),
    summary: p.summary.slice(0, 600),
    timeline: p.experiences.slice(0, 14).map((e) => ({
      id: idMap.get(e.id)!,
      kind: e.kind,
      title: e.title.slice(0, 120),
      org: e.org.slice(0, 120),
      period: e.period.slice(0, 60),
      learned: e.learned.slice(0, 5).map((x) => x.slice(0, 200)),
      skills: e.skills.slice(0, 10).map((x) => x.slice(0, 60)),
      quote: e.quote.slice(0, 300),
    })),
    skills: p.skills.slice(0, 30).map((s) => ({ name: s.name.slice(0, 60), kind: s.kind, evidence: ids(s.evidence) })),
    transferable: p.transferable.slice(0, 8).map((t) => ({ from: t.from.slice(0, 160), to: t.to.slice(0, 160), evidence: ids(t.evidence) })),
    traits: p.traits.slice(0, 6).map((t) => ({ trait: t.trait.slice(0, 60), quote: t.quote.slice(0, 240) })),
    whyMe: whyMe.map((w) => ({ ...w, evidence: ids(w.evidence) })),
    target: opts.target,
    links: opts.showContact ? p.links : { portfolio: p.links.portfolio, github: p.links.github, linkedin: p.links.linkedin },
  };
}
