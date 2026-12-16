import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Cartridge as CartridgeSchema } from "@press-hire/cartridge";
import { generate, EXAMPLE_BRIEF_ARCADE, EXAMPLE_JOB, PROFILE_SYSTEM, MATCH_SYSTEM, verifyProfile, quoteFound, type GenerateEvent } from "../src";

/** CV fictif (personne inventée). */
const CV = `Camille Martin
Analyste data en reconversion — camille.martin@example.org — github.com/camille-demo

EXPÉRIENCE
Régulatrice circulation ferroviaire, Réseau Exemple (2012-2025)
Gestion en temps réel des incidents de circulation sur une ligne à fort trafic, priorisation des trains et coordination des équipes d'intervention.
Rédaction des comptes rendus d'incident et suivi des indicateurs de régularité chaque semaine.

Projet de fin de formation : tableau de bord de ponctualité (2026)
Pipeline Python et SQL qui nettoie les données de retard, calcule la ponctualité par ligne et alerte en cas de dérive.

FORMATION
Data Engineer, École Exemple (2026)

COMPÉTENCES
Python, SQL, Power BI, gestion de crise, communication sous pression`;

const PROFILE = {
  name: "Camille Martin",
  headline: "Analyste data en reconversion",
  summary: "Treize ans de régulation ferroviaire, puis la data.",
  experiences: [
    { id: "regul", kind: "job", title: "Régulatrice circulation ferroviaire", org: "Réseau Exemple", period: "2012-2025",
      did: ["Gestion des incidents en temps réel"], learned: ["Prioriser sous pression"], skills: ["gestion de crise"],
      quote: "Gestion en temps réel des incidents de circulation sur une ligne à fort trafic, priorisation des trains" },
    { id: "projet", kind: "project", title: "tableau de bord de ponctualité", org: "", period: "2026",
      did: ["Pipeline Python et SQL"], learned: ["Fiabiliser des données"], skills: ["Python", "SQL"],
      quote: "Pipeline Python et SQL qui nettoie les données de retard, calcule la ponctualité par ligne" },
    // inventée : ne figure pas dans le CV
    { id: "google", kind: "job", title: "Data Scientist senior", org: "Google", period: "2020",
      did: ["Modèles de ML"], learned: [], skills: ["TensorFlow"], quote: "Conception de modèles de deep learning pour la recherche Google à grande échelle" },
  ],
  skills: [
    { name: "Python", kind: "tool", evidence: ["projet"] },
    { name: "Kubernetes", kind: "tool", evidence: [] }, // absente du CV
  ],
  transferable: [{ from: "Gestion d'incidents ferroviaires", to: "Astreinte et incidents de données", evidence: ["regul"] }],
  traits: [{ trait: "Calme sous pression", quote: "coordination des équipes d'intervention" }],
  links: { email: "camille.martin@example.org", github: "github.com/camille-demo", linkedin: "linkedin.com/in/inventé" },
};

const clone = (x: any) => JSON.parse(JSON.stringify(x));
const fixture = (f: string) => JSON.parse(readFileSync(join(__dirname, "../../../fixtures/cartridges", f), "utf8"));
const POOL = [EXAMPLE_BRIEF_ARCADE, fixture("demo-action.json"), fixture("demo-strategie.json")].flatMap((b: any) => [...b.levels, ...(b.boss?.phases ?? [])]);

describe("mode CV", () => {
  it("écarte ce que le CV ne prouve pas (expérience, compétence, lien inventés)", () => {
    const v = verifyProfile(clone(PROFILE) as any, CV);
    expect(v.profile.experiences.map((e) => e.id)).toEqual(["regul", "projet"]);
    expect(v.profile.skills.map((s) => s.name)).toEqual(["Python"]);
    expect(v.profile.links.linkedin).toBeUndefined();
    expect(v.profile.links.github).toBe("github.com/camille-demo");
    expect(v.dropped.join(" ")).toMatch(/Google/);
    expect(quoteFound("une phrase qui n'est absolument pas dans le document source", CV.toLowerCase())).toBe(false);
  });

  it("génère un jeu de parcours avec les écrans Parcours et Pourquoi moi remplis depuis le CV", async () => {
    const calls: string[] = [];
    const llm = { name: "m", async complete(system: string, user: string, o?: any) {
      calls.push(o?.task);
      if (system === PROFILE_SYSTEM) return JSON.stringify(PROFILE);
      if (system === MATCH_SYSTEM) {
        const ids = [...user.matchAll(/"id":"(req_[^"]+)"/g)].map((m) => m[1]);
        return JSON.stringify({ matches: [
          { requirementId: ids[0], status: "proven", argument: "J'ai géré des incidents en temps réel pendant treize ans.", evidence: ["regul"] },
          { requirementId: ids[1], status: "proven", argument: "Affirmé sans preuve.", evidence: [] }, // doit être rétrogradé
          { requirementId: ids[2], status: "gap", argument: "Je vais me former en m'appuyant sur mon projet.", evidence: ["google"] },
        ] });
      }
      if (o?.task === "analyze") return JSON.stringify(EXAMPLE_JOB);
      if (o?.task === "pitch") return "{}";
      if (o?.task === "frame") {
        const f = clone(EXAMPLE_BRIEF_ARCADE);
        for (const l of f.levels) { l.mechanic = { type: l.mechanic.type }; l.win = []; }
        for (const p of f.boss?.phases ?? []) { p.mechanic = { type: p.mechanic.type }; p.win = []; }
        return JSON.stringify(f);
      }
      const type = user.match(/MINI-JEU À ÉCRIRE : "(\w+)"/)?.[1];
      expect(user).toContain("LE HÉROS EST LE CANDIDAT : Camille Martin");
      const l = POOL.find((x: any) => x.mechanic.type === type)!;
      return JSON.stringify({ mechanic: l.mechanic, win: l.win });
    } };
    const events: GenerateEvent[] = [];
    for await (const e of generate(
      { cv: { text: CV, showContact: false }, offerText: "Analyste SOC junior : surveillance des alertes, gestion des incidents, rapports. ".repeat(8) },
      { llm, now: new Date("2026-12-16"), rand: () => 0.3, skipCritique: true },
    )) events.push(e);
    const last = events.at(-1)!;
    if (last.type === "fail") throw new Error(last.message);
    if (last.type !== "done") return;
    const p = last.cartridge.profile!;
    expect(p.name).toBe("Camille Martin");
    expect(p.timeline.map((t) => t.title)).not.toContain("Data Scientist senior");
    expect(p.whyMe[0]!.status).toBe("proven");
    expect(p.whyMe[1]!.status).toBe("partial"); // « prouvé » sans preuve → partiel
    expect(p.whyMe[2]!.evidence).toEqual([]); // preuve inventée retirée
    expect(p.links.email).toBeUndefined(); // contact masqué par défaut
    expect(CartridgeSchema.safeParse(last.cartridge).success).toBe(true);
    expect(events.some((e) => e.type === "warn" && /Google/.test(e.message))).toBe(true);
  });
});
