import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import SiteNav from "@/components/site/SiteNav";
import RecruiterLinks from "@/components/cv/RecruiterLinks";
import { gameByToken, linkStats } from "@/lib/cv";
import { addLink, eraseMine, removeLink, setTopic } from "./actions";
import "../../cv.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Gérer mon jeu · PRESS HIRE", robots: { index: false, follow: false } };

type Props = { params: Promise<{ token: string }> };

/** Page de gestion d'un jeu de CV : accessible seulement avec le lien secret donné à la création. */
export default async function ManagePage({ params }: Props) {
  const { token } = await params;
  const game = await gameByToken(token);
  if (!game) notFound();
  const links = await linkStats(game.slug);
  const h = await headers();
  const origin = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, "") ?? `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  const until = game.expiresAt ? new Date(game.expiresAt).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" }) : null;
  return (
    <>
      <SiteNav current="/cv" />
      <main className="crt cv-page cv-manage">
        <section className="home-sec">
          <h1 className="logo" style={{ fontSize: 22 }}>GÉRER MON JEU</h1>
          <div className="panel">
            <h2>« {game.title} »{game.name ? ` — ${game.name}` : ""}</h2>
            <div className="home-cta">
              <a className="btn8 go" href={`/${game.slug}`} target="_blank" rel="noreferrer">JOUER ▶</a>
              <a className="btn8" href={`/${game.slug}/fiche`} target="_blank" rel="noreferrer">FICHE « POURQUOI MOI » (PDF)</a>
            </div>
            <p className="small">Lien général (sans suivi par recruteur) : <code>{origin}/{game.slug}</code>{until ? ` · supprimé automatiquement le ${until}` : ""}</p>
          </div>

          <RecruiterLinks
            slug={game.slug}
            origin={origin}
            links={links}
            add={addLink.bind(null, token)}
            remove={async (code: string) => { "use server"; await removeLink(token, code); }}
          />

          <div className="panel">
            <h2>NOTIFICATIONS</h2>
            <p className="small">
              Installe l&apos;appli gratuite <a href="https://ntfy.sh" target="_blank" rel="noreferrer">ntfy</a>, abonne-toi à un sujet difficile à deviner,
              et indique-le ici : tu reçois une notification quand un recruteur ouvre ton jeu, arrive au boss ou le termine.
            </p>
            <form className="inline" action={setTopic.bind(null, token)}>
              <input name="topic" defaultValue={game.notifyTopic ?? ""} placeholder="ex. camille-candidatures-7f3k" pattern="[A-Za-z0-9_\-]{6,64}" />
              <button className="btn8">ENREGISTRER</button>
            </form>
          </div>

          <div className="panel">
            <h2>SUPPRIMER</h2>
            <p className="small">Efface le jeu, sa fiche, ses liens et ses statistiques. C&apos;est définitif.</p>
            <form action={eraseMine.bind(null, token)}>
              <button className="btn8 danger">SUPPRIMER MON JEU</button>
            </form>
          </div>
        </section>
      </main>
    </>
  );
}
