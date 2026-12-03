import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { supabaseConfigured } from "@/lib/env";
import { barn, featureEnabled } from "@/config/barn";
import { ACKNOWLEDGEMENT_FIELDS, INTAKE_FIELDS, PACKET_NAMES, intakeConflicts, type IntakeConflict } from "@/lib/paperwork-defs";
import type {
  EmergencyContact,
  Family,
  FormKind,
  FormSubmission,
  FormTemplate,
  HandbookSection,
  Rider,
} from "@/lib/types";

/**
 * New student paperwork — reads and the issuing rule (migration 0033).
 *
 * EVERYTHING HERE IS BEHIND THE `studentPaperwork` FLAG, and returns "nothing"
 * while it is off, because the tables and columns it reads do not exist until
 * 0033 is applied. Every read runs on the viewer's own session, so RLS decides
 * what comes back; nothing here uses the service role.
 */
export const SIGNED_FORMS_BUCKET = "signed-forms";

/** The object name of a signed copy: <family_id>/<submission_id>.pdf. */
export function signedFormPath(submission: Pick<FormSubmission, "id" | "family_id">): string {
  return `${submission.family_id}/${submission.id}.pdf`;
}

function on(): boolean {
  return featureEnabled("studentPaperwork") && supabaseConfigured();
}

/** The admin's Paperwork screen also runs in prep mode (studentPaperworkPrep). */
function adminOn(): boolean {
  return featureEnabled("studentPaperworkPrep") && supabaseConfigured();
}

/* -------------------------------------------------------------------------- */
/* The packet                                                                  */
/* -------------------------------------------------------------------------- */

/** The three templates "Issue new student paperwork" hands out, by kind. */
export type Packet = Partial<Record<Exclude<FormKind, "native">, FormTemplate>>;

export async function loadPacket(): Promise<Packet> {
  if (!on()) return {};
  const supabase = await createClient();
  const { data } = await supabase
    .from("form_templates")
    .select("*")
    .eq("new_student_packet", true)
    .eq("active", true)
    .order("created_at", { ascending: true });

  const packet: Packet = {};
  for (const template of (data ?? []) as FormTemplate[]) {
    const kind = template.kind ?? "native";
    if (kind !== "native" && !packet[kind]) packet[kind] = template;
  }
  return packet;
}

/**
 * Create whichever of the three packet templates is missing. Runs on the
 * ADMIN's session (form_templates is admin-insert under RLS). The waiver
 * template is a title and a link from config/barn.ts — never its text.
 */
export async function ensurePacket(supabase: SupabaseClient): Promise<string | null> {
  const { data: existing, error } = await supabase
    .from("form_templates")
    .select("kind")
    .eq("new_student_packet", true)
    .eq("active", true);
  if (error) return error.message;

  const have = new Set((existing ?? []).map((t) => t.kind as string));
  const rows: Record<string, unknown>[] = [];

  if (!have.has("external_signature")) {
    rows.push({
      name: barn.paperwork.waiver.label,
      kind: "external_signature",
      external_url: barn.paperwork.waiver.url,
      // The provider line lives on the template from here on; the admin
      // changes it, with the link, on the Paperwork screen.
      description: barn.paperwork.waiver.line,
      applies_to: "rider",
      schema: [],
      required: true,
      new_student_packet: true,
    });
  }
  if (!have.has("intake")) {
    rows.push({
      name: PACKET_NAMES.intake,
      kind: "intake",
      applies_to: "rider",
      schema: INTAKE_FIELDS,
      required: true,
      new_student_packet: true,
    });
  }
  if (!have.has("acknowledgement")) {
    rows.push({
      name: PACKET_NAMES.acknowledgement,
      kind: "acknowledgement",
      applies_to: "family",
      schema: ACKNOWLEDGEMENT_FIELDS,
      required: true,
      new_student_packet: true,
    });
  }
  if (rows.length === 0) return null;

  const { error: insertError } = await supabase.from("form_templates").insert(rows);
  return insertError?.message ?? null;
}

