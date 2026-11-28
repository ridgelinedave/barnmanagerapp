/** Shared domain types for the Phase 0 tables. */

export const ROLES = ["admin", "staff", "parent"] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export type Profile = {
  id: string;
  user_id: string;
  role: Role;
  full_name: string | null;
  phone: string | null;
  manage_shows: boolean;
  manage_schedule: boolean;
  manage_horses: boolean;
  family_id: string | null;
  qbo_customer_id: string | null;
  created_at: string;
};

/**
 * The grantable permission flags (SPEC §4).
 *
 * An admin has all three implicitly — `has_permission()` returns true for
 * admin without reading these columns — so they are the real levers for STAFF,
 * and are shown as already-included on an admin row rather than as unticked
 * boxes that would imply the opposite.
 */
export const PERMISSION_FLAGS = ["manage_schedule", "manage_horses", "manage_shows"] as const;
export type PermissionFlag = (typeof PERMISSION_FLAGS)[number];

export const PERMISSION_FLAG_LABELS: Record<PermissionFlag, string> = {
  manage_schedule: "Schedule",
  manage_horses: "Horses & feed",
  manage_shows: "Shows",
};

export function isPermissionFlag(value: unknown): value is PermissionFlag {
  return typeof value === "string" && (PERMISSION_FLAGS as readonly string[]).includes(value);
}

export type Family = {
  id: string;
  name: string;
  notes: string | null;
  created_at: string;
  /** From the intake form (0033). */
  phone?: string | null;
  email?: string | null;
  address?: string | null;
};

export type Level = {
  id: string;
  name: string;
  sort: number;
  created_at: string;
};

export type Rider = {
  id: string;
  family_id: string;
  name: string;
  dob: string | null;
  level_id: string | null;
  /** Legacy free-text URL. Superseded by photo_path (0027); read only as a fallback. */
  photo_url: string | null;
  /** Object name in the private rider-photos bucket (0027). Set only via set_rider_photo(). */
  photo_path?: string | null;
  /** The rider's own login, when they have one (0026). Admin-set. */
  profile_id?: string | null;
  /**
   * When this student's lessons end (0032): the END of the chosen day in the
   * barn's timezone. Academy access through this rider ends then. Admin-set.
   */
  lessons_end_at?: string | null;
  active: boolean;
  notes: string | null;
  created_at: string;
  /** From the intake form (0033). */
  pronouns?: string | null;
  /** Riding level as the client described it; the barn's own is level_id. */
  stated_level?: string | null;
  guardian_name?: string | null;
  /** May photos of this rider be used. null/absent = never answered — not a yes. */
  media_release?: boolean | null;
  media_release_at?: string | null;
};

export const AUDIENCES = ["all", "staff"] as const;
export type Audience = (typeof AUDIENCES)[number];

export function isAudience(value: unknown): value is Audience {
  return typeof value === "string" && (AUDIENCES as readonly string[]).includes(value);
}

export type Announcement = {
  id: string;
  created_at: string;
  title: string;
  body_md: string;
  pinned: boolean;
  notify: boolean;
  audience: Audience;
  author: string | null;
  posted_at: string;
  notified_at: string | null;
  /** Object name in the private announcement-images bucket (0027). */
  image_path?: string | null;
};

export const RECURRENCES = ["daily", "weekday", "weekly"] as const;
export type Recurrence = (typeof RECURRENCES)[number];

export function isRecurrence(value: unknown): value is Recurrence {
  return typeof value === "string" && (RECURRENCES as readonly string[]).includes(value);
}

export type TaskTemplate = {
  id: string;
  created_at: string;
  title: string;
  description: string;
  recurrence: Recurrence;
  /** ISO weekday, 1 = Monday … 7 = Sunday. Only set when recurrence='weekly'. */
  weekday: number | null;
  default_assignee: string | null;
  active: boolean;
};

export type TaskStatus = "open" | "done";

export type Task = {
  id: string;
  created_at: string;
  template_id: string | null;
  title: string;
  description: string;
  /** Barn-local date, YYYY-MM-DD. */
  date: string;
  assignee: string | null;
  status: TaskStatus;
  completed_at: string | null;
  completed_by: string | null;
};

