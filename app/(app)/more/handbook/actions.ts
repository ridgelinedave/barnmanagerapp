"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getViewer } from "@/lib/session";
import { featureEnabled } from "@/config/barn";

export type HandbookState = { error: string | null; message: string | null };

/**
 * Save one handbook section's wording. On the admin's own session: the
 * update policy is admin-only and handbook_sections_guard lets only the body
 * change, stamping who and when itself.
 */
export async function saveHandbookSection(_prev: HandbookState, formData: FormData): Promise<HandbookState> {
  const state = await getViewer();
  // Prep mode is enough: the admin writes the wording before the feature is on.
  if (!featureEnabled("studentPaperworkPrep") || state.status !== "viewer" || state.viewer.role !== "admin") {
    return { error: "Only an admin can edit the handbook.", message: null };
  }

  const id = String(formData.get("id") ?? "");
  // Not trimmed inside: the barn's line breaks are theirs.
  const body = String(formData.get("body_md") ?? "").replace(/\r\n/g, "\n").trim();
  if (!id) return { error: "Missing section.", message: null };

  const supabase = await createClient();
  const { data, error } = await supabase.from("handbook_sections").update({ body_md: body }).eq("id", id).select("id");
  if (error) return { error: error.message, message: null };
  if (!data?.length) return { error: "That section could not be saved.", message: null };

  revalidatePath("/more/handbook");
  return { error: null, message: "Saved." };
}
