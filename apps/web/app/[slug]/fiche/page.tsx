import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getCartridge } from "@/lib/cartridges";
import PrintButton from "./PrintButton";
import "./fiche.css";

export const dynamic = "force-dynamic";
type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const c = await getCartridge((await params).slug);
  return { title: c?.profile ? `Pourquoi ${c.profile.name} · fiche` : "Fiche", robots: { index: false, follow: false } };
}

const STATUS = { proven: "Prouvé", partial: "En partie", gap: "À développer" } as const;

/** Fiche « pourquoi moi » d'un jeu de CV, mise en page pour l'impression A4 (et donc le PDF). */
export default async function Fiche({ params }: Props) {
  const { slug } = await params;
  const c = await getCartridge(slug);
  if (!c?.profile) notFound();
  const p = c.profile;
  const h = await headers();
  const origin = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, "") ?? `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  const byId = new Map(p.timeline.map((t) => [t.id, t]));
  const proof = (ids: string[]) => ids.map((id) => byId.get(id)).filter(Boolean).map((t) => `${t!.title}${t!.org ? ` (${t!.org})` : ""}`).join(" ; ");
  const links = [p.links.email, p.links.linkedin, p.links.github, p.links.portfolio].filter(Boolean);
  return (
    <main className="fiche">
      <div className="f-bar"><PrintButton /><a href={`/${slug}`}>← revenir au jeu</a></div>
      <header>
        <h1>{p.name}</h1>
        {p.headline && <p className="f-head">{p.headline}</p>}
        {p.target?.job && <p className="f-target">Candidature : <b>{p.target.job}</b>{p.target.company ? ` — ${p.target.company}` : ""}</p>}
        {links.length > 0 && <p className="f-links">{links.join(" · ")}</p>}
      </header>

      {p.whyMe.length > 0 && (
        <section>
          <h2>Pourquoi moi pour ce poste</h2>
          <table>
            <thead><tr><th>Exigence du poste</th><th>Statut</th><th>Ce que j&apos;apporte</th></tr></thead>
            <tbody>
              {p.whyMe.map((w, i) => (
                <tr key={i}>
                  <td>{w.requirement}</td>
                  <td className={`s-${w.status}`}>{STATUS[w.status]}</td>
                  <td>{w.argument}{proof(w.evidence) && <small>Preuve : {proof(w.evidence)}</small>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section>
        <h2>Parcours</h2>
        {p.timeline.map((t) => (
          <div className="f-step" key={t.id}>
            <span>{t.period}</span>
            <div>
              <b>{t.title}</b>{t.org && <> — {t.org}</>}
              {t.learned.length > 0 && <p>Appris : {t.learned.join(" · ")}</p>}
            </div>
          </div>
        ))}
      </section>

      {p.transferable.length > 0 && (
        <section>
          <h2>Ce qui se transfère</h2>
          <ul>{p.transferable.map((t, i) => <li key={i}>{t.from} → <b>{t.to}</b></li>)}</ul>
        </section>
      )}

      {p.skills.length > 0 && (
        <section>
          <h2>Compétences</h2>
          <p className="f-skills">{p.skills.map((s) => s.name).join(" · ")}</p>
        </section>
      )}

      <footer>
        Mon jeu de candidature : <b>{origin}/{slug}</b> — chaque fait de cette fiche est tiré de mon CV.
      </footer>
    </main>
  );
}