/**
 * Issue the packet to one client: the per-rider forms once for each ACTIVE
 * rider, the per-client form once. Idempotent — the table's own uniqueness
 * (template, family, rider) drops anything already issued, so pressing it
 * again after adding a rider issues only that rider's.
 *
 * Runs on the admin's session. Returns how many were newly issued.
 */
export async function issuePacketTo(
  supabase: SupabaseClient,
  familyId: string,
): Promise<{ issued: number; error: string | null }> {
  const setupError = await ensurePacket(supabase);
  if (setupError) return { issued: 0, error: setupError };

  const [{ data: templates }, { data: riders }] = await Promise.all([
    supabase.from("form_templates").select("id, applies_to").eq("new_student_packet", true).eq("active", true),
    supabase.from("riders").select("id").eq("family_id", familyId).eq("active", true),
  ]);

  const rows: { template_id: string; family_id: string; rider_id: string | null; status: string }[] = [];
  for (const template of templates ?? []) {
    if (template.applies_to === "family") {
      rows.push({ template_id: template.id as string, family_id: familyId, rider_id: null, status: "pending" });
    } else {
      for (const rider of riders ?? []) {
        rows.push({ template_id: template.id as string, family_id: familyId, rider_id: rider.id as string, status: "pending" });
      }
    }
  }
  if (rows.length === 0) return { issued: 0, error: null };

  const { data, error } = await supabase
    .from("form_submissions")
    .upsert(rows, { onConflict: "template_id,family_id,rider_id", ignoreDuplicates: true })
    .select("id");
  return { issued: data?.length ?? 0, error: error?.message ?? null };
}

/* -------------------------------------------------------------------------- */
/* Who owes what                                                               */
/* -------------------------------------------------------------------------- */

export type OwedItem = {
  submission: FormSubmission;
  kind: FormKind;
  name: string;
  /** The link a client opens to sign an external form. */
  externalUrl: string | null;
  /** A signed intake whose answers disagree with what is on file. */
  conflicts: IntakeConflict[];
};

export type OwedRider = { rider: Rider; items: OwedItem[] };

export type OwedClient = {
  family: Family;
  /** Per-client forms (the handbook agreement). */
  items: OwedItem[];
  riders: OwedRider[];
  outstanding: number;
  /** Signed intakes with something for the admin to accept or keep. */
  toReview: number;
};

/**
 * The admin's list: every client the packet has reached, what each still
 * owes, and which signed intakes need a decision. Clients owing something
 * come first, then those with something to review.
 */
export async function paperworkOwed(): Promise<OwedClient[]> {
  if (!on()) return [];
  const supabase = await createClient();

  const { data: templateRows } = await supabase.from("form_templates").select("*").eq("new_student_packet", true);
  const templates = new Map(((templateRows ?? []) as FormTemplate[]).map((t) => [t.id, t]));
  if (templates.size === 0) return [];

  const [{ data: submissions }, { data: families }, { data: riders }, { data: contacts }] = await Promise.all([
    supabase.from("form_submissions").select("*").in("template_id", [...templates.keys()]),
    supabase.from("families").select("*").order("name"),
    supabase.from("riders").select("*").order("name"),
    supabase.from("emergency_contacts").select("*"),
  ]);

  const riderById = new Map(((riders ?? []) as Rider[]).map((r) => [r.id, r]));
  const familyById = new Map(((families ?? []) as Family[]).map((f) => [f.id, f]));
  const contactsByRider = new Map<string, EmergencyContact[]>();
  for (const c of (contacts ?? []) as EmergencyContact[]) {
    contactsByRider.set(c.rider_id, [...(contactsByRider.get(c.rider_id) ?? []), c]);
  }

  const byFamily = new Map<string, OwedClient>();
  for (const submission of (submissions ?? []) as FormSubmission[]) {
    const template = templates.get(submission.template_id);
    const family = familyById.get(submission.family_id);
    if (!template || !family) continue;

    const client =
      byFamily.get(family.id) ?? { family, items: [], riders: [], outstanding: 0, toReview: 0 };
    byFamily.set(family.id, client);

    const kind = template.kind ?? "native";
    const rider = submission.rider_id ? riderById.get(submission.rider_id) : undefined;
    const conflicts =
      kind === "intake" && submission.status === "complete" && rider
        ? intakeConflicts(submission, rider, family, contactsByRider.get(rider.id) ?? [])
        : [];
    const item: OwedItem = {
      submission,
      kind,
      name: template.name,
      externalUrl: template.external_url ?? null,
      conflicts,
    };

    if (submission.status === "pending") client.outstanding += 1;
    if (conflicts.length > 0) client.toReview += 1;

    if (!rider) {
      client.items.push(item);
      continue;
    }
    let group = client.riders.find((r) => r.rider.id === rider.id);
    if (!group) {
      group = { rider, items: [] };
      client.riders.push(group);
    }
    group.items.push(item);
  }

  return [...byFamily.values()].sort(
    (a, b) =>
      b.outstanding - a.outstanding || b.toReview - a.toReview || a.family.name.localeCompare(b.family.name),
  );
}

