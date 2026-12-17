import "server-only";
import { randomBytes } from "node:crypto";
import { ensureSchema, q } from "./db";

/**
 * Relais d'une génération entre requêtes : Vercel coupe une requête à 300 s, alors la génération range ce qui est fait
 * (offre, analyse, concept, plan, cadre, mini-jeux écrits) et le navigateur relance aussitôt une requête qui reprend là.
 * L'état est effacé à la fin de la génération, et au plus tard 2 heures après.
 */
export interface RelayJob<I> { id: string; ownerId: string; input: I; memo: Record<string, unknown>; relay: number }

export const newJobId = () => randomBytes(18).toString("base64url");

export async function saveJob(job: RelayJob<unknown>, kind: "job" | "cv"): Promise<void> {
  await ensureSchema();
  await q(
    `insert into gen_jobs (id, owner_id, kind, input, memo, relay, updated_at) values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, now())
     on conflict (id) do update set memo = excluded.memo, relay = excluded.relay, input = excluded.input, updated_at = now()`,
    [job.id, job.ownerId, kind, JSON.stringify(job.input), JSON.stringify(job.memo), job.relay],
  );
}

export async function loadJob<I>(id: string, ownerId: string): Promise<RelayJob<I> | null> {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(id)) return null;
  await ensureSchema();
  await q("delete from gen_jobs where updated_at < now() - interval '2 hours'");
  const [row] = await q<{ id: string; owner_id: string; input: I; memo: Record<string, unknown>; relay: number }>(
    "select id, owner_id, input, memo, relay from gen_jobs where id = $1 and owner_id = $2",
    [id, ownerId],
  );
  return row ? { id: row.id, ownerId: row.owner_id, input: row.input, memo: row.memo ?? {}, relay: row.relay } : null;
}

export async function dropJob(id: string): Promise<void> {
  await q("delete from gen_jobs where id = $1", [id]).catch(() => {});
}

/**
 * Journal lisible : une alerte de repli n'est affichée qu'une fois par modèle et par sorte de problème
 * (au lieu de dizaines de « trop lent » quand plusieurs mini-jeux s'écrivent en parallèle).
 */
export function fallbackReporter(send: (e: Record<string, unknown>) => void) {
  const seen = new Set<string>();
  return (from: string, err: string) => {
    const sort = /trop lent/.test(err) ? "lent" : /surcharg|503|529/.test(err) ? "surcharge" : /injoignable/.test(err) ? "injoignable" : err.slice(0, 40);
    const key = `${from}|${sort}`;
    if (seen.has(key)) return;
    seen.add(key);
    send({ type: "warn", message: `${err.slice(0, 180)} → modèle suivant…` });
  };
}
