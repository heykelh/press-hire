"use client";
/** Le navigateur enregistre la page en PDF (« Enregistrer au format PDF » dans la fenêtre d'impression). */
export default function PrintButton() {
  return <button className="f-print" onClick={() => window.print()}>TÉLÉCHARGER EN PDF</button>;
}