/* -------------------------------------------------------------------------- */
/* The waiver flag                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The riders with no signed waiver, among the riders the caller may see
 * (riders_without_waiver() scopes itself: all for the barn, their own for a
 * client). Empty while the flag is off — and empty on an error, so a failed
 * read can never paint a "No waiver" flag on a rider who has signed.
 */
export async function ridersWithoutWaiver(): Promise<Set<string>> {
  if (!on()) return new Set();
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("riders_without_waiver");
  if (error || !Array.isArray(data)) return new Set();
  return new Set(data.map((row) => String(row)));
}

/** Is "a client cannot book an unsigned rider" switched on? Off unless the row says so. */
export async function waiverRequiredToBook(): Promise<boolean> {
  if (!adminOn()) return false;
  const supabase = await createClient();
  const { data } = await supabase.from("barn_settings").select("require_waiver_to_book").maybeSingle();
  return data?.require_waiver_to_book === true;
}

/**
 * The waiver setting as it stands: the ACTIVE packet waiver's link and line,
 * on the admin's session. Before the packet exists (nothing issued, nothing
 * saved) it is config/barn.ts's first default, which is what ensurePacket()
 * will create the template with.
 */
export async function waiverSetting(): Promise<{ url: string; line: string }> {
  const fallback = { url: barn.paperwork.waiver.url, line: barn.paperwork.waiver.line };
  if (!adminOn()) return fallback;
  const supabase = await createClient();
  const { data } = await supabase
    .from("form_templates")
    .select("external_url, description")
    .eq("new_student_packet", true)
    .eq("active", true)
    .eq("kind", "external_signature")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!data) return fallback;
  return {
    url: (data.external_url as string | null) ?? fallback.url,
    line: ((data.description as string | null) ?? "").trim() || fallback.line,
  };
}

/**
 * Save the waiver setting onto the active packet waiver. Before anything has
 * been issued there is no waiver template yet, so it is created here with
 * the saved values — the waiver only; the other two packet forms are still
 * created by the first issue. Runs on the ADMIN's session: the
 * "form_templates: admin update/insert" policies and the https check
 * constraint in 0033 both apply. `url` and `line` must already have passed
 * checkWaiverLink.
 */
export async function saveWaiverSetting(
  supabase: SupabaseClient,
  url: string,
  line: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from("form_templates")
    .update({ external_url: url, description: line })
    .eq("new_student_packet", true)
    .eq("active", true)
    .eq("kind", "external_signature")
    .select("id");
  if (error) return error.message;
  if (data?.length) return null;

  const { error: insertError } = await supabase.from("form_templates").insert({
    name: barn.paperwork.waiver.label,
    kind: "external_signature",
    external_url: url,
    description: line,
    applies_to: "rider",
    schema: [],
    required: true,
    new_student_packet: true,
  });
  return insertError?.message ?? null;
}

/* -------------------------------------------------------------------------- */
/* The handbook                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The handbook's sections. Prep mode is enough for the ADMIN (who writes it
 * before the feature goes on); everyone else needs the full flag. The caller
 * passes the role it already resolved; RLS still decides the rows.
 */
