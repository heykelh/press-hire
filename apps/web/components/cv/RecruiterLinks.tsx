import type { LinkStats } from "@/lib/cv";

const when = (d: string | null) =>
  d ? new Date(d).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";

/**
 * Un lien par recruteur, avec ce qu'il a fait : ouvert, arrivé au boss, terminé.
 * Sert au mode CV (lien de gestion) et au studio (jeux d'offres).
 */
export default function RecruiterLinks({
  slug, origin, links, add, remove,
}: {
  slug: string;
  origin: string;
  links: LinkStats[];
  add: (form: FormData) => Promise<void>;
  remove: (code: string) => Promise<void>;
}) {
  return (
    <div className="panel">
      <h2>LIENS PAR RECRUTEUR</h2>
      <p className="small">Crée un lien pour chaque candidature : tu verras qui a ouvert ton jeu, qui est arrivé au boss et qui l&apos;a terminé.</p>
      <form className="inline" action={add}>
        <input name="label" placeholder="ex. Wavestone — Sophie (RH)" maxLength={80} required />
        <button className="btn8 go">CRÉER UN LIEN</button>
      </form>
      {links.length > 0 && (
        <table>
          <thead>
            <tr><th>Recruteur</th><th>Ouvert</th><th>Boss</th><th>Fini</th><th>Dernière partie</th><th /></tr>
          </thead>
          <tbody>
            {links.map((l) => (
              <tr key={l.code}>
                <td>{l.label}<br /><code>{origin}/{slug}?r={l.code}</code></td>
                <td><span className={`pill${l.started ? " on" : ""}`}>{l.started}</span></td>
                <td><span className={`pill${l.boss ? " on" : ""}`}>{l.boss}</span></td>
                <td><span className={`pill${l.ended ? " on" : ""}`}>{l.ended}</span></td>
                <td>{when(l.lastPlay)}</td>
                <td>
                  <form action={remove.bind(null, l.code)}><button className="btn8" title="Supprimer ce lien">✕</button></form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
