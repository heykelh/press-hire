import { AGENT_VERSION, chain, deadLlms, generate, llmsFromEnv, MAX_RELAYS, type GenerateEvent } from "@press-hire/agent";
import { dropJob, fallbackReporter, loadJob, newJobId, saveJob, type RelayJob } from "@/lib/relay";
import { cleanCv, countRequest, extractCvText, manageHash, newToken, purgeExpired, quotaRefusal, visitorHash } from "@/lib/cv";
import { dbConfigured, ensureSchema, q } from "@/lib/db";
import { mockLlm } from "@/lib/mock-llm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Les jeux de CV sont effacés au bout de 90 jours (ou avant, par leur auteur). */
const KEEP_DAYS = 90;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type CvInput = { cv: { text: string; showContact: boolean }; offerUrl?: string; offerText?: string; topic: string | null };

export async function POST(req: Request) {
  if (!dbConfigured()) return json(503, { error: "Le site n'a pas de base de données configurée." });
  // reprise d'une génération qui a passé le relais (corps JSON { resume })
  if ((req.headers.get("content-type") ?? "").includes("application/json")) {
    const body = await req.json().catch(() => null);
    const job = body && typeof body.resume === "string" ? await loadJob<CvInput>(body.resume, "public") : null;
    if (!job) return json(410, { error: "Reprise impossible : la génération a expiré. Relance-la." });
    return run(job);
  }
  let form: FormData;
  try { form = await req.formData(); } catch { return json(400, { error: "Formulaire illisible." }); }
  if (form.get("consent") !== "on") return json(400, { error: "Il faut accepter les conditions (lecture du CV par un modèle d'IA, conservation 90 jours)." });

  // le CV : fichier ou texte collé (le fichier n'est jamais enregistré)
  let cvText = "";
  try {
    const file = form.get("cv");
    if (file instanceof File && file.size > 0) cvText = await extractCvText(file);
    else cvText = cleanCv(String(form.get("cvText") ?? ""));
  } catch (e) {
    return json(400, { error: (e as Error).message });
  }
  if (cvText.length < 300) return json(400, { error: "CV trop court ou illisible (un PDF scanné en image ne contient pas de texte) : colle le texte de ton CV." });

  const offerUrl = String(form.get("offerUrl") ?? "").trim();
  const offerText = String(form.get("offerText") ?? "").trim().slice(0, 20_000);
  if (offerUrl && !/^https?:\/\/[^\s]+$/.test(offerUrl)) return json(400, { error: "Le lien de l'offre n'est pas une adresse web valide." });
  const showContact = form.get("showContact") === "on";
  const topic = String(form.get("notifyTopic") ?? "").trim();
  if (topic && !/^[A-Za-z0-9_-]{6,64}$/.test(topic)) return json(400, { error: "Sujet ntfy invalide (6 à 64 lettres, chiffres, - ou _)." });

  await ensureSchema();
  await purgeExpired().catch(() => {});
  const visitor = visitorHash(req);
  const refusal = await quotaRefusal(visitor);
  if (refusal) return json(429, { error: refusal });
  await countRequest(visitor);
  return run({
    id: newJobId(),
    ownerId: "public",
    input: { cv: { text: cvText, showContact }, offerUrl: offerUrl || undefined, offerText: offerText || undefined, topic: topic || null },
    memo: {},
    relay: 0,
  });
}

/** Le texte brut du CV n'est jamais gardé pour un relais : seule la fiche profil vérifiée (déjà dans le relais) l'est. */
function forStorage(job: RelayJob<CvInput>): RelayJob<CvInput> {
  return job.memo.profile ? { ...job, input: { ...job.input, cv: { ...job.input.cv, text: "" } } } : job;
}