export const LESSON_TYPES = ["private", "group"] as const;
export type LessonType = (typeof LESSON_TYPES)[number];

export function isLessonType(value: unknown): value is LessonType {
  return typeof value === "string" && (LESSON_TYPES as readonly string[]).includes(value);
}

export type LessonTemplate = {
  id: string;
  created_at: string;
  /** ISO weekday, 1 = Monday … 7 = Sunday. */
  weekday: number;
  /** HH:MM:SS, barn-local wall clock. */
  start_time: string;
  duration_min: 45 | 60;
  type: LessonType;
  instructor_id: string | null;
  max_riders: number;
  level_id: string | null;
  active: boolean;
};

export type LessonInstanceStatus = "scheduled" | "cancelled";

export type LessonInstance = {
  id: string;
  created_at: string;
  template_id: string | null;
  /** Barn-local date, YYYY-MM-DD. */
  date: string;
  start_time: string;
  duration_min: number;
  type: LessonType;
  instructor_id: string | null;
  status: LessonInstanceStatus;
  notes: string;
  /** Backfill eligibility filter. Null means any level may fill a seat. */
  level_id: string | null;
  /** Seat count, copied from the template so a later template edit can't rewrite history. */
  max_riders: number;
};

export type BackfillOfferStatus = "sent" | "accepted" | "declined" | "expired";

export type BackfillOffer = {
  id: string;
  created_at: string;
  instance_id: string;
  rider_id: string;
  offered_by: string | null;
  status: BackfillOfferStatus;
  responded_at: string | null;
};

/** Row shape returned by the eligible_backfill_riders() RPC. */
export type EligibleRider = {
  id: string;
  name: string;
  level_id: string | null;
  family_id: string;
};

export type LessonRiderStatus = "booked" | "cancelled" | "backfilled";

export type LessonRider = {
  id: string;
  created_at: string;
  instance_id: string;
  rider_id: string;
  status: LessonRiderStatus;
  cancelled_at: string | null;
  /** Migration 0025 (pending): the horse for this occurrence only. */
  horse_id?: string | null;
  /** Migration 0025 (pending): the series that made this booking, if any. */
  enrolment_id?: string | null;
};

/** Migration 0025 (pending): a rider enrolled in a weekly slot every N weeks. */
export type LessonEnrolment = {
  id: string;
  created_at: string;
  template_id: string;
  rider_id: string;
  horse_id: string | null;
  interval_weeks: number;
  /** The first lesson, on the slot's weekday. */
  anchor_date: string;
  ends_on: string | null;
};

export type PunchDirection = "in" | "out";
export type PunchSource = "self" | "admin_adjustment";

export type Punch = {
  id: string;
  created_at: string;
  profile_id: string;
  direction: PunchDirection;
  punched_at: string;
  lat: number | null;
  lng: number | null;
  source: PunchSource;
  adjusts_punch_id: string | null;
  note: string;
};

export type PayPeriodStatus = "open" | "approved" | "synced";

export type PayPeriod = {
  id: string;
  created_at: string;
  start_date: string;
  end_date: string;
  status: PayPeriodStatus;
};

export type TimesheetApproval = {
  id: string;
  created_at: string;
  period_id: string;
  profile_id: string;
  total_minutes: number;
  approved_by: string | null;
  approved_at: string | null;
  external_ref: unknown;
};

export const HORSE_SEXES = ["mare", "gelding", "stallion", "filly", "colt"] as const;
export type HorseSex = (typeof HORSE_SEXES)[number];

export function isHorseSex(value: unknown): value is HorseSex {
  return typeof value === "string" && (HORSE_SEXES as readonly string[]).includes(value);
}

export const HORSE_SEX_LABELS: Record<HorseSex, string> = {
  mare: "Mare",
  gelding: "Gelding",
  stallion: "Stallion",
  filly: "Filly",
  colt: "Colt",
};

