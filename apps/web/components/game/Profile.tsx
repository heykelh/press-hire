import type { Cartridge } from "@press-hire/cartridge";

type Profile = NonNullable<Cartridge["profile"]>;

const STATUS: Record<Profile["whyMe"][number]["status"], { label: string; cls: string }> = {
  proven: { label: "PROUVÉ", cls: "ok" },
  partial: { label: "EN PARTIE", cls: "mid" },
  gap: { label: "À DÉVELOPPER", cls: "gap" },
};

const linkOf = (url?: string) => (url ? (url.startsWith("http") ? url : `https://${url}`) : undefined);

/**
 * Fin d'un jeu de CV : pourquoi c'est la bonne personne (exigences ↔ preuves), le parcours, les contacts.
 * Tout vient de la fiche profil vérifiée (rien n'est écrit par le modèle ici).
 */
export default function ProfileEnd({ p, slug }: { p: Profile; slug: string }) {
  const byId = new Map(p.timeline.map((t) => [t.id, t]));
  const proof = (ids: string[]) => ids.map((id) => byId.get(id)).filter(Boolean).map((t) => `${t!.title}${t!.org ? ` · ${t!.org}` : ""}`);
  return (
    <>
      {p.whyMe.length > 0 && (
        <section className="g-panel g-whyme">
          <h3 className="g-h3">POURQUOI {p.name.split(" ")[0]!.toUpperCase()} POUR {p.target?.job ? `« ${p.target.job.toUpperCase()} »` : "CE POSTE"}</h3>
          <ul>
            {p.whyMe.map((w, i) => (
              <li key={i}>
                <span className={`g-st ${STATUS[w.status].cls}`}>{STATUS[w.status].label}</span>
                <b>{w.requirement}</b>
                <p>{w.argument}</p>
                {proof(w.evidence).length > 0 && <small>Preuve : {proof(w.evidence).join(" ; ")}</small>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="g-panel g-timeline">
        <h3 className="g-h3">LE PARCOURS DE {p.name.toUpperCase()}</h3>
        {p.headline && <p className="g-tl-head">{p.headline}</p>}
        <ol>
          {p.timeline.map((t) => (
            <li key={t.id} className={`k-${t.kind}`}>
              <span className="g-tl-when">{t.period || "—"}</span>
              <div>
                <b>{t.title}</b>{t.org && <i> · {t.org}</i>}
                {t.learned.length > 0 && <p>Appris : {t.learned.join(" · ")}</p>}
              </div>
            </li>
          ))}
        </ol>
        {p.transferable.length > 0 && (
          <div className="g-transfer">
            <b>CE QUI SE TRANSFÈRE</b>
            {p.transferable.map((t, i) => <p key={i}>{t.from} <span>→</span> {t.to}</p>)}
          </div>
        )}
      </section>
      <section className="g-panel g-contact">
        <h3 className="g-h3">CONTINUER AVEC {p.name.split(" ")[0]!.toUpperCase()}</h3>
        <div className="g-contact-row">
          <a className="g-btn" href={`/${slug}/fiche`} target="_blank" rel="noreferrer">FICHE « POURQUOI MOI » (PDF)</a>
          {p.links.email && <a className="g-btn" href={`mailto:${p.links.email}`}>E-MAIL</a>}
          {p.links.linkedin && <a className="g-btn" href={linkOf(p.links.linkedin)} target="_blank" rel="noreferrer">LINKEDIN</a>}
          {p.links.github && <a className="g-btn" href={linkOf(p.links.github)} target="_blank" rel="noreferrer">GITHUB</a>}
          {p.links.portfolio && <a className="g-btn" href={linkOf(p.links.portfolio)} target="_blank" rel="noreferrer">PORTFOLIO</a>}
        </div>
      </section>
    </>
  );
}
