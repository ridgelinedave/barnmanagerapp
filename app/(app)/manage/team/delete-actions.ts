"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getViewer } from "@/lib/session";
import { barnToday } from "@/lib/dates";
import { MEDIA_BUCKETS } from "@/lib/media";
import { SIGNED_FORMS_BUCKET } from "@/lib/paperwork";

/**
 * Delete a rider, or a whole family (admin only, David 2026-12-02).
 *
 * NO NEW SQL. Both tables already have an admin-only DELETE policy (0003), and
 * every table that points at a rider or a family cascades or clears (read from
 * the live schema 2026-12-02):
 *   a rider   → lesson bookings, makeup offers, horse assignments, forms, show
 *               entries and results, emergency contacts, standing enrollments
 *               (whose AFTER DELETE trigger clears their future bookings)
 *   a family  → its riders (and all of the above), its forms, pending invites
 *               and supply requests; a horse it owns keeps the horse and loses
 *               the owner; a login in it stays and is unlinked from it.
 * Every write runs on the ADMIN'S OWN SESSION, so RLS decides; the check here
 * only turns a refusal into a sentence. Logins (auth users) are never deleted
 * here, and Academy progress belongs to a login, so it stays with the login.
 *
 * `…Impact` reads what would go, for the confirm step: the admin sees it
 * before anything is deleted. Counts, not guesses: each is a query.
 */
export type DeleteImpact = { error: string | null; goes: string[]; stays: string[] };
export type DeletedState = { error: string | null; done: boolean };

const DENIED = "Only an admin can delete riders and families.";

async function isAdmin(): Promise<boolean> {
  const state = await getViewer();
  return state.status === "viewer" && state.viewer.role === "admin";
}

type Client = Awaited<ReturnType<typeof createClient>>;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

async function count(
  supabase: Client,
  table: string,
  column: string,
  ids: string[],
  where: { eq?: [string, string]; isNull?: string[] } = {},
): Promise<number> {
  if (ids.length === 0) return 0;
  let query = supabase.from(table).select("id", { count: "exact", head: true }).in(column, ids);
  if (where.eq) query = query.eq(where.eq[0], where.eq[1]);
  for (const col of where.isNull ?? []) query = query.is(col, null);
  const { count: n, error } = await query;
  if (error) throw new Error(error.message);
  return n ?? 0;
}

/** What goes with these riders, as sentences (zero counts left out). */
async function riderLosses(supabase: Client, riderIds: string[]): Promise<string[]> {
  const today = barnToday();
  const [upcoming, history, standing, forms, entries, results, contacts, horses, offers] = await Promise.all([
    supabase
      .from("lesson_riders")
      .select("id, lesson_instances!inner(date)", { count: "exact", head: true })
      .in("rider_id", riderIds.length ? riderIds : ["00000000-0000-0000-0000-000000000000"])
      .eq("status", "booked")
      .gte("lesson_instances.date", today)
      .then(({ count: n, error }) => {
        if (error) throw new Error(error.message);
        return n ?? 0;
      }),
    supabase
      .from("lesson_riders")
      .select("id, lesson_instances!inner(date)", { count: "exact", head: true })
      .in("rider_id", riderIds.length ? riderIds : ["00000000-0000-0000-0000-000000000000"])
      .lt("lesson_instances.date", today)
      .then(({ count: n, error }) => {
        if (error) throw new Error(error.message);
        return n ?? 0;
      }),
    count(supabase, "lesson_enrolments", "rider_id", riderIds),
    count(supabase, "form_submissions", "rider_id", riderIds),
    count(supabase, "show_entries", "rider_id", riderIds),
    count(supabase, "show_results", "rider_id", riderIds),
    count(supabase, "emergency_contacts", "rider_id", riderIds),
    count(supabase, "horse_riders", "rider_id", riderIds),
    count(supabase, "backfill_offers", "rider_id", riderIds, { eq: ["status", "sent"] }),
  ]);
  return [
    upcoming && `${plural(upcoming, "booked lesson", "booked lessons")} from today on (the seats open up)`,
    standing && plural(standing, "standing enrollment", "standing enrollments"),
    history && `${plural(history, "past lesson", "past lessons")} from the schedule history`,
    forms && plural(forms, "form", "forms"),
    entries && plural(entries, "show entry", "show entries"),
    results && plural(results, "show result", "show results"),
    contacts && plural(contacts, "emergency contact", "emergency contacts"),
    horses && plural(horses, "horse assignment", "horse assignments"),
    offers && plural(offers, "open makeup offer", "open makeup offers"),
  ].filter((line): line is string => Boolean(line));
}

/** A login linked to a rider: it stays, unlinked, with its Academy progress. */
async function loginLines(supabase: Client, profileIds: string[], how: string): Promise<string[]> {
  if (profileIds.length === 0) return [];
  const { data: people, error } = await supabase.from("profiles").select("id, full_name").in("id", profileIds);
  if (error) throw new Error(error.message);
  const lines: string[] = [];
  for (const person of people ?? []) {
    const watched = await count(supabase, "learning_progress", "profile_id", [person.id]);
    const name = person.full_name ?? "A login";
    lines.push(
      `${name}'s login stays, ${how}` +
        (watched ? `; their Academy progress (${plural(watched, "lesson", "lessons")}) stays with it` : ""),
    );
  }
  return lines;
}

