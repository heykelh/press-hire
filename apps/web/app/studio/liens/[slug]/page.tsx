import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import RecruiterLinks from "@/components/cv/RecruiterLinks";
import { createLink, deleteLink, linkStats } from "@/lib/cv";
import { q } from "@/lib/db";
import { getSession } from "@/lib/session";
import "../../../cv/cv.css";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

/** Studio : un lien par recruteur pour un jeu d'offre publié. */
export default async function StudioLinks({ params }: Props) {
  const { slug } = await params;
  const session = await getSession();
  if (!session) redirect("/studio");
  const [game] = await q<{ title: string; company: string }>(
    "select data->'design'->'title'->>'fr' as title, company from cartridges where slug = $1 and owner_id = $2",
    [slug, session.accountId],
  );
  if (!game) notFound();
  const h = await headers();
  const origin = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, "") ?? `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  const links = await linkStats(slug);

  async function add(form: FormData) {
    "use server";
    const s = await getSession();
    const [own] = await q("select 1 from cartridges where slug = $1 and owner_id = $2", [slug, s?.accountId ?? ""]);
    const label = String(form.get("label") ?? "").trim();
    if (own && label) await createLink(slug, label);
    revalidatePath(`/studio/liens/${slug}`);
  }
  async function remove(code: string) {
    "use server";
    const s = await getSession();
    const [own] = await q("select 1 from cartridges where slug = $1 and owner_id = $2", [slug, s?.accountId ?? ""]);
    if (own) await deleteLink(slug, code);
    revalidatePath(`/studio/liens/${slug}`);
  }

  return (
    <main className="crt cv-page cv-manage">
      <section className="home-sec">
        <p><a href="/studio#jeux">← retour au studio</a></p>
        <h1 className="logo" style={{ fontSize: 20 }}>{game.title}</h1>
        <p className="small">{game.company} · les notifications arrivent sur ton ntfy habituel, avec le nom du recruteur.</p>
        <RecruiterLinks slug={slug} origin={origin} links={links} add={add} remove={remove} />
      </section>
    </main>
  );
}
