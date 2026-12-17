/**
 * Fournisseurs de modèles de langue, avec trois protections contre les pannes :
 *  1. nouvel essai automatique sur surcharge (503), quota (429) ou réseau, avec attente croissante et respect de Retry-After ;
 *  2. chaîne de secours : si un fournisseur reste indisponible, on passe au suivant (autre modèle, autre entreprise) ;
 *  3. disjoncteur : un fournisseur qui vient de tomber passe en fin de file pendant 5 minutes.
 * Les fournisseurs à petit quota par minute (Groq gratuit) déclarent leur limite : un appel trop gros
 * les saute sans requête, et les petites étapes (analyse, relecture) passent par eux en priorité.
 * Les identifiants de modèles changent souvent : ils se règlent par variables d'environnement.
 */

export interface CallOpts {
  /** étape du pipeline (analyze, write, critique, revise, repair) : utile aux modèles simulés et aux journaux */
  task?: string;
  temperature?: number;
  /** heure limite (ms epoch) : aucun appel, nouvel essai ni attente ne la depasse */
  deadline?: number;
  /** appels en parallèle : décale le fournisseur de départ pour répartir la charge (quotas par minute) */
  spread?: number;
}

export interface Llm {
  name: string;
  /** jetons par minute autorisés (entrée + sortie) : au-delà, l'appel saute ce fournisseur sans requête */
  tpm?: number;
  /** fournisseur très rapide, à essayer d'abord pour les petites étapes */
  fast?: boolean;
  /** renvoie le texte brut de la réponse (censé être du JSON) */
  complete(system: string, user: string, opts?: CallOpts): Promise<string>;
}

export class LlmError extends Error {
  /** vrai quand l'appel a été sauté (trop gros pour ce fournisseur) : le fournisseur n'est pas en panne */
  skipped = false;
  /** vrai quand le temps de la génération est écoulé : inutile d'essayer un autre fournisseur */
  expired = false;
  constructor(message: string, readonly retryable: boolean, readonly status?: number, readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Estimation grossière du nombre de jetons (français + JSON : environ 3,2 caractères par jeton). */
export const estimateTokens = (s: string) => Math.ceil(s.length / 3.2);
/** Sortie minimale à réserver selon l'étape. */
const MIN_OUT: Record<string, number> = { write: 7000, revise: 7000, repair: 7000, frame: 4000, piece: 2200, analyze: 1800, pitch: 1500, critique: 1200, check: 800 };
/** Étapes courtes où l'on préfère le fournisseur le plus rapide. */
const SMALL_TASKS = new Set(["analyze", "pitch", "critique", "check", "piece"]);
const BIG_TASKS = new Set(["write", "repair", "revise", "frame"]);
/** famille d'un fournisseur (« Gemini gemini-flash-latest » → « Gemini ») : même serveur, mêmes surcharges */
const family = (name: string) => name.split(" ")[0]!;

const TIMEOUT = 150_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** marge gardée avant l'heure limite pour finir proprement (sauvetage, enregistrement, message de fin) */
const MIN_CALL_MS = 8_000;

export function expiredError(): LlmError {
  const e = new LlmError("temps maximal de la génération atteint", false);
  e.expired = true;
  return e;
}

/** Message court et lisible à partir d'une réponse d'erreur. */
function reason(status: number): string {
  if (status === 503 || status === 529) return "surchargé";
  if (status === 429) return "quota atteint";
  if (status === 404) return "modèle inconnu (vérifie la variable *_MODEL)";
  if (status === 401 || status === 403) return "clé refusée";
  if (status === 400) return "requête refusée";
  return `erreur ${status}`;
}

let fetchImpl: typeof fetch = (...a) => fetch(...a);
/** Pour les tests : remplace fetch. */
export function setFetch(f: typeof fetch) { fetchImpl = f; }

async function post(url: string, headers: Record<string, string>, body: unknown, who: string, deadline?: number): Promise<unknown> {
  let res: Response;
  const left = deadline ? deadline - Date.now() : TIMEOUT;
  if (left < MIN_CALL_MS) throw expiredError();
  const limit = Math.min(TIMEOUT, left);
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(limit),
    });
  } catch (e) {
    const timeout = (e as Error).name === "TimeoutError";
    if (timeout && limit < TIMEOUT) throw expiredError();
    throw new LlmError(`${who} : ${timeout ? "trop lent (délai dépassé)" : "injoignable"}`, true);
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
    const ra = Number(res.headers.get("retry-after"));
    throw new LlmError(
      `${who} : ${reason(res.status)} (${res.status})`,
      res.status === 429 || res.status >= 500 || res.status === 404 || res.status === 408,
      res.status,
      Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
    ) as LlmError & { detail?: string };
  }
  return res.json();
}

