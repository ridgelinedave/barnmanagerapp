"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getViewer } from "@/lib/session";
import { featureEnabled } from "@/config/barn";
import { SIGNED_FORMS_BUCKET, bulkMarkWaiverSigned, issuePacketTo, saveWaiverSetting, signedFormPath } from "@/lib/paperwork";
import { checkWaiverLink } from "@/lib/waiver-link";
import { barnToday } from "@/lib/dates";
import type { FormSubmission } from "@/lib/types";

/**
 * New student paperwork — the admin's actions (flag `studentPaperwork`).
 *
 * EVERY WRITE RUNS ON THE ADMIN'S OWN SESSION, never the service role. That
 * is deliberate: the guard triggers in 0033 do not bind the service role, so
 * a service-key write here would be the unguarded path. On the admin's
 * session the row policies and form_submissions_guard decide, and this file
 * only has to refuse early with a readable message.
 */
export type PaperworkState = { error: string | null; message: string | null };

const DENIED = "Only an admin can change student paperwork.";
const MAX_PDF_BYTES = 10 * 1024 * 1024;

const fail = (error: string): PaperworkState => ({ error, message: null });
const ok = (message: string): PaperworkState => ({ error: null, message });

async function requireAdmin() {
  // Prep mode is enough: the admin's screen runs before the full feature.
  if (!featureEnabled("studentPaperworkPrep")) return null;
  const state = await getViewer();
  if (state.status !== "viewer") return null;
  return state.viewer.role === "admin" ? state.viewer : null;
}

function text(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}

function revalidate() {
  revalidatePath("/manage/paperwork");
  revalidatePath("/more/forms");
  revalidatePath("/schedule");
}

/** Issue the three forms to one client. Safe to press again after adding a rider. */
export async function issuePaperwork(_prev: PaperworkState, formData: FormData): Promise<PaperworkState> {
  if (!(await requireAdmin())) return fail(DENIED);
  const familyId = text(formData, "family_id");
  if (!familyId) return fail("Pick a client.");

  const supabase = await createClient();
  const { issued, error } = await issuePacketTo(supabase, familyId);
  if (error) return fail(error);

  revalidate();
  return ok(issued === 0 ? "Nothing new to issue." : `Issued ${issued} ${issued === 1 ? "form" : "forms"}.`);
}

/**
 * Record that an externally signed form has been signed: the date on the
 * signed copy, and optionally the PDF itself.
 *
 * The PDF goes up FIRST, to <family_id>/<submission_id>.pdf in the private
 * signed-forms bucket (admin-only write, readable by the admin and that
 * family). If the row update is then refused the object is removed again, so
 * a copy never sits in the bucket for a form still marked awaiting.
 */
