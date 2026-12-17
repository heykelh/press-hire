import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { simulateBestRun } from "@press-hire/cartridge";
import { generate, EXAMPLE_BRIEF_ARCADE, EXAMPLE_JOB, type GenerateEvent } from "../src";
import { frameSchemaText, missingPieces, piecePrompt, PIECE_SYSTEM } from "../src/compose";
import { FRAME_SYSTEM, SYSTEM_PROMPT, userPrompt } from "../src/prompt";
import { estimateTokens } from "../src/llm";

const clone = (x: any) => JSON.parse(JSON.stringify(x));
const fixture = (f: string) => JSON.parse(readFileSync(join(__dirname, "../../../fixtures/cartridges", f), "utf8"));
/** Des mini-jeux valides de chaque type, pour simuler un modèle qui écrit le morceau demandé. */
const POOL = [EXAMPLE_BRIEF_ARCADE, fixture("demo-action.json"), fixture("demo-strategie.json")]
  .flatMap((b: any) => [...b.levels, ...(b.boss?.phases ?? [])])
  .filter((l: any) => l.mechanic?.type);
const pieceOfType = (type: string) => { const l = POOL.find((x: any) => x.mechanic.type === type); return l && clone({ mechanic: l.mechanic, win: l.win }); };

/** Le cadre tel qu'un modèle l'écrit à l'étape 1 : chaque mini-jeu réduit à son type. */
function frameOf(b: any) {
  const f = clone(b);
  for (const l of f.levels) { l.mechanic = { type: l.mechanic.type }; l.win = []; }
  for (const p of f.boss?.phases ?? []) { p.mechanic = { type: p.mechanic.type }; p.win = []; }
  return f;
}
/** Retrouve quel morceau on demande, d'après le prompt. */
function whichPiece(user: string) {
  const lv = user.match(/NIVEAU (\d+) :/);
  if (lv) return { kind: "level" as const, index: Number(lv[1]) - 1 };
  const ph = user.match(/PHASE (\d+) sur/);
  return { kind: "phase" as const, index: Number(ph![1]) - 1 };
}

describe("écriture par morceaux", () => {
  it("chaque appel tient dans un quota gratuit (Groq : 8 000 jetons/min) au lieu d'un appel géant", () => {
    const f = frameOf(EXAMPLE_BRIEF_ARCADE);
    const piece = estimateTokens(PIECE_SYSTEM) + estimateTokens(piecePrompt({ frame: f, kind: "level", index: 0, type: f.levels[0].mechanic.type, job: EXAMPLE_JOB as any }));
    expect(piece + 2200).toBeLessThan(8000);
    const oneShot = estimateTokens(SYSTEM_PROMPT) + estimateTokens(userPrompt({ offer: { text: "x" } as any }));
    const frame = estimateTokens(FRAME_SYSTEM) + estimateTokens(userPrompt({ offer: { text: "x" } as any, schema: frameSchemaText(), task: "x" }));
    expect(frame).toBeLessThan(oneShot / 3);
  });

  it("écrit le cadre puis un mini-jeu par niveau et par phase, et livre un jeu complet et gagnable", async () => {
    const full = clone(EXAMPLE_BRIEF_ARCADE);
    const calls: string[] = [];
    let firstShort = true;
    const llm = { name: "m", async complete(_s: string, user: string, o?: any) {
      calls.push(o?.task);
      if (o?.task === "analyze") return JSON.stringify(EXAMPLE_JOB);
      if (o?.task === "pitch") return "{}";
      if (o?.task === "frame") return JSON.stringify(frameOf(full));
      if (o?.task === "piece") {
        const w = whichPiece(user);
        const type = user.match(/MINI-JEU À ÉCRIRE : "(\w+)"/)![1]!;
        const out = pieceOfType(type);
        if (!out) throw new Error(`pas d'exemple pour ${type}`);
        // un morceau d'abord bâclé (liste trop courte) : il doit être réécrit seul
        if (w.kind === "level" && w.index === 0 && firstShort) {
          firstShort = false;
          const key = Object.keys(out.mechanic).find((k) => Array.isArray(out.mechanic[k]) && out.mechanic[k].length > 1)!;
          out.mechanic[key] = out.mechanic[key].slice(0, 1);
        }
        return JSON.stringify(out);
      }
      throw new Error(`appel inattendu : ${o?.task}`);
    } };
    const events: GenerateEvent[] = [];
    for await (const e of generate({ offerText: "Analyste SOC. ".repeat(40) }, { llm, now: new Date("2026-12-16"), rand: () => 0.3, skipCritique: true })) events.push(e);
    const last = events.at(-1)!;
    if (last.type === "fail") throw new Error(last.message);
    expect(last.type).toBe("done");
    if (last.type !== "done") return;
    const pieces = full.levels.length + (full.boss?.phases?.length ?? 0);
    // un appel par mini-jeu, plus une seconde chance pour le morceau bâclé ; jamais l'appel géant
    expect(calls.filter((c) => c === "piece").length).toBe(pieces + 1);
    expect(calls).not.toContain("write");
    if (calls.includes("repair")) console.log("EVENTS", JSON.stringify(events.filter((e: any) => e.type !== "done").map((e: any) => e.message)));
    expect(calls).not.toContain("repair");
    expect(last.cartridge.levels).toHaveLength(full.levels.length);
    expect(missingPieces(last.cartridge as any)).toEqual([]);
    expect(simulateBestRun(last.cartridge).every((r) => r.winnable)).toBe(true);
  });

  it("rebranche les morceaux qui citent des variables d'un autre jeu, sans retirer de niveau", async () => {
    const full = clone(EXAMPLE_BRIEF_ARCADE);
    const others = [fixture("demo-strategie.json"), fixture("demo-action.json")].flatMap((b: any) => [...b.levels, ...(b.boss?.phases ?? [])]);
    const llm = { name: "m", async complete(_s: string, user: string, o?: any) {
      if (o?.task === "analyze") return JSON.stringify(EXAMPLE_JOB);
      if (o?.task === "pitch") return "{}";
      if (o?.task === "frame") return JSON.stringify(frameOf(full));
      const type = user.match(/MINI-JEU À ÉCRIRE : "(\w+)"/)![1]!;
      const l = others.find((x: any) => x.mechanic.type === type) ?? POOL.find((x: any) => x.mechanic.type === type);
      return JSON.stringify({ mechanic: l.mechanic, win: l.win });
    } };
    const events: GenerateEvent[] = [];
    for await (const e of generate({ offerText: "Analyste SOC. ".repeat(40) }, { llm, now: new Date("2026-12-16"), rand: () => 0.3, skipCritique: true })) events.push(e);
    const last = events.at(-1)!;
    if (last.type === "fail") throw new Error(last.message);
    if (last.type !== "done") return;
    expect(events.some((e) => e.type === "warn" && /Sauvetage/.test(e.message))).toBe(false);
    expect(last.cartridge.levels).toHaveLength(full.levels.length);
  });

  it("revient à l'écriture d'un seul bloc si le cadre est illisible", async () => {
    const calls: string[] = [];
    const llm = { name: "m", async complete(_s: string, _u: string, o?: any) {
      calls.push(o?.task);
      if (o?.task === "analyze") return JSON.stringify(EXAMPLE_JOB);
      if (o?.task === "pitch") return "{}";
      if (o?.task === "frame") return "désolé, je ne peux pas";
      return JSON.stringify(EXAMPLE_BRIEF_ARCADE);
    } };
    let last: GenerateEvent | undefined;
    for await (const e of generate({ offerText: "Analyste SOC. ".repeat(40) }, { llm, now: new Date("2026-12-16"), rand: () => 0.3, skipCritique: true })) last = e;
    expect(last?.type).toBe("done");
    expect(calls).toContain("write");
  });
});

