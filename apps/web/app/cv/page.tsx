import type { Metadata } from "next";
import SiteNav from "@/components/site/SiteNav";
import CvForm from "@/components/cv/CvForm";
import "./cv.css";

export const metadata: Metadata = {
  title: "Mon CV en jeu · PRESS HIRE",
  description: "Envoie ton CV (et l'offre visée) : PRESS HIRE en fait un jeu rétro 8-bit qui raconte ton parcours et montre pourquoi tu es la bonne personne.",
};

/** Mode CV : page publique, ouverte à tous les visiteurs. */
export default function CvPage() {
  return (
    <>
      <SiteNav current="/cv" />
      <main className="crt cv-page">
        <section className="home-hero">
          <h1 className="logo">MON CV EN JEU</h1>
          <p className="lead">
            Ton CV, et si tu veux l&apos;offre visée : PRESS HIRE en fait un jeu rétro 8-bit. Le recruteur vit ton parcours niveau par niveau,
            voit ce que tu as appris, et termine sur <b>pourquoi tu es la bonne personne</b> pour ce poste.
          </p>
        </section>
        <section className="home-sec cv-how">
          <div className="home-steps">
            <div><b>1 · TON CV</b>PDF, Word ou texte collé. Ajoute le lien ou le texte de l&apos;offre visée pour un jeu taillé pour ce poste.</div>
            <div><b>2 · RIEN D&apos;INVENTÉ</b>Chaque fait affiché est retrouvé mot pour mot dans ton CV. Ce qui n&apos;y figure pas est écarté.</div>
            <div><b>3 · UN LIEN PAR RECRUTEUR</b>Tu crées un lien pour chaque candidature et tu vois qui a joué, jusqu&apos;où, et quand.</div>
          </div>
        </section>
        <CvForm />
        <section className="home-sec cv-privacy">
          <h2>TES DONNÉES</h2>
          <ul>
            <li>Le fichier de ton CV n&apos;est <b>jamais enregistré</b> : son texte est lu par un modèle d&apos;IA le temps de créer le jeu, puis oublié.</li>
            <li>Le jeu ne garde que la fiche profil vérifiée (parcours, compétences, citations du CV). Ton e-mail n&apos;y figure que si tu le demandes.</li>
            <li>Le jeu n&apos;est pas référencé par les moteurs de recherche : seuls ceux qui ont le lien peuvent y jouer.</li>
            <li>Il est <b>supprimé automatiquement au bout de 90 jours</b>, ou quand tu veux depuis ton lien de gestion.</li>
            <li>Ton adresse IP n&apos;est pas conservée : seule une empreinte qui change chaque jour sert à limiter les abus.</li>
          </ul>
        </section>
        <p className="home-foot">PRESS HIRE · jeux de candidature rétro</p>
      </main>
    </>
  );
}
