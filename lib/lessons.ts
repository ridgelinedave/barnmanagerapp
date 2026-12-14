import "server-only";

import type { PickerRider } from "@/lib/rider-picker";

import { createClient } from "@/lib/supabase/server";
import { supabaseConfigured } from "@/lib/env";
import { featureEnabled } from "@/config/barn";
import type {
  Level,
  BackfillOffer,
  EligibleRider,
  LessonEnrolment,
  LessonInstance,
  LessonRider,
  LessonTemplate,
  Rider,
} from "@/lib/types";

/**
 * Lesson reads.
 *
 * As everywhere else in this codebase, none of these re-implement visibility.
 * A parent's session asking for "instances on this date" gets back only the
 * ones a rider of theirs is in, because `family_sees_instance()` says so in the
 * policy. Filtering again here would give the rule a second home.
 */
export async function listInstancesForDate(date: string): Promise<LessonInstance[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("lesson_instances")
    .select("*")
    .eq("date", date)
    .order("start_time", { ascending: true });

  if (error) return [];
  return (data ?? []) as LessonInstance[];
}

/** Upcoming instances from `from` (inclusive) forward. */
export async function listUpcomingInstances(from: string, through: string): Promise<LessonInstance[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("lesson_instances")
    .select("*")
    .gte("date", from)
    .lte("date", through)
    .order("date", { ascending: true })
    .order("start_time", { ascending: true });

  if (error) return [];
  return (data ?? []) as LessonInstance[];
}

export async function listLessonRidersForInstances(
  instanceIds: string[],
): Promise<LessonRider[]> {
  if (!supabaseConfigured() || instanceIds.length === 0) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("lesson_riders")
    .select("*")
    .in("instance_id", instanceIds);

  if (error) return [];
  return (data ?? []) as LessonRider[];
}

export async function listLessonTemplates(): Promise<LessonTemplate[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("lesson_templates")
    .select("*")
    .order("weekday", { ascending: true })
    .order("start_time", { ascending: true });

  if (error) return [];
  return (data ?? []) as LessonTemplate[];
}

/**
 * Backfill offers the caller may see.
 *
 * RLS returns a parent only their own riders' offers, so the parent screens
 * pass no filter beyond status.
 */
export async function listOffers(options?: {
  instanceIds?: string[];
  outstandingOnly?: boolean;
  /**
   * Also include offers answered in the last N minutes.
   *
   * Without this, answering an offer makes the card vanish: the page
   * revalidates, the offer is no longer 'sent', the component unmounts and
   * takes its confirmation message with it. The parent taps Accept and watches
   * the thing disappear, which reads as "did that work?" on the one screen
   * where it matters most. Carrying the answered offer for a few minutes turns
   * the outcome into real state that survives a refresh, rather than a toast
   * that lives only in React.
   */
  recentlyAnsweredMinutes?: number;
}): Promise<BackfillOffer[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  let query = supabase.from("backfill_offers").select("*");

  if (options?.instanceIds) {
    if (options.instanceIds.length === 0) return [];
    query = query.in("instance_id", options.instanceIds);
  }

  if (options?.outstandingOnly) {
    const since = options.recentlyAnsweredMinutes
      ? new Date(Date.now() - options.recentlyAnsweredMinutes * 60_000).toISOString()
      : null;
    query = since
      ? query.or(`status.eq.sent,responded_at.gte.${since}`)
      : query.eq("status", "sent");
  }

  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) return [];
  return (data ?? []) as BackfillOffer[];
}

/**
 * Riders who could take a released seat.
 *
 * Eligibility (active, level match, not already in the lesson) is decided by
 * the database function, not here — the same function the engine re-checks
 * against when the offers are actually sent, so the list the admin sees and
 * the rule that is enforced cannot drift apart.
 */
export async function listEligibleRiders(instanceId: string): Promise<EligibleRider[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("eligible_backfill_riders", {
    instance: instanceId,
  });

  if (error) return [];
  return (data ?? []) as EligibleRider[];
}

/** Rider levels. Read-all-authenticated lookup. */
export async function listLevels(): Promise<Level[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase.from("levels").select("*").order("sort");
  if (error) return [];
  return (data ?? []) as Level[];
}

/** Riders the caller may see. RLS scopes a parent to their own family. */
export async function listVisibleRiders(): Promise<Rider[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("riders")
    .select("*")
    .eq("active", true)
    .order("name", { ascending: true });

  if (error) return [];
  return (data ?? []) as Rider[];
}

/**
 * EVERY rider, active or not, with their client's status: what the barn's
 * rider picker needs (lib/rider-picker.ts). The inactive ones are there for
 * the counts — "No active riders" is not "No riders yet" — and are never
 * offered. Admin screens only; RLS scopes anyone else anyway.
 */
export async function listPickerRiders(): Promise<PickerRider[]> {
  if (!supabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("riders")
    .select("id, name, level_id, active, families(status)")
    .order("name", { ascending: true });

  if (error) return [];
  return (data ?? []).map((r) => {
    const family = (Array.isArray(r.families) ? r.families[0] : r.families) as { status?: string } | null;
    const status = family?.status;
    return {
      id: r.id as string,
      name: r.name as string,
      level_id: (r.level_id as string | null) ?? null,
      active: Boolean(r.active),
      client_status: status === "on_break" || status === "inactive" || status === "active" ? status : null,
    };
  });
}

/**
 * Recurring enrolments still running (no end, or ending today or later).
 * Empty while `lessonSeries` is off: the table does not exist before 0025.
 */
export async function listOpenEnrolments(today: string): Promise<LessonEnrolment[]> {
  if (!supabaseConfigured() || !featureEnabled("lessonSeries")) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("lesson_enrolments")
    .select("*")
    .or(`ends_on.is.null,ends_on.gte.${today}`)
    .order("anchor_date");

  if (error) return [];
  return (data ?? []) as LessonEnrolment[];
}