describe("relais entre requêtes (Vercel coupe à 300 s)", () => {
  it("passe la main quand le temps manque, puis reprend sans refaire l'analyse, le concept ni le plan", async () => {
    const full = clone(EXAMPLE_BRIEF_ARCADE);
    const calls: string[] = [];
    const llm = { name: "m", async complete(_s: string, user: string, o?: any) {
      calls.push(o?.task);
      if (o?.task === "analyze") return JSON.stringify(EXAMPLE_JOB);
      if (o?.task === "pitch") return "{}";
      if (o?.task === "frame") return JSON.stringify(frameOf(full));
      const type = user.match(/MINI-JEU À ÉCRIRE : "(\w+)"/)![1]!;
      return JSON.stringify(pieceOfType(type));
    } };
    const memo: Record<string, unknown> = {};
    const run = async (budgetMs: number, relay: number) => {
      const events: GenerateEvent[] = [];
      for await (const e of generate({ offerText: "Analyste SOC. ".repeat(40) }, { llm, now: new Date("2026-12-17"), rand: Math.random, skipCritique: true, memo, relay, budgetMs })) events.push(e);
      return events;
    };
    // 1re requête : moins de 110 s restantes avant le cadre → relais
    const first = await run(100_000, 0);
    expect(first.at(-1)!.type).toBe("pause");
    const planBefore = JSON.stringify(memo.plan);
    // 2e requête : du temps neuf, on reprend là où on s'était arrêté
    const second = await run(240_000, 1);
    const last = second.at(-1)!;
    if (last.type === "fail") throw new Error(last.message);
    expect(last.type).toBe("done");
    expect(calls.filter((c) => c === "analyze")).toHaveLength(1);
    expect(calls.filter((c) => c === "pitch")).toHaveLength(1);
    expect(JSON.stringify(memo.plan)).toBe(planBefore);
  });

  it("ne réécrit pas les mini-jeux déjà écrits lors d'une requête précédente", async () => {
    const full = clone(EXAMPLE_BRIEF_ARCADE);
    let pieces = 0;
    const llm = { name: "m", async complete(_s: string, user: string, o?: any) {
      if (o?.task === "analyze") return JSON.stringify(EXAMPLE_JOB);
      if (o?.task === "pitch") return "{}";
      if (o?.task === "frame") return JSON.stringify(frameOf(full));
      pieces++;
      const type = user.match(/MINI-JEU À ÉCRIRE : "(\w+)"/)![1]!;
      return JSON.stringify(pieceOfType(type));
    } };
    const memo: Record<string, unknown> = {};
    for await (const _ of generate({ offerText: "Analyste SOC. ".repeat(40) }, { llm, now: new Date("2026-12-17"), rand: () => 0.3, skipCritique: true, memo, relay: 0, budgetMs: 240_000 })) void _;
    const total = pieces;
    // on rejoue avec le même relais : tout est déjà là, aucun mini-jeu n'est redemandé
    pieces = 0;
    let last: GenerateEvent | undefined;
    for await (const e of generate({ offerText: "Analyste SOC. ".repeat(40) }, { llm, now: new Date("2026-12-17"), rand: () => 0.3, skipCritique: true, memo, relay: 1, budgetMs: 240_000 })) last = e;
    expect(total).toBeGreaterThan(0);
    expect(pieces).toBe(0);
    expect(last?.type).toBe("done");
  });
});