export async function listHandbook(role: string): Promise<HandbookSection[]> {
  if (!(role === "admin" ? adminOn() : on())) return [];
  const supabase = await createClient();
  const { data, error } = await supabase.from("handbook_sections").select("*").order("position", { ascending: true });
  if (error) return [];
  return (data ?? []) as HandbookSection[];
}

/** A short-lived link to a signed copy. Null when the viewer may not read it (RLS). */
export async function signedCopyUrl(path: string | null | undefined): Promise<string | null> {
  if (!adminOn() || !path) return null;
  const supabase = await createClient();
  const { data } = await supabase.storage.from(SIGNED_FORMS_BUCKET).createSignedUrl(path, 300);
  return data?.signedUrl ?? null;
}

/* -------------------------------------------------------------------------- */
/* The two screens                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Each rider's FIRST lesson: the earliest lesson they are booked on, past or
 * future. Paperwork is owed "before the first lesson", so this is the date
 * both screens show. RLS scopes the bookings to what the viewer may read.
 */
async function firstLessonDates(supabase: SupabaseClient, riderIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (riderIds.length === 0) return out;
  const { data: bookings } = await supabase
    .from("lesson_riders")
    .select("rider_id, instance_id, status")
    .in("rider_id", riderIds)
    .neq("status", "cancelled");
  const instanceIds = [...new Set((bookings ?? []).map((b) => b.instance_id as string))];
  if (instanceIds.length === 0) return out;
  const { data: instances } = await supabase.from("lesson_instances").select("id, date").in("id", instanceIds);
  const dateOf = new Map((instances ?? []).map((i) => [i.id as string, i.date as string]));
  for (const b of bookings ?? []) {
    const date = dateOf.get(b.instance_id as string);
    const rider = b.rider_id as string;
    if (date && (!out.has(rider) || date < out.get(rider)!)) out.set(rider, date);
  }
  return out;
}

export type PacketStep = { submission: FormSubmission | null; template: FormTemplate | null };

export type RiderPacket = {
  rider: Rider;
  family: Family | null;
  waiver: PacketStep;
  details: PacketStep;
  handbook: PacketStep;
  firstLesson: string | null;
  conflicts: IntakeConflict[];
};

function buildPackets(
  riders: Rider[],
  families: Family[],
  templates: FormTemplate[],
  submissions: FormSubmission[],
  contacts: EmergencyContact[],
  firstLessons: Map<string, string>,
): RiderPacket[] {
  const familyById = new Map(families.map((f) => [f.id, f]));
  // The ACTIVE packet template of each kind; a retired one never counts.
  const byKind = new Map<FormKind, FormTemplate>();
  for (const t of templates) {
    const kind = t.kind ?? "native";
    if (t.active && !byKind.has(kind)) byKind.set(kind, t);
  }

  const step = (rider: Rider, kind: FormKind): PacketStep => {
    const template = byKind.get(kind) ?? null;
    if (!template) return { submission: null, template: null };
    const submission =
      submissions.find(
        (s) =>
          s.template_id === template.id &&
          s.family_id === rider.family_id &&
          (template.applies_to === "rider" ? s.rider_id === rider.id : s.rider_id === null),
      ) ?? null;
    return { submission, template };
  };

  return riders.map((rider) => {
    const family = familyById.get(rider.family_id) ?? null;
    const details = step(rider, "intake");
    const conflicts =
      details.submission?.status === "complete" && family
        ? intakeConflicts(
            details.submission,
            rider,
            family,
            contacts.filter((c) => c.rider_id === rider.id),
          )
        : [];
    return {
      rider,
      family,
      waiver: step(rider, "external_signature"),
      details,
      handbook: step(rider, "acknowledgement"),
      firstLesson: firstLessons.get(rider.id) ?? null,
      conflicts,
    };
  });
}

