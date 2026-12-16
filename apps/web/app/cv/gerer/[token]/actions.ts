"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createLink, deleteLink, eraseGame, gameByToken } from "@/lib/cv";
import { q } from "@/lib/db";

/** Chaque action revérifie le lien secret : sans lui, rien n'est possible. */
async function owned(token: string) {
  const g = await gameByToken(token);
  if (!g) throw new Error("lien de gestion invalide");
  return g;
}

export async function addLink(token: string, form: FormData) {
  const g = await owned(token);
  const label = String(form.get("label") ?? "").trim();
  if (label) await createLink(g.slug, label);
  revalidatePath(`/cv/gerer/${token}`);
}

export async function removeLink(token: string, code: string) {
  const g = await owned(token);
  await deleteLink(g.slug, code);
  revalidatePath(`/cv/gerer/${token}`);
}

export async function setTopic(token: string, form: FormData) {
  const g = await owned(token);
  const topic = String(form.get("topic") ?? "").trim();
  await q("update cartridges set notify_topic = $2 where slug = $1", [g.slug, /^[A-Za-z0-9_-]{6,64}$/.test(topic) ? topic : null]);
  revalidatePath(`/cv/gerer/${token}`);
}

export async function eraseMine(token: string) {
  const g = await owned(token);
  await eraseGame(g.slug);
  redirect("/cv?supprime=1");
}