export async function riderDeleteImpact(riderId: string): Promise<DeleteImpact> {
  if (!(await isAdmin())) return { error: DENIED, goes: [], stays: [] };
  const supabase = await createClient();
  try {
    const { data: rider, error } = await supabase.from("riders").select("id, profile_id").eq("id", riderId).maybeSingle();
    if (error || !rider) return { error: "That rider is already gone.", goes: [], stays: [] };
    const goes = await riderLosses(supabase, [rider.id]);
    const stays = await loginLines(supabase, rider.profile_id ? [rider.profile_id] : [], "no longer linked to a rider");
    return { error: null, goes, stays };
  } catch {
    return { error: "Couldn't check what goes with this rider. Try again.", goes: [], stays: [] };
  }
}

export async function familyDeleteImpact(familyId: string): Promise<DeleteImpact> {
  if (!(await isAdmin())) return { error: DENIED, goes: [], stays: [] };
  const supabase = await createClient();
  try {
    const { data: family, error } = await supabase.from("families").select("id").eq("id", familyId).maybeSingle();
    if (error || !family) return { error: "That family is already gone.", goes: [], stays: [] };
    const [{ data: riders }, { data: logins }, { data: horses }] = await Promise.all([
      supabase.from("riders").select("id, name, profile_id").eq("family_id", familyId).order("name"),
      supabase.from("profiles").select("id").eq("family_id", familyId),
      supabase.from("horses").select("name").eq("owner_family_id", familyId).order("name"),
    ]);
    const riderIds = (riders ?? []).map((r) => r.id);
    const [losses, forms, invites, supplies] = await Promise.all([
      riderLosses(supabase, riderIds),
      count(supabase, "form_submissions", "family_id", [familyId], { isNull: ["rider_id"] }),
      count(supabase, "invites", "family_id", [familyId], { isNull: ["accepted_at", "revoked_at"] }),
      count(supabase, "supply_items", "family_id", [familyId]),
    ]);
    const goes = [
      riderIds.length && `${plural(riderIds.length, "rider", "riders")}: ${(riders ?? []).map((r) => r.name).join(", ")}`,
      ...losses,
      forms && plural(forms, "family form", "family forms"),
      invites && plural(invites, "pending invite", "pending invites"),
      supplies && plural(supplies, "supply request", "supply requests"),
    ].filter((line): line is string => Boolean(line));
    // A login can be both in the family and a rider's own; name it once.
    const loginIds = [...new Set([...(logins ?? []).map((l) => l.id), ...(riders ?? []).map((r) => r.profile_id).filter((id): id is string => Boolean(id))])];
    const stays = [
      ...(horses ?? []).map((h) => `${h.name} stays, with no owner`),
      ...(await loginLines(supabase, loginIds, "no longer in a family")),
    ];
    return { error: null, goes, stays };
  } catch {
    return { error: "Couldn't check what goes with this family. Try again.", goes: [], stays: [] };
  }
}

/** Files that live in Storage, removed after the rows are gone (best effort: a leftover file is unreachable). */
async function removeFiles(supabase: Client, photoPaths: string[], documentPaths: string[]) {
  if (photoPaths.length) await supabase.storage.from(MEDIA_BUCKETS.rider).remove(photoPaths).catch(() => undefined);
  if (documentPaths.length) await supabase.storage.from(SIGNED_FORMS_BUCKET).remove(documentPaths).catch(() => undefined);
}

function revalidate() {
  revalidatePath("/manage/team");
  revalidatePath("/manage/clients");
  revalidatePath("/schedule");
  revalidatePath("/home");
}

export async function deleteRider(_prev: DeletedState, formData: FormData): Promise<DeletedState> {
  if (!(await isAdmin())) return { error: DENIED, done: false };
  const id = String(formData.get("id") ?? "");
  if (!id) return { error: "Missing rider.", done: false };
  const supabase = await createClient();

  const [{ data: rider }, { data: docs }] = await Promise.all([
    supabase.from("riders").select("photo_path").eq("id", id).maybeSingle(),
    supabase.from("form_submissions").select("document_path").eq("rider_id", id),
  ]);
  const { data, error } = await supabase.from("riders").delete().eq("id", id).select("id");
  if (error || !data?.length) return { error: "That rider wasn't deleted. Try again.", done: false };

  await removeFiles(
    supabase,
    rider?.photo_path ? [rider.photo_path] : [],
    (docs ?? []).map((d) => d.document_path).filter((p): p is string => Boolean(p)),
  );
  revalidate();
  return { error: null, done: true };
}

export async function deleteFamily(_prev: DeletedState, formData: FormData): Promise<DeletedState> {
  if (!(await isAdmin())) return { error: DENIED, done: false };
  const id = String(formData.get("id") ?? "");
  if (!id) return { error: "Missing family.", done: false };
  const supabase = await createClient();

  const [{ data: riders }, { data: docs }] = await Promise.all([
    supabase.from("riders").select("photo_path").eq("family_id", id),
    supabase.from("form_submissions").select("document_path").eq("family_id", id),
  ]);
  const { data, error } = await supabase.from("families").delete().eq("id", id).select("id");
  if (error || !data?.length) return { error: "That family wasn't deleted. Try again.", done: false };

  await removeFiles(
    supabase,
    (riders ?? []).map((r) => r.photo_path).filter((p): p is string => Boolean(p)),
    (docs ?? []).map((d) => d.document_path).filter((p): p is string => Boolean(p)),
  );
  revalidate();
  return { error: null, done: true };
}