async function loadPackets(riderFilter?: string): Promise<RiderPacket[]> {
  if (!adminOn()) return [];
  const supabase = await createClient();
  const { data: templateRows } = await supabase.from("form_templates").select("*").eq("new_student_packet", true);
  const templates = (templateRows ?? []) as FormTemplate[];
  // NO early return when there are no packet templates yet. They are created
  // by the first issue or bulk mark (ensurePacket), and both of those are
  // started from the rider list this returns: an empty list on a fresh
  // database left the owner's screen with nobody to issue to and no bulk
  // mark, so the packet could never be created. With no templates every step
  // is simply "not issued".

  let riderQuery = supabase.from("riders").select("*").eq("active", true).order("name");
  if (riderFilter) riderQuery = riderQuery.eq("id", riderFilter);

  const [{ data: riders }, { data: families }, { data: submissions }, { data: contacts }] = await Promise.all([
    riderQuery,
    supabase.from("families").select("*"),
    templates.length > 0
      ? supabase.from("form_submissions").select("*").in("template_id", templates.map((t) => t.id))
      : Promise.resolve({ data: [] as FormSubmission[] }),
    supabase.from("emergency_contacts").select("*"),
  ]);
  const riderRows = (riders ?? []) as Rider[];
  const firstLessons = await firstLessonDates(supabase, riderRows.map((r) => r.id));

  return buildPackets(
    riderRows,
    (families ?? []) as Family[],
    templates,
    (submissions ?? []) as FormSubmission[],
    (contacts ?? []) as EmergencyContact[],
    firstLessons,
  );
}

/** The steps that were actually ISSUED for this rider. A student who signed
    before the app may hold only a waiver; the other two are not owed. */
export function issuedSteps(packet: RiderPacket): PacketStep[] {
  return [packet.waiver, packet.details, packet.handbook].filter((step) => step.submission);
}

/** Has anything from the packet been issued for this rider (or their client)? */
export function packetIssued(packet: RiderPacket): boolean {
  return Boolean(packet.waiver.submission || packet.details.submission || packet.handbook.submission);
}

/** One rider's packet, for the client's screen. Null when RLS returns no such rider. */
export async function riderPacket(riderId: string): Promise<RiderPacket | null> {
  return (await loadPackets(riderId))[0] ?? null;
}

/** Every active rider's packet the viewer may see: all for the admin, their own for a client. */
export async function allRiderPackets(): Promise<RiderPacket[]> {
  return loadPackets();
}

/**
 * BULK "Mark waiver signed" — for the students who signed the barn's own
 * packet before the app existed. For each chosen rider: make sure the waiver
 * has been issued to them, then record the one date (and optional note) on
 * every one still awaiting. No PDF. On the ADMIN's session throughout, so
 * form_submissions_guard applies and stamps marked_signed_by.
 */
export async function bulkMarkWaiverSigned(
  supabase: SupabaseClient,
  riderIds: string[],
  signedOn: string,
  note: string | null,
): Promise<{ marked: number; error: string | null }> {
  const setupError = await ensurePacket(supabase);
  if (setupError) return { marked: 0, error: setupError };

  const { data: waiver } = await supabase
    .from("form_templates")
    .select("id, applies_to")
    .eq("new_student_packet", true)
    .eq("active", true)
    .eq("kind", "external_signature")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!waiver || waiver.applies_to !== "rider") return { marked: 0, error: "The waiver form is not set up per rider." };

  const { data: riders } = await supabase.from("riders").select("id, family_id").in("id", riderIds);
  if (!riders?.length) return { marked: 0, error: "Pick at least one rider." };

  const { error: issueError } = await supabase.from("form_submissions").upsert(
    riders.map((r) => ({
      template_id: waiver.id as string,
      family_id: r.family_id as string,
      rider_id: r.id as string,
      status: "pending",
    })),
    { onConflict: "template_id,family_id,rider_id", ignoreDuplicates: true },
  );
  if (issueError) return { marked: 0, error: issueError.message };

  const { data, error } = await supabase
    .from("form_submissions")
    .update({ status: "complete", signed_externally_on: signedOn, signed_note: note })
    .eq("template_id", waiver.id as string)
    .eq("status", "pending")
    .in("rider_id", riders.map((r) => r.id as string))
    .select("id");
  return { marked: data?.length ?? 0, error: error?.message ?? null };
}
