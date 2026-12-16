import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXAMPLE_BRIEF, EXAMPLE_BRIEF_ARCADE, EXAMPLE_JOB, MATCH_SYSTEM, PROFILE_SYSTEM, type Llm } from "@press-hire/agent";

/** Profil simulé tiré du CV fictif des tests : chaque citation est recopiée du CV, comme l'exige la vérification. */
function mockProfile(prompt: string) {
  const cv = prompt.split('"""')[1] ?? "";
  const lines = cv.split("\n").map((l) => l.trim()).filter(Boolean);
  const experiences: Array<Record<string, unknown>> = [];
  lines.forEach((l, i) => {
    const m = l.match(/^(.+?),\s*(.+?)\s*\((\d{4}[^)]*)\)$/);
    const next = lines[i + 1];
    if (m && next && next.split(" ").length >= 8)
      experiences.push({ id: `exp${experiences.length + 1}`, kind: "job", title: m[1], org: m[2], period: m[3], did: [next.slice(0, 190)], learned: ["Tenir les délais sous pression"], skills: [], quote: next.split(" ").slice(0, 18).join(" ") });
  });
  const k = lines.findIndex((l) => /^comp[ée]tences/i.test(l));
  const skillsLine = k >= 0 ? lines[k + 1] ?? "" : "";
  return {
    name: lines[0] ?? "Candidat", headline: lines[1]?.split("—")[0]?.trim() ?? "", summary: "",
    experiences: experiences.length ? experiences : [{ id: "exp1", title: lines[1] ?? "Parcours", quote: lines.slice(2).join(" ").split(" ").slice(0, 15).join(" ") }],
    skills: skillsLine.split(",").map((s) => ({ name: s.trim(), kind: "tool", evidence: [] })).filter((s) => s.name).slice(0, 8),
    transferable: experiences[0] ? [{ from: String(experiences[0].title), to: "Gestion d'incidents data", evidence: ["exp1"] }] : [],
    traits: [],
    links: {},
  };
}

/** Modèle simulé pour les tests de bout en bout (PRESS_HIRE_MOCK_LLM=1), jamais en production. */
export function mockLlm(company?: string, job?: string): Llm {
  return {
    name: "modèle simulé",
    async complete(_system, _user, opts) {
      await new Promise((r) => setTimeout(r, 300));
      if (opts?.task === "frame") {
        // le cadre : chaque mini-jeu réduit à son type, comme le demande l'étape 1
        const f = JSON.parse(JSON.stringify(EXAMPLE_BRIEF_ARCADE));
        if (company) f.target.company.name = company;
        if (job) f.target.job.title = job;
        for (const l of f.levels) { l.mechanic = { type: l.mechanic.type }; l.win = []; }
        for (const p of f.boss?.phases ?? []) { p.mechanic = { type: p.mechanic.type }; p.win = []; }
        return JSON.stringify(f);
      }
      if (_system === PROFILE_SYSTEM) return JSON.stringify(mockProfile(_user));
      if (_system === MATCH_SYSTEM) {
        const ids = [..._user.matchAll(/"id":"(req_[^"]+)"/g)].map((m) => m[1]);
        const exp = _user.match(/"experiences":\[\{"id":"([^"]+)"/)?.[1];
        return JSON.stringify({ matches: ids.slice(0, 6).map((id, i) => ({
          requirementId: id, status: i % 3 === 2 ? "gap" : "proven",
          argument: i % 3 === 2 ? "Je m'y forme en m'appuyant sur mes projets." : "Je l'ai pratiqué au quotidien.", evidence: i % 3 === 2 || !exp ? [] : [exp],
        })) });
      }
      if (opts?.task === "analyze") return JSON.stringify({ ...EXAMPLE_JOB, ...(company ? { company } : {}), ...(job ? { jobTitle: job } : {}) });
      if (opts?.task === "pitch")
        return JSON.stringify({
          choice: 1, why: "simulé", title: "OPÉRATION TEST", hook: "Une accroche simulée pour les tests de bout en bout.",
          runningGag: "La machine à café qui fait des bruits de modem.",
          levels: [{ order: 1, angle: "Un vrai objet du métier.", twist: "La règle change." }],
          boss: { name: "Le Boss Simulé", phases: [{ intro: "Il attaque." }, { intro: "Il change de forme." }] },
        });
      if (opts?.task === "critique")
        return JSON.stringify({ scores: { accuracy: 8, pedagogy: 8, fun: 9, wow: 8 }, levels: [], global: ["Ajouter un exemple de MFA."] });
      if (opts?.task === "piece") {
        // un mini-jeu valide du type demandé, pris dans les exemples et les démos du dépôt
        const type = _user.match(/MINI-JEU À ÉCRIRE : "(\w+)"/)?.[1];
        const pool: Array<{ mechanic: { type: string }; win: unknown }> = [];
        for (const b of [EXAMPLE_BRIEF_ARCADE, EXAMPLE_BRIEF] as unknown as Array<{ levels: typeof pool; boss?: { phases?: typeof pool } }>) pool.push(...b.levels, ...(b.boss?.phases ?? []));
        for (const f of ["demo-action.json", "demo-strategie.json"]) {
          try {
            const d = JSON.parse(readFileSync(join(process.cwd(), "../../fixtures/cartridges", f), "utf8"));
            pool.push(...d.levels, ...(d.boss?.phases ?? []));
          } catch { /* démos absentes : on fait sans */ }
        }
        const hit = pool.find((l) => l.mechanic?.type === type);
        return JSON.stringify(hit ? { mechanic: hit.mechanic, win: hit.win } : { error: "type inconnu" });
      }
      const b = JSON.parse(JSON.stringify(EXAMPLE_BRIEF_ARCADE));
      if (company) b.target.company.name = company;
      if (job) b.target.job.title = job;
      void EXAMPLE_BRIEF;
      return JSON.stringify(b);
    },
  };
}
