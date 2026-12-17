"use client";
import { useRef, useState } from "react";

type Line = { kind: "s" | "w" | "f" | "d" | "t"; text: string };
type Done = { slug: string; title: string; manage: string };

/** Formulaire du mode CV : envoi, journal de progression en direct, puis liens du jeu. */
export default function CvForm() {
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [done, setDone] = useState<Done | null>(null);
  const [paste, setPaste] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const push = (l: Line) => {
    setLines((x) => [...x, l]);
    requestAnimationFrame(() => logRef.current?.scrollTo({ top: 1e6 }));
  };

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setDone(null);
    setLines([]);
    const form = new FormData(e.currentTarget);
    setBusy(true);
    push({ kind: "s", text: "> INSERT COIN… création de ton jeu (2 à 4 minutes)" });
    try {
      let ended = false;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      let resume: string | null = null;
      // relais : le serveur passe la main quand il manque de temps, on relance aussitôt avec { resume }
      for (let relay = 0; relay <= 4; relay++) {
      const res = resume
        ? await fetch("/api/cv/generate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resume }) })
        : await fetch("/api/cv/generate", { method: "POST", body: form });
      resume = null;
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({ error: `erreur ${res.status}` }));
        setError(j.error ?? `erreur ${res.status}`);
        setLines([]);
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const arm = () => { clearTimeout(quiet); quiet = setTimeout(() => reader.cancel("silence").catch(() => {}), 90_000); };
      arm();
      for (;;) {
        const { value, done: end } = await reader.read();
        arm();
        if (end) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!raw) continue;
          const ev = JSON.parse(raw);
          if (ev.type === "wait") {
            setLines((x) => (x.at(-1)?.kind === "t" ? [...x.slice(0, -1), { kind: "t", text: `  ${ev.message}` }] : [...x, { kind: "t", text: `  ${ev.message}` }]));
          } else if (ev.type === "pause") { resume = ev.job; push({ kind: "s", text: `> ${ev.message}` }); }
          else if (ev.type === "step") push({ kind: "s", text: `> ${ev.message}` });
          else if (ev.type === "warn") push({ kind: "w", text: `! ${ev.message}` });
          else if (ev.type === "fail") { ended = true; push({ kind: "f", text: `✗ ${ev.message}` }); }
          else if (ev.type === "done") { ended = true; push({ kind: "d", text: `★ « ${ev.title} » est prêt !` }); setDone({ slug: ev.slug, title: ev.title, manage: ev.manage }); }
        }
      }
      if (ended || !resume) break;
      }
      clearTimeout(quiet);
      if (!ended) push({ kind: "f", text: "✗ La connexion a été coupée avant la fin. Réessaie." });
    } catch (err) {
      push({ kind: "f", text: `✗ connexion coupée : ${(err as Error).message}` });
    } finally {
      setBusy(false);
    }
  }

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return (
    <section className="home-sec">
      <form className="panel cv-form" onSubmit={submit}>
        <h2>1 · TON CV</h2>
        {paste ? (
          <textarea name="cvText" rows={10} placeholder="Colle ici le texte de ton CV…" required minLength={300} />
        ) : (
          <input type="file" name="cv" accept=".pdf,.docx,.txt,.md,application/pdf" required />
        )}
        <button type="button" className="cv-link" onClick={() => setPaste((p) => !p)}>
          {paste ? "Envoyer un fichier (PDF, Word) à la place" : "Ton CV est un scan ou le fichier ne passe pas ? Colle le texte"}
        </button>

        <h2>2 · L&apos;OFFRE VISÉE <small>(facultatif, mais c&apos;est là que le jeu devient redoutable)</small></h2>
        <input type="url" name="offerUrl" placeholder="Lien de l'offre (https://…)" />
        <textarea name="offerText" rows={4} placeholder="…ou colle le texte de l'offre (si le site demande une connexion)" />

        <h2>3 · OPTIONS</h2>
        <label className="cv-check"><input type="checkbox" name="showContact" /> Afficher mon e-mail dans le jeu (sinon seulement portfolio, GitHub, LinkedIn)</label>
        <label className="cv-field">
          Être prévenu quand un recruteur joue (facultatif) : un sujet <a href="https://ntfy.sh" target="_blank" rel="noreferrer">ntfy</a>, l&apos;appli gratuite de notifications
          <input type="text" name="notifyTopic" placeholder="ex. camille-candidatures-7f3k (invente un nom difficile à deviner)" pattern="[A-Za-z0-9_\-]{6,64}" />
        </label>
        <label className="cv-check cv-consent">
          <input type="checkbox" name="consent" required /> J&apos;accepte que le texte de mon CV soit lu par un modèle d&apos;IA pour créer le jeu.
          Le fichier n&apos;est pas conservé ; le jeu est supprimé au bout de 90 jours ou quand je le demande.
        </label>
        {error && <p className="cv-error">✗ {error}</p>}
        <button className="btn8 go" disabled={busy}>{busy ? "CRÉATION EN COURS…" : "CRÉER MON JEU ▶"}</button>
      </form>

      {lines.length > 0 && (
        <div className="st-log cv-log" ref={logRef} aria-live="polite">
          {lines.map((l, i) => <p key={i} className={l.kind}>{l.text}</p>)}
        </div>
      )}

      {done && (
        <div className="panel accent cv-done">
          <h2>★ TON JEU EST PRÊT</h2>
          <p>« {done.title} »</p>
          <div className="home-cta">
            <a className="btn8 go" href={`/${done.slug}`} target="_blank" rel="noreferrer">JOUER ▶</a>
            <a className="btn8" href={`/${done.slug}/fiche`} target="_blank" rel="noreferrer">FICHE « POURQUOI MOI » (PDF)</a>
            <a className="btn8" href={done.manage}>GÉRER MON JEU</a>
          </div>
          <p className="cv-secret">
            <b>Garde précieusement ton lien de gestion</b> : c&apos;est le seul moyen de créer des liens par recruteur, de voir qui a joué et de supprimer le jeu.
            <br /><code>{origin}{done.manage}</code>
          </p>
        </div>
      )}
    </section>
  );
}