export async function markSigned(_prev: PaperworkState, formData: FormData): Promise<PaperworkState> {
  if (!(await requireAdmin())) return fail(DENIED);

  const id = text(formData, "id");
  const signedOn = text(formData, "signed_on");
  if (!id) return fail("Missing form.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(signedOn)) return fail("Give the date it was signed.");
  if (signedOn > barnToday()) return fail("That date has not happened yet.");

  const supabase = await createClient();
  const { data: submission } = await supabase
    .from("form_submissions")
    .select("*")
    .eq("id", id)
    .maybeSingle<FormSubmission>();
  if (!submission) return fail("That form is not available.");

  const file = formData.get("pdf");
  const pdf = file instanceof File && file.size > 0 ? file : null;
  if (pdf && pdf.type !== "application/pdf") return fail("The signed copy must be a PDF.");
  if (pdf && pdf.size > MAX_PDF_BYTES) return fail("That PDF is over 10 MB.");

  const path = signedFormPath(submission);
  if (pdf) {
    const { error: uploadError } = await supabase.storage
      .from(SIGNED_FORMS_BUCKET)
      .upload(path, pdf, { contentType: "application/pdf", upsert: true });
    if (uploadError) return fail(uploadError.message);
  }

  // The database refuses this for anything but an external-signature form,
  // and records who marked it (marked_signed_by) itself.
  const { error } = await supabase
    .from("form_submissions")
    .update({
      status: "complete",
      signed_externally_on: signedOn,
      ...(pdf ? { document_path: path } : {}),
    })
    .eq("id", id);

  if (error) {
    if (pdf && !submission.document_path) await supabase.storage.from(SIGNED_FORMS_BUCKET).remove([path]);
    return fail(error.message);
  }

  revalidate();
  return ok("Marked signed.");
}

/**
 * The admin's answer to one intake difference: take the client's answer, or
 * keep what is on file. Taking it goes through apply_intake(), the only path
 * from a signed intake to the records; keeping it is remembered on the
 * submission so the question is not asked again.
 */
export async function resolveIntake(_prev: PaperworkState, formData: FormData): Promise<PaperworkState> {
  if (!(await requireAdmin())) return fail(DENIED);

  const id = text(formData, "id");
  const key = text(formData, "key");
  const choice = text(formData, "choice");
  if (!id || !key) return fail("Missing form.");

  const supabase = await createClient();

  if (choice === "accept") {
    const { error } = await supabase.rpc("apply_intake", { p_submission: id, p_accept: [key] });
    if (error) return fail(error.message);
    revalidate();
    return ok("Updated.");
  }

  const { data: submission } = await supabase
    .from("form_submissions")
    .select("intake_dismissed")
    .eq("id", id)
    .maybeSingle<Pick<FormSubmission, "intake_dismissed">>();
  if (!submission) return fail("That form is not available.");

  const dismissed = [...new Set([...(submission.intake_dismissed ?? []), key])];
  const { error } = await supabase.from("form_submissions").update({ intake_dismissed: dismissed }).eq("id", id);
  if (error) return fail(error.message);

  revalidate();
  return ok("Kept.");
}

/** The switch: may a client book a rider who has no signed waiver. */
export async function setWaiverRequired(_prev: PaperworkState, formData: FormData): Promise<PaperworkState> {
  if (!(await requireAdmin())) return fail(DENIED);
  const required = formData.get("required") === "on";

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("barn_settings")
    .update({ require_waiver_to_book: required })
    .eq("id", true)
    .select("id");
  if (error) return fail(error.message);
  if (!data?.length) return fail("The setting could not be saved.");

  revalidate();
  return ok("Saved.");
}

/**
 * The waiver setting: where the waiver is signed (https only) and the line a
 * client reads before they go there. Admin only, prep mode included, on the
 * admin's own session — the row policy and 0033's https constraint decide
 * again in the database.
 */
export async function setWaiverLink(_prev: PaperworkState, formData: FormData): Promise<PaperworkState> {
  if (!(await requireAdmin())) return fail(DENIED);
  const checked = checkWaiverLink(text(formData, "url"), text(formData, "line"));
  if (!checked.ok) return fail(checked.error);

  const supabase = await createClient();
  const error = await saveWaiverSetting(supabase, checked.value.url, checked.value.line);
  if (error) return fail(error);

  revalidate();
  revalidatePath("/more/paperwork", "layout");
  return ok("Saved.");
}

/**
 * "Send reminder": an in-app notification to the client's own logins, linking
 * to that rider's paperwork screen. In-app only — email comes later (Resend
 * is deferred). On the admin's session, through the existing admin-insert
 * policy on notifications; nothing here is new SQL.
 */
export async function sendWaiverReminder(_prev: PaperworkState, formData: FormData): Promise<PaperworkState> {
  if (!(await requireAdmin())) return fail(DENIED);
  const riderId = text(formData, "rider_id");
  if (!riderId) return fail("Missing rider.");

  const supabase = await createClient();
  const { data: rider } = await supabase.from("riders").select("id, name, family_id").eq("id", riderId).maybeSingle();
  if (!rider) return fail("That rider is not available.");

  const { data: logins } = await supabase
    .from("profiles")
    .select("id")
    .eq("family_id", rider.family_id as string)
    .eq("role", "parent");
  if (!logins?.length) return fail("This client has no login yet, so there is nobody to remind.");

  const { error } = await supabase.from("notifications").insert(
    logins.map((login) => ({
      profile_id: login.id as string,
      type: "paperwork_reminder",
      title: "Paperwork to finish",
      body: `${rider.name as string}: the waiver still needs signing.`,
      link_path: `/more/paperwork/${rider.id as string}`,
    })),
  );
  if (error) return fail(error.message);

  return ok("Reminder sent.");
}

/** Bulk "Mark waiver signed": chosen riders, one date, an optional note, no PDF. */
export async function markManySigned(_prev: PaperworkState, formData: FormData): Promise<PaperworkState> {
  if (!(await requireAdmin())) return fail(DENIED);

  const riderIds = formData.getAll("rider_id").map(String).filter(Boolean);
  const signedOn = text(formData, "signed_on");
  const note = text(formData, "note") || null;
  if (riderIds.length === 0) return fail("Pick at least one rider.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(signedOn)) return fail("Give the date they signed.");
  if (signedOn > barnToday()) return fail("That date has not happened yet.");

  const supabase = await createClient();
  const { marked, error } = await bulkMarkWaiverSigned(supabase, riderIds, signedOn, note);
  if (error) return fail(error);

  revalidate();
  return ok(`Marked ${marked} ${marked === 1 ? "waiver" : "waivers"} signed.`);
}