/**
 * Nouvel essai sur les erreurs passagères (surcharge, quota par minute, réseau).
 * Pas de nouvel essai sur 404 (modèle inconnu) ni 401/403 (clé) : on passe directement au fournisseur suivant.
 */
export function withRetry(llm: Llm, opts: { retries?: number; baseMs?: number; maxWaitMs?: number } = {}): Llm {
  const retries = opts.retries ?? 2;
  const base = opts.baseMs ?? 2500;
  const maxWait = opts.maxWaitMs ?? 20_000;
  return {
    name: llm.name,
    tpm: llm.tpm,
    fast: llm.fast,
    async complete(system, user, o) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await llm.complete(system, user, o);
        } catch (e) {
          const err = e as LlmError;
          const passing = err instanceof LlmError && err.retryable && !err.skipped && err.status !== 404;
          if (!passing || attempt >= retries) throw e;
          // gros appel sur un modèle surchargé : réessayer le même fait perdre des minutes, on passe au suivant
          if ((err.status === 503 || err.status === 529) && BIG_TASKS.has(o?.task ?? "")) throw e;
          const wait = Math.min(maxWait, err.retryAfterMs ?? base * 2 ** attempt * (0.75 + Math.random() * 0.5));
          // pas d'attente qui mangerait le temps restant : on passe plutôt au fournisseur suivant
          if (o?.deadline && Date.now() + wait + MIN_CALL_MS * 3 > o.deadline) throw e;
          await sleep(wait);
        }
      }
    },
  };
}

/* ---------------- fournisseurs ---------------- */

export function gemini(apiKey: string, model = "gemini-flash-latest"): Llm {
  return {
    name: `Gemini ${model}`,
    async complete(system, user, opts) {
      const data = (await post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        { "x-goog-api-key": apiKey },
        {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { responseMimeType: "application/json", temperature: opts?.temperature ?? 0.9, maxOutputTokens: 32768 },
        },
        `Gemini ${model}`,
        opts?.deadline,
      )) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }> };
      const cand = data.candidates?.[0];
      const text = cand?.content?.parts?.filter((p) => !p.thought).map((p) => p.text ?? "").join("") ?? "";
      if (!text) throw new LlmError(`Gemini ${model} : réponse vide (${cand?.finishReason ?? "sans raison"})`, true);
      return text;
    },
  };
}