export type Horse = {
  id: string;
  created_at: string;
  name: string;
  barn_name: string | null;
  /** Null = barn-owned. Non-null gives that family full read on this row. */
  owner_family_id: string | null;
  /** Legacy URL. Superseded by photo_path (0027); read only as a fallback. */
  photo_url: string | null;
  /** Object name in the private horse-photos bucket (0027). */
  photo_path?: string | null;
  breed: string | null;
  dob: string | null;
  active: boolean;
  notes: string | null;
  /** Coat colour as the barn says it — "Bay", "Chestnut", "Grey" (0019). */
  colour: string | null;
  sex: HorseSex | null;
  /**
   * Hands, with inches as the decimal: 16.2 is sixteen hands two inches, so
   * the fractional part only ever runs 0–3. Numeric in the database; PostgREST
   * hands numeric back as a JS number.
   */
  height_hands: number | null;
};

/**
 * What a family sees for a horse their rider rides but they do not own.
 *
 * This is not "a Horse with fewer fields chosen by the UI" — it is the entire
 * return type of horses_basics(), and the database cannot produce breed, dob or
 * notes through it. Keeping it a separate type stops anyone reaching for
 * `horse.notes` on a row that will never carry one.
 */
export type HorseBasics = {
  id: string;
  name: string;
  barn_name: string | null;
  photo_url: string | null;
};

export type HorseRider = {
  id: string;
  created_at: string;
  horse_id: string;
  rider_id: string;
};

export const MEALS = ["am", "lunch", "pm"] as const;
export type Meal = (typeof MEALS)[number];

export function isMeal(value: unknown): value is Meal {
  return typeof value === "string" && (MEALS as readonly string[]).includes(value);
}

export const MEAL_LABELS: Record<Meal, string> = {
  am: "Morning",
  lunch: "Lunch",
  pm: "Evening",
};

export type FeedPlan = {
  id: string;
  created_at: string;
  horse_id: string;
  meal: Meal;
  description: string;
  supplements: string;
  special_instructions: string;
  active: boolean;
};

export const CARE_TYPES = [
  "vaccine",
  "coggins",
  "dental",
  "deworm",
  "farrier",
  "vet",
  "medication",
  "wound",
  "other",
] as const;
export type CareType = (typeof CARE_TYPES)[number];

export function isCareType(value: unknown): value is CareType {
  return typeof value === "string" && (CARE_TYPES as readonly string[]).includes(value);
}

export const CARE_TYPE_LABELS: Record<CareType, string> = {
  vaccine: "Vaccine",
  coggins: "Coggins",
  dental: "Dental",
  deworm: "Worming",
  farrier: "Farrier",
  vet: "Vet",
  medication: "Medication",
  wound: "Wound",
  other: "Other",
};

export type CareEvent = {
  id: string;
  created_at: string;
  horse_id: string;
  type: CareType;
  description: string;
  /** Barn-local date, YYYY-MM-DD. Routinely in the past — care is logged after the fact. */
  performed_at: string;
  due_next: string | null;
  /** Forced to the logging profile by a trigger; never client-supplied. */
  logged_by: string | null;
};

export const DISCIPLINES = [
  "dressage",
  "jumping",
  "flatwork",
  "groundwork",
  "hacking",
  "lunging",
  "conditioning",
  "other",
] as const;
export type Discipline = (typeof DISCIPLINES)[number];

export function isDiscipline(value: unknown): value is Discipline {
  return typeof value === "string" && (DISCIPLINES as readonly string[]).includes(value);
}

export const DISCIPLINE_LABELS: Record<Discipline, string> = {
  dressage: "Dressage",
  jumping: "Jumping",
  flatwork: "Flatwork",
  groundwork: "Groundwork",
  hacking: "Hacking",
  lunging: "Lunging",
  conditioning: "Conditioning",
  other: "Other",
};

export type TrainingLog = {
  id: string;
  created_at: string;
  horse_id: string;
  /** Barn-local date, YYYY-MM-DD. Routinely in the past — work is written up after. */
  performed_at: string;
  discipline: Discipline;
  focus: string | null;
  notes: string;
  duration_min: number | null;
  /** Forced to the logging profile by a trigger; never client-supplied. */
  logged_by: string | null;
};

