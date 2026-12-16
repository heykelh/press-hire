import { cookies } from "next/headers";
import { z } from "zod";
import { dbConfigured, ensureSchema, q } from "@/lib/db";
import { ntfy } from "@/lib/notify";
import { planOf } from "@/lib/plans";
import { isStudioCookie, STUDIO_COOKIE } from "@/lib/studio-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  slug: z.string().regex(/^[a-z0-9-]{3,80}$/),
  kind: z.enum(["start", "end", "level", "boss"]),
  sid: z.string().regex(/^[a-z0-9]{6,16}$/),
  detail: z.string().max(60).optional(),
  /** lien par recruteur (?r=code) */
  ref: z.string().regex(/^[a-z0-9]{4,8}$/).optional(),
});

const BOTS = /bot|crawl|spider|slurp|preview|facebookexternalhit|linkedin|whatsapp|telegram|slack|discord|headless|lighthouse|python|curl|wget|node-fetch|axios/i;
/** une notification « quelqu'un joue » au plus toutes les 10 minutes par jeu */
const BURST_MIN = 10;

const COUNTER: Record<string, string> = { start: "plays", end: "ends" };

export async function POST(req: Request) {
  const ok = new Response(null, { status: 204 });
  if (!dbConfigured()) return ok;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const { slug, kind, sid, detail, ref } = parsed.data;

  // filtres : robots, aperçus de liens, et mes propres parties (connecté au studio)
  if (BOTS.test(req.headers.get("user-agent") ?? "")) return ok;
  if (isStudioCookie((await cookies()).get(STUDIO_COOKIE)?.value)) return ok;

  await ensureSchema();
  const game = (await q<{ title: string; company: string; job_title: string; notified_at: string | null; plan: string | null; kind: string; notify_topic: string | null }>(
    `select c.data->'design'->'title'->>'fr' as title, c.company, c.job_title, c.notified_at, a.plan, c.kind, c.notify_topic
       from cartridges c left join accounts a on a.id = c.owner_id where c.slug = $1 and c.status = 'live'`,
    [slug],
  ))[0];
  if (!game) return ok;

  // une même session ne compte qu'une fois par type d'événement
  const seen = await q("select 1 from play_events where sid = $1 and slug = $2 and kind = $3 and coalesce(detail, '') = coalesce($4, '') limit 1", [sid, slug, kind, detail ?? null]);
  if (seen.length) return ok;
  // le code de lien n'est gardé que s'il existe vraiment pour ce jeu
  const label = ref ? (await q<{ label: string }>("select label from share_links where slug = $1 and code = $2", [slug, ref]))[0]?.label : undefined;
  await q("insert into play_events (slug, sid, kind, detail, ref) values ($1, $2, $3, $4, $5)", [slug, sid, kind, detail ?? null, label ? ref : null]);
  // résultat d'un niveau : seulement enregistré, pour les statistiques du studio
  if (kind === "level") return ok;
  const base0 = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, "") ?? new URL(req.url).origin;
  const who = label ? `« ${label} »` : "Quelqu'un";
  // jeu de CV : l'auteur est prévenu sur son propre sujet ntfy (s'il en a choisi un), pour chaque étape d'un lien recruteur
  if (game.kind === "cv") {
    if (kind === "start") await q("update cartridges set plays = plays + 1, last_play_at = now() where slug = $1", [slug]);
    else if (kind === "end") await q("update cartridges set ends = ends + 1 where slug = $1", [slug]);
    if (game.notify_topic && (label || kind !== "start")) {
      const what = kind === "start" ? "vient d'ouvrir ton jeu" : kind === "boss" ? "est arrivé au boss" : "a fini ton jeu jusqu'au bout";
      await ntfy({ title: `${kind === "end" ? "🏁" : kind === "boss" ? "⚔️" : "🎮"} ${who} ${what}`, message: game.title, click: `${base0}/${slug}`, tags: ["video_game"], priority: kind === "start" ? 3 : 4 }, game.notify_topic);
    }
    return ok;
  }
  if (kind === "boss") {
    if (label && planOf(game.plan ?? "owner").notifications)
      await ntfy({ title: `⚔️ ${who} est arrivé au boss de ${game.title}`, message: `${game.company} · ${game.job_title}`, click: `${base0}/studio`, tags: ["crossed_swords"], priority: 4 });
    return ok;
  }
  const col = COUNTER[kind]!;
  const [row] = await q<{ plays: number; ends: number }>(
    `update cartridges set ${col} = ${col} + 1${kind === "start" ? ", last_play_at = now()" : ""} where slug = $1 returning plays, ends`,
    [slug],
  );

  if (!planOf(game.plan ?? "owner").notifications) return ok;
  const base = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, "") ?? new URL(req.url).origin;
  const where = `${game.company} · ${game.job_title}`;
  if (kind === "start") {
    const recent = game.notified_at && Date.now() - new Date(game.notified_at).getTime() < BURST_MIN * 60_000;
    if (!recent) {
      await q("update cartridges set notified_at = now() where slug = $1", [slug]);
      await ntfy({
        title: label ? `🎮 ${who} joue à ${game.title} !` : `🎮 On joue à ${game.title} !`,
        message: `${where}\nPartie n°${row?.plays ?? 1}`,
        click: `${base}/studio`,
        tags: ["video_game"],
        priority: 4,
      });
    }
  } else if (kind === "end") {
    await ntfy({ title: `🏁 ${label ? `${who} a terminé` : ""} ${game.title} ${label ? "" : "terminé "}jusqu'au bout`.replace(/\s+/g, " ").trim(), message: where, click: `${base}/studio`, tags: ["checkered_flag"], priority: 3 });
  }
  return ok;
}