function run(job: RelayJob<CvInput>): Response {
  const topic = job.input.topic;
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctrl) {
      let closed = false;
      let finished = false;
      const send = (e: GenerateEvent | Record<string, unknown>) => {
        if (closed) return;
        try { ctrl.enqueue(enc.encode(JSON.stringify(e) + "\n")); } catch { closed = true; }
      };
      const close = () => { if (!closed) { closed = true; try { ctrl.close(); } catch { /* déjà fermé */ } } };
      const t0 = Date.now();
      const since = () => { const s = Math.round((Date.now() - t0) / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")}`; };
      const beat = setInterval(() => { if (!finished) send({ type: "wait", message: `… toujours en cours (${since()})` }); }, 20_000);
      const watchdog = setTimeout(async () => {
        if (finished) return;
        finished = true;
        if (job.relay < MAX_RELAYS) {
          job.relay += 1;
          await saveJob(forStorage(job), "cv").catch(() => {});
          send({ type: "pause", job: job.id, message: `Relais ${job.relay}/${MAX_RELAYS} : on continue dans une nouvelle requête.` });
          close();
          return;
        }
        send({ type: "fail", message: `Temps maximal atteint (${since()}) : les modèles gratuits étaient surchargés. Réessaie dans quelques minutes.` });
        close();
      }, (maxDuration - 18) * 1000);
      send({ type: "step", message: job.relay === 0 ? `Moteur PRESS HIRE v${AGENT_VERSION} — mode CV` : `Reprise (relais ${job.relay}/${MAX_RELAYS}) : on repart de ce qui est déjà fait.` });
      try {
        const llm =
          process.env.PRESS_HIRE_MOCK_LLM === "1" && process.env.VERCEL !== "1"
            ? mockLlm()
            : chain(llmsFromEnv(), fallbackReporter(send));
        if (job.relay === 0 && deadLlms().length) send({ type: "warn", message: `Modèles écartés : ${deadLlms().map(([n]) => n).join(", ")}` });
        const input = { cv: job.input.cv, offerUrl: job.input.offerUrl, offerText: job.input.offerText };
        for await (const e of generate(input, { llm, budgetMs: (process.env.VERCEL !== "1" && Number(process.env.PRESS_HIRE_BUDGET_MS)) || (maxDuration - 60) * 1000, memo: job.memo, relay: job.relay })) {
          if (finished) break;
          if (e.type === "pause") {
            finished = true;
            job.relay += 1;
            await saveJob(forStorage(job), "cv");
            send({ type: "pause", job: job.id, message: e.message });
            break;
          }
          if (e.type === "fail") { finished = true; await dropJob(job.id); }
          if (e.type === "done") {
            finished = true;
            await dropJob(job.id);
            const token = newToken();
            let slug = e.slug;
            let cart = e.cartridge;
            // ne jamais écraser un autre jeu : nouveau suffixe si l'adresse est déjà prise
            for (let k = 0; k < 4; k++) {
              const rows = await q(
                `insert into cartridges (slug, data, status, company, job_title, owner_id, kind, manage_hash, expires_at, notify_topic)
                 values ($1, $2::jsonb, 'live', $3, $4, 'public', 'cv', $5, now() + ($6 || ' days')::interval, $7)
                 on conflict (slug) do nothing returning slug`,
                [slug, JSON.stringify(cart), cart.target.company.name, cart.target.job.title, manageHash(token), String(KEEP_DAYS), topic || null],
              );
              if (rows.length) break;
              slug = `${e.slug}-${Math.random().toString(36).slice(2, 6)}`;
              cart = { ...cart, meta: { ...cart.meta, id: slug } };
            }
            send({ type: "done", slug, title: cart.design.title.fr, manage: `/cv/gerer/${token}`, attempts: e.attempts, issues: e.issues.filter((i) => i.severity === "error").length });
          } else send(e);
        }
      } catch (e) {
        if (!finished) { finished = true; send({ type: "fail", message: (e as Error).message }); }
      } finally {
        clearInterval(beat);
        clearTimeout(watchdog);
        if (!finished) send({ type: "fail", message: "La génération s'est arrêtée sans résultat. Réessaie." });
        close();
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}