/** Toute API compatible OpenAI (Groq, Qwen, OpenRouter, Mistral, NVIDIA…). */
export function openaiCompatible(o: {
  label: string; baseUrl: string; apiKey: string; model: string; maxTokens?: number; jsonMode?: boolean;
  headers?: Record<string, string>; extraBody?: Record<string, unknown>; tpm?: number; fast?: boolean;
}): Llm {
  const name = `${o.label} ${o.model}`;
  return {
    name,
    tpm: o.tpm,
    fast: o.fast,
    async complete(system, user, opts) {
      let maxTokens = o.maxTokens ?? 16000;
      if (o.tpm) {
        const input = estimateTokens(system) + estimateTokens(user);
        const need = MIN_OUT[opts?.task ?? ""] ?? 2000;
        if (input + need > o.tpm) {
          const err = new LlmError(`${name} : appel trop gros pour son quota (≈${Math.round((input + need) / 1000)}k jetons, limite ${Math.round(o.tpm / 1000)}k/min)`, false);
          err.skipped = true;
          throw err;
        }
        maxTokens = Math.min(maxTokens, o.tpm - input);
      }
      const data = (await post(
        `${o.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        { authorization: `Bearer ${o.apiKey}`, ...(o.headers ?? {}) },
        {
          model: o.model,
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
          ...(o.jsonMode === false ? {} : { response_format: { type: "json_object" } }),
          temperature: opts?.temperature ?? 0.8,
          max_tokens: maxTokens,
          ...(o.extraBody ?? {}),
        },
        name,
        opts?.deadline,
      )) as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }> };
      const text = data.choices?.[0]?.message?.content ?? "";
      if (!text) throw new LlmError(`${name} : réponse vide (${data.choices?.[0]?.finish_reason ?? "?"})`, true);
      return text;
    },
  };
}

/**
 * Groq : très rapide, gratuit sans carte, mais petit quota par minute sur le plan gratuit.
 * Limites gratuites publiées (jetons par minute) ; GROQ_TPM les remplace (ex. 250000 sur le plan payant).
 */
export const GROQ_FREE_TPM: Record<string, number> = {
  "openai/gpt-oss-120b": 8000,
  "openai/gpt-oss-20b": 8000,
  "qwen/qwen3.8-27b": 8000,
  "llama-3.3-70b-versatile": 12000,
  "groq/compound": 70000,
};
export const groq = (apiKey: string, model = "openai/gpt-oss-120b", tpm?: number) =>
  openaiCompatible({
    label: "Groq", baseUrl: "https://api.groq.com/openai/v1", apiKey, model, maxTokens: 16000, fast: true,
    tpm: tpm ?? GROQ_FREE_TPM[model] ?? 8000,
    // modèles qui raisonnent : on limite la réflexion pour garder le quota pour la réponse
    extraBody: model.startsWith("openai/gpt-oss") ? { reasoning_effort: "low" } : undefined,
  });

/**
 * Qwen (Alibaba Cloud Model Studio, région Singapour) : quota gratuit à l'ouverture du compte, propre à chaque modèle.
 * QWEN_BASE_URL change la région (ex. https://dashscope-us.aliyuncs.com/compatible-mode/v1).
 */
export const qwen = (apiKey: string, model = "qwen-plus", baseUrl = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1") =>
  openaiCompatible({ label: "Qwen", baseUrl, apiKey, model, maxTokens: 16000, extraBody: { enable_thinking: false } });

/**
 * Cloudflare Workers AI : 10 000 « neurons » gratuits par jour, sans carte.
 * Avec GLM-4.7-Flash, une écriture de jeu coûte environ 500 neurons : une dizaine de jeux par jour.
 */
export const cloudflare = (accountId: string, apiToken: string, model = "@cf/zai-org/glm-4.7-flash") =>
  openaiCompatible({
    label: "Cloudflare", baseUrl: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`,
    apiKey: apiToken, model, maxTokens: 16000, jsonMode: false,
  });

/** Z.ai (GLM) : modèles « Flash » gratuits en permanence ; une seule requête à la fois sur l'offre gratuite. */
export const zai = (apiKey: string, model = "glm-4.7-flash") =>
  openaiCompatible({
    label: "Z.ai", baseUrl: "https://api.z.ai/api/paas/v4", apiKey, model, maxTokens: 16000,
    extraBody: { thinking: { type: "disabled" } },
  });

export const openrouter = (apiKey: string, model: string) =>
  openaiCompatible({
    label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey, model, maxTokens: 16000,
    headers: { "HTTP-Referer": "https://press-hire.vercel.app", "X-Title": "PRESS HIRE" },
  });

/** Facultatifs (payant pour Mistral) : gardés pour qui a déjà une clé. */
/** SambaNova Cloud : gratuit sans carte (20 requêtes/jour et 200 000 jetons/jour par modèle), très rapide. */
export const sambanova = (apiKey: string, model = "DeepSeek-V3.1") =>
  openaiCompatible({ label: "SambaNova", baseUrl: "https://api.sambanova.ai/v1", apiKey, model, maxTokens: 16000, jsonMode: false });

export const mistral = (apiKey: string, model = "mistral-medium-latest") =>
  openaiCompatible({ label: "Mistral", baseUrl: "https://api.mistral.ai/v1", apiKey, model, maxTokens: 24000 });
export const nvidia = (apiKey: string, model = "meta/llama-3.3-70b-instruct") =>
  openaiCompatible({ label: "NVIDIA", baseUrl: "https://integrate.api.nvidia.com/v1", apiKey, model, maxTokens: 16000, jsonMode: false });

/* ---------------- chaîne de secours et disjoncteur ---------------- */

/** Fournisseurs tombés récemment (mémoire de l'instance) : ils passent en fin de file. */
const tripped = new Map<string, number>();
/**
 * Fournisseurs morts pour de bon (clé refusée, paiement exigé, modèle retiré) : 401, 402, 403, 404, 410.
 * Ils ne reviennent pas d'eux-mêmes : écartés jusqu'au prochain redémarrage du serveur, sans encombrer le journal.
 */
const dead = new Map<string, string>();
const PERMANENT = new Set([401, 402, 403, 404, 410]);
/** fournisseurs écartés pour de bon, avec la raison (affichée au début de chaque génération) */
export const deadLlms = () => [...dead.entries()];
const TRIP_MS = 5 * 60_000;
export const resetBreaker = () => { tripped.clear(); dead.clear(); };

/** Essaie chaque fournisseur jusqu'au premier qui répond ; ceux qui viennent d'échouer passent en dernier. */
export function chain(llms: Llm[], onFallback?: (from: string, err: string) => void): Llm & { members: Llm[] } {
  if (!llms.length) throw new LlmError("aucun modèle configuré : ajoute GEMINI_API_KEY, CLOUDFLARE_API_TOKEN ou ZAI_API_KEY", false);
  return {
    name: llms.map((l) => l.name).join(" → "),
    members: llms,
    async complete(system, user, opts) {
      const now = Date.now();
      const small = SMALL_TASKS.has(opts?.task ?? "");
      const down = (l: Llm) => Number((tripped.get(l.name) ?? 0) > now);
      const sorted = [...llms].sort((a, b) => down(a) - down(b) || (small ? Number(!!b.fast) - Number(!!a.fast) : 0));
      // appels en parallèle : chacun commence par un modèle différent (les quotas par minute sont par modèle)
      const k = opts?.spread ? opts.spread % Math.max(1, sorted.filter((l) => !down(l)).length || sorted.length) : 0;
      const alive = sorted.filter((l) => !dead.has(l.name));
      const pool = alive.length ? alive : sorted;
      const order = k ? [...pool.slice(k % pool.length), ...pool.slice(0, k % pool.length)] : pool;
      let last: unknown;
      const overloaded = new Set<string>();
      for (const [k, l] of order.entries()) {
        if (opts?.deadline && opts.deadline - Date.now() < MIN_CALL_MS) throw expiredError();
        // un modèle Gemini surchargé : l'autre Gemini l'est aussi (même serveur), inutile d'attendre
        if (overloaded.has(family(l.name)) && order.slice(k + 1).some((x) => !overloaded.has(family(x.name)))) continue;
        // s'il reste d'autres fournisseurs, celui-ci n'a droit qu'à une part du temps restant
        const others = order.slice(k + 1).filter((x) => !overloaded.has(family(x.name))).length;
        const callOpts = opts?.deadline && others > 0
          ? (() => {
              const left = opts.deadline - Date.now();
              // la moitié du temps restant, ou 75 s si ça laisse au moins 30 s au suivant
              const share = Math.max(Math.min(75_000, left - 30_000), left / 2);
              return { ...opts, deadline: Date.now() + share };
            })()
          : opts;
        try {
          const out = await l.complete(system, user, callOpts);
          tripped.delete(l.name);
          return out;
        } catch (e) {
          // un appel sauté (trop gros) n'est ni une panne ni un repli à signaler
          if ((e as LlmError).skipped) { last ??= e; continue; }
          if ((e as LlmError).expired) {
            // part de temps épuisée mais heure limite globale pas atteinte : on essaie le suivant
            if (opts?.deadline && opts.deadline - Date.now() >= MIN_CALL_MS && callOpts !== opts) {
              last = new LlmError(`${l.name} : trop lent (part de temps épuisée)`, true);
              onFallback?.(l.name, (last as Error).message);
              continue;
            }
            throw e;
          }
          if ([503, 529].includes((e as LlmError).status ?? 0)) overloaded.add(family(l.name));
          last = e;
          tripped.set(l.name, Date.now() + TRIP_MS);
          if (PERMANENT.has((e as LlmError).status ?? 0)) {
            // annoncé une seule fois, puis plus jamais essayé
            dead.set(l.name, (e as Error).message);
            onFallback?.(l.name, `${(e as Error).message} — écarté pour de bon (retire ou corrige cette clé)`);
            continue;
          }
          onFallback?.(l.name, (e as Error).message);
        }
      }
      const msg = (last as Error)?.message ?? String(last);
      throw new LlmError(`Tous les modèles ont échoué (dernier : ${msg}). Réessaie dans quelques minutes.`, true);
    },
  };
}

/** Résumé lisible des modèles configurés : « Gemini ×2 · SambaNova ×3 · Groq ×2 (petites étapes) ». */
export function describeLlms(llms: Llm[]): string {
  const by = new Map<string, { n: number; small: boolean }>();
  for (const l of llms) {
    const f = family(l.name);
    const cur = by.get(f) ?? { n: 0, small: true };
    by.set(f, { n: cur.n + 1, small: cur.small && !!l.tpm && l.tpm < 30_000 });
  }
  return [...by].map(([f, v]) => `${f}${v.n > 1 ? ` ×${v.n}` : ""}${v.small ? " (petites étapes)" : ""}`).join(" · ");
}

/** Nom affiché du premier fournisseur qui sera essayé. */
export const chainHead = (l: Llm & { members?: Llm[] }, task?: string, size = 0) => {
  const m = l.members?.find((x) => !x.tpm || size + (MIN_OUT[task ?? ""] ?? 2000) <= x.tpm);
  return m?.name ?? l.name.split(" → ")[0]!;
};

/**
 * Fournisseurs configurés par l'environnement. Ordre par défaut :
 *   Gemini (GEMINI_API_KEY) → Cloudflare (CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN) → Z.ai (ZAI_API_KEY)
 *   → Qwen (QWEN_API_KEY) → Groq (GROQ_API_KEY, petites étapes seulement en gratuit)
 *   → OpenRouter (OPENROUTER_API_KEY + OPENROUTER_MODEL) → Mistral, NVIDIA (facultatifs).
 * LLM_ORDER change l'ordre (ex. « qwen,gemini,groq ») ; chaque *_MODEL accepte plusieurs modèles séparés par des virgules.
 */
export const DEFAULT_ORDER = ["gemini", "sambanova", "openrouter", "cloudflare", "zai", "qwen", "groq", "mistral", "nvidia"];
export function llmsFromEnv(env: Record<string, string | undefined> = process.env, opts: { retry?: boolean } = {}): Llm[] {
  const list = (v: string | undefined, def: string[]) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : def);
  const qwenKey = env.QWEN_API_KEY || env.DASHSCOPE_API_KEY;
  const groqTpm = Number(env.GROQ_TPM) || undefined;
  const by: Record<string, Llm[]> = {
    gemini: env.GEMINI_API_KEY ? list(env.GEMINI_MODEL, ["gemini-flash-latest", "gemini-flash-lite-latest"]).map((m) => gemini(env.GEMINI_API_KEY!, m)) : [],
    cloudflare: env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN
      ? list(env.CLOUDFLARE_MODEL, ["@cf/zai-org/glm-4.7-flash", "@cf/openai/gpt-oss-120b"]).map((m) => cloudflare(env.CLOUDFLARE_ACCOUNT_ID!, env.CLOUDFLARE_API_TOKEN!, m))
      : [],
    zai: env.ZAI_API_KEY ? list(env.ZAI_MODEL, ["glm-4.7-flash"]).map((m) => zai(env.ZAI_API_KEY!, m)) : [],
    qwen: qwenKey ? list(env.QWEN_MODEL, ["qwen-plus", "qwen-flash"]).map((m) => qwen(qwenKey, m, env.QWEN_BASE_URL || undefined)) : [],
    groq: env.GROQ_API_KEY ? list(env.GROQ_MODEL, ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]).map((m) => groq(env.GROQ_API_KEY!, m, groqTpm)) : [],
    sambanova: env.SAMBANOVA_API_KEY ? list(env.SAMBANOVA_MODEL, ["DeepSeek-V3.1", "gpt-oss-120b", "Meta-Llama-3.3-70B-Instruct"]).map((m) => sambanova(env.SAMBANOVA_API_KEY!, m)) : [],
    openrouter: env.OPENROUTER_API_KEY
      ? list(env.OPENROUTER_MODEL, ["nvidia/nemotron-3-ultra-550b-a55b:free", "google/gemma-4-26b-a4b-it:free"]).map((m) => openrouter(env.OPENROUTER_API_KEY!, m))
      : [],
    mistral: env.MISTRAL_API_KEY ? list(env.MISTRAL_MODEL, ["mistral-small-latest"]).map((m) => mistral(env.MISTRAL_API_KEY!, m)) : [],
    nvidia: env.NVIDIA_API_KEY ? list(env.NVIDIA_MODEL, ["meta/llama-3.3-70b-instruct"]).map((m) => nvidia(env.NVIDIA_API_KEY!, m)) : [],
  };
  const order = list(env.LLM_ORDER, DEFAULT_ORDER);
  const all = order.flatMap((k) => by[k] ?? []);
  return opts.retry === false ? all : all.map((l) => withRetry(l));
}

/** Extrait l'objet JSON d'une réponse (tolère les blocs ``` et le texte autour). */
export function parseJsonReply(text: string): unknown {
  const t = text.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
  try {
    return JSON.parse(t);
  } catch {
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error("la réponse du modèle n'est pas du JSON");
  }
}
