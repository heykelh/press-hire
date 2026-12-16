import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { ensureSchema, q } from "./db";

/* ---------------- lecture du CV ---------------- */

export const CV_MAX_BYTES = 3 * 1024 * 1024;
const MAX_CHARS = 20_000;

/** Texte d'un CV (PDF, Word, texte). Le fichier n'est jamais enregistré : seul ce texte passe au modèle, puis disparaît. */
export async function extractCvText(file: File): Promise<string> {
  if (file.size > CV_MAX_BYTES) throw new Error("Fichier trop lourd (3 Mo maximum).");
  const name = file.name.toLowerCase();
  const buf = new Uint8Array(await file.arrayBuffer());
  let text = "";
  if (name.endsWith(".pdf") || file.type === "application/pdf") {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(buf);
    const r = await extractText(pdf, { mergePages: true });
    text = Array.isArray(r.text) ? r.text.join("\n") : r.text;
  } else if (name.endsWith(".docx")) {
    const mammoth = await import("mammoth");
    text = (await mammoth.extractRawText({ buffer: Buffer.from(buf) })).value;
  } else if (name.endsWith(".txt") || name.endsWith(".md") || file.type.startsWith("text/")) {
    text = new TextDecoder().decode(buf);
  } else throw new Error("Format non pris en charge : envoie un PDF, un Word (.docx) ou colle le texte.");
  return cleanCv(text);
}

export function cleanCv(text: string): string {
  return text.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_CHARS);
}

/* ---------------- limites ---------------- */

const salt = () => process.env.CV_SALT ?? process.env.STUDIO_PASSWORD ?? "press-hire";
/** L'adresse IP n'est jamais stockée : seulement une empreinte qui change chaque jour. */
export function visitorHash(req: Request): string {
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim() || req.headers.get("x-real-ip") || "inconnu";
  const day = new Date().toISOString().slice(0, 10);
  return createHash("sha256").update(`${ip}|${day}|${salt()}`).digest("hex").slice(0, 32);
}

export const PER_VISITOR = () => Number(process.env.CV_PER_VISITOR_DAY ?? 2);
export const PER_DAY = () => Number(process.env.CV_PER_DAY ?? 40);

/** null si la génération est autorisée, sinon la raison (en clair). */
export async function quotaRefusal(visitor: string): Promise<string | null> {
  await ensureSchema();
  const [mine] = await q<{ n: number }>("select count(*)::int as n from cv_requests where ip_hash = $1 and created_at > now() - interval '1 day'", [visitor]);
  if ((mine?.n ?? 0) >= PER_VISITOR())
    return `Tu as déjà créé ${PER_VISITOR()} jeux aujourd'hui : reviens demain (les modèles gratuits sont partagés entre tous les visiteurs).`;
  const [all] = await q<{ n: number }>("select count(*)::int as n from cv_requests where created_at > now() - interval '1 day'");
  if ((all?.n ?? 0) >= PER_DAY()) return "Le quota du jour est atteint pour tout le site : reviens demain.";
  return null;
}

export async function countRequest(visitor: string): Promise<void> {
  await q("insert into cv_requests (ip_hash) values ($1)", [visitor]);
}

/* ---------------- lien secret de gestion ---------------- */

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = () => randomBytes(18).toString("base64url");
export const manageHash = hash;

export interface ManagedGame { slug: string; title: string; name: string; createdAt: string; expiresAt: string | null; notifyTopic: string | null }

export async function gameByToken(token: string): Promise<ManagedGame | null> {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return null;
  await ensureSchema();
  const [row] = await q<{ slug: string; title: string; name: string; created_at: string; expires_at: string | null; notify_topic: string | null }>(
    `select slug, data->'design'->'title'->>'fr' as title, coalesce(data->'profile'->>'name', '') as name, created_at, expires_at, notify_topic
       from cartridges where manage_hash = $1 and kind = 'cv'`,
    [hash(token)],
  );
  return row ? { slug: row.slug, title: row.title, name: row.name, createdAt: row.created_at, expiresAt: row.expires_at, notifyTopic: row.notify_topic } : null;
}

/** Supprime un jeu et tout ce qui s'y rattache (parties, liens, scores). */
export async function eraseGame(slug: string): Promise<void> {
  await q("delete from play_events where slug = $1", [slug]);
  await q("delete from share_links where slug = $1", [slug]);
  await q("delete from scores where slug = $1", [slug]);
  await q("delete from cartridges where slug = $1", [slug]);
}

/** Les jeux de CV arrivés à expiration sont effacés (appelé à chaque nouvelle génération). */
export async function purgeExpired(): Promise<void> {
  const rows = await q<{ slug: string }>("select slug from cartridges where kind = 'cv' and expires_at < now()");
  for (const r of rows) await eraseGame(r.slug);
}

/* ---------------- liens par recruteur ---------------- */

export interface LinkStats { code: string; label: string; createdAt: string; started: number; boss: number; ended: number; lastPlay: string | null }

export async function createLink(slug: string, label: string): Promise<string> {
  await ensureSchema();
  const code = randomBytes(4).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "x").slice(0, 6);
  await q("insert into share_links (code, slug, label) values ($1, $2, $3)", [code, slug, label.slice(0, 80)]);
  return code;
}

export async function deleteLink(slug: string, code: string): Promise<void> {
  await q("delete from share_links where slug = $1 and code = $2", [slug, code]);
}

export async function linkStats(slug: string): Promise<LinkStats[]> {
  await ensureSchema();
  return q<LinkStats>(
    `select l.code, l.label, l.created_at as "createdAt",
            count(distinct e.sid) filter (where e.kind = 'start')::int as started,
            count(distinct e.sid) filter (where e.kind = 'boss')::int as boss,
            count(distinct e.sid) filter (where e.kind = 'end')::int as ended,
            max(e.created_at) as "lastPlay"
       from share_links l left join play_events e on e.slug = l.slug and e.ref = l.code
      where l.slug = $1 group by l.code, l.label, l.created_at order by l.created_at desc`,
    [slug],
  );
}

export async function linkLabel(slug: string, code: string): Promise<string | null> {
  const [row] = await q<{ label: string }>("select label from share_links where slug = $1 and code = $2", [slug, code]);
  return row?.label ?? null;
}