export const FORM_FIELD_TYPES = [
  "text",
  "textarea",
  "date",
  "checkbox",
  "signature",
  // An explicit Yes or No (0033). Stored as "yes" / "no"; unanswered is "".
  // A tick box cannot tell "no" from "not answered", and for consent that
  // difference is the whole point.
  "yesno",
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export const FORM_FIELD_TYPE_LABELS: Record<FormFieldType, string> = {
  text: "Short text",
  textarea: "Long text",
  date: "Date",
  checkbox: "Tick box",
  signature: "Signature",
  yesno: "Yes or no",
};

export type FormField = {
  key: string;
  label: string;
  type: FormFieldType;
  required?: boolean;
};

export function isFormField(value: unknown): value is FormField {
  if (typeof value !== "object" || value === null) return false;
  const field = value as Record<string, unknown>;
  return (
    typeof field.key === "string" &&
    typeof field.label === "string" &&
    typeof field.type === "string" &&
    (FORM_FIELD_TYPES as readonly string[]).includes(field.type)
  );
}

/** Field definitions come out of jsonb, so anything malformed is dropped rather than rendered. */
export function fieldsOf(schema: unknown): FormField[] {
  return Array.isArray(schema) ? schema.filter(isFormField) : [];
}

export type FormTemplate = {
  id: string;
  created_at: string;
  name: string;
  description: string;
  schema: unknown;
  required: boolean;
  applies_to: "family" | "rider";
  active: boolean;
  /** 0033. Absent until that migration is applied; treat absent as "native". */
  kind?: FormKind;
  /** Where an external-signature form is signed (0033). */
  external_url?: string | null;
  /** Issued by "Issue new student paperwork" (0033). */
  new_student_packet?: boolean;
};

/**
 * What a form IS (0033): filled and signed here, signed with an outside
 * provider and marked by the barn, an intake whose answers fill the rider and
 * client records, or a read-and-agree acknowledgement.
 */
export type FormKind = "native" | "external_signature" | "intake" | "acknowledgement";

export type FormStatus = "pending" | "complete";

export type FormSubmission = {
  id: string;
  created_at: string;
  template_id: string;
  family_id: string;
  rider_id: string | null;
  data: Record<string, unknown>;
  signed_name: string | null;
  signed_at: string | null;
  status: FormStatus;
  /** Path in the private documents bucket. Written server-side on signing. */
  document_path: string | null;
  /** The date on an externally signed copy, recorded by an admin (0033). */
  signed_externally_on?: string | null;
  marked_signed_by?: string | null;
  /** The admin's note beside signed_externally_on (0033). */
  signed_note?: string | null;
  /** Intake field keys where the admin kept the value on file (0033). */
  intake_dismissed?: string[];
};

/** One of a rider's two emergency contacts (0033). */
export type EmergencyContact = {
  id: string;
  rider_id: string;
  position: 1 | 2;
  name: string;
  phone: string;
  relationship: string;
};

/** One section of the barn handbook (0033). `body_md` is the barn's wording. */
export type HandbookSection = {
  id: string;
  slug: string;
  title: string;
  position: number;
  body_md: string;
  updated_at: string | null;
};

export const EVENT_TYPES = ["show", "clinic", "farrier", "vet", "closure", "other"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export function isEventType(value: unknown): value is EventType {
  return typeof value === "string" && (EVENT_TYPES as readonly string[]).includes(value);
}

export const EVENT_TYPE_LABELS: Record<EventType, string> = {
  show: "Show",
  clinic: "Clinic",
  farrier: "Farrier",
  vet: "Vet",
  closure: "Closed",
  other: "Other",
};

export type EventVisibility = "all" | "staff";

/** Named BarnEvent, not Event — `Event` is a DOM global and shadowing it bites. */
export type BarnEvent = {
  id: string;
  created_at: string;
  type: EventType;
  title: string;
  description: string;
  start_at: string;
  end_at: string | null;
  location: string;
  visibility: EventVisibility;
};

export type Notification = {
  id: string;
  profile_id: string;
  type: string;
  title: string;
  body: string | null;
  link_path: string | null;
  read_at: string | null;
  created_at: string;
};

/* -------------------------------------------------------------------------- */
/* Shows (migration 0021)                                                      */
/* -------------------------------------------------------------------------- */

/** Same switch as BarnEvent, deliberately — see the 0021 migration header. */
export type ShowVisibility = EventVisibility;

export type Show = {
  id: string;
  created_at: string;
  name: string;
  location: string;
  start_date: string;
  end_date: string;
  description: string;
  image_path: string | null;
  pinned: boolean;
  visibility: ShowVisibility;
};

export type ShowEntry = {
  id: string;
  created_at: string;
  show_id: string;
  rider_id: string;
  horse_id: string | null;
  classes: string;
  ride_time: string | null;
};

export type ShowResult = {
  id: string;
  created_at: string;
  show_id: string;
  rider_id: string;
  /**
   * Nullable — eliminated, retired and withdrawn are real outcomes. The column
   * is a quoted reserved word in Postgres; PostgREST quotes identifiers itself,
   * so it is plain here.
   */
  placing: number | null;
  score: number | null;
  class: string;
};

/* -------------------------------------------------------------------------- */
/* Barn ops (migration 0022)                                                   */
/* -------------------------------------------------------------------------- */

export const SUPPLY_SCOPES = ["barn", "boarder"] as const;
export type SupplyScope = (typeof SUPPLY_SCOPES)[number];

export const SUPPLY_STATUSES = ["needed", "ordered", "received"] as const;
export type SupplyStatus = (typeof SUPPLY_STATUSES)[number];

export const SUPPLY_STATUS_LABELS: Record<SupplyStatus, string> = {
  needed: "Needed",
  ordered: "Ordered",
  received: "Received",
};

export type SupplyItem = {
  id: string;
  created_at: string;
  name: string;
  category: string;
  scope: SupplyScope;
  quantity: number | null;
  unit: string;
  reorder_threshold: number | null;
  status: SupplyStatus;
  notes: string;
  requested_by: string | null;
  family_id: string | null;
  horse_id: string | null;
};

export type WaterSource = {
  id: string;
  created_at: string;
  name: string;
  location: string;
  last_checked_at: string | null;
  reminder_interval_days: number;
  notes: string;
};

/** One rule row: "under 40F, put a heavy on". Authored and read by one screen. */
export type BlanketRule = {
  min_f: number | null;
  max_f: number | null;
  layer: string;
};

export type BlanketPlan = {
  id: string;
  created_at: string;
  horse_id: string;
  blanket_rules: BlanketRule[];
  fly_mask: boolean;
  fly_sheet: boolean;
  fly_spray: boolean;
  notes: string;
};

export const TURNOUT_PATTERNS = ["am", "pm", "daily", "none"] as const;
export type TurnoutPattern = (typeof TURNOUT_PATTERNS)[number];

export const TURNOUT_PATTERN_LABELS: Record<TurnoutPattern, string> = {
  // DECIDED 2026-10-20: Morning, Evenings, All day. The barn owner dropped
  // AFTERNOON, not all-day — plenty of horses live out round the clock. 'pm'
  // is the evening turnout, never "afternoon". Stored values are unchanged.
  // "Staying in" is not a turnout time but a plan (stall rest), so it stays.
  am: "Morning",
  pm: "Evenings",
  daily: "All day",
  none: "Staying in",
};

export type TurnoutPlan = {
  id: string;
  created_at: string;
  horse_id: string;
  paddock: string;
  turnout_group: string;
  pattern: TurnoutPattern;
  notes: string;
};

export const MAINTENANCE_PRIORITIES = ["low", "normal", "high"] as const;
export type MaintenancePriority = (typeof MAINTENANCE_PRIORITIES)[number];

export const MAINTENANCE_STATUSES = ["open", "in_progress", "done"] as const;
export type MaintenanceStatus = (typeof MAINTENANCE_STATUSES)[number];

export const MAINTENANCE_STATUS_LABELS: Record<MaintenanceStatus, string> = {
  open: "Open",
  in_progress: "In progress",
  done: "Done",
};

export type MaintenanceRequest = {
  id: string;
  created_at: string;
  title: string;
  description: string;
  priority: MaintenancePriority;
  status: MaintenanceStatus;
  assignee_id: string | null;
  raised_by: string | null;
};
