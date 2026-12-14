/**
 * The barn's rider picker for a lesson: who can be put in it, in what order,
 * and — when nobody at the lesson's level can — WHY, from real counts.
 *
 * Pure: no database, no React. The admin's Enroll and Add-a-rider forms and
 * the Fill-this-slot panel all read it, and tests/rider-picker.test.mjs
 * proves it.
 *
 * THE RULES (decided 2026-12-14, after Belle met "No eligible riders" with no
 * reason and no way past it):
 *   HARD    an inactive rider, or one already in the lesson, is never offered.
 *           Capacity is the form's own rule ("Full").
 *   LABEL   a rider whose CLIENT is on a break or inactive is listed, marked
 *           and not choosable — never silently left out.
 *   LEVEL   a soft rule for the barn: riders at the lesson's level come first;
 *           everyone else is in a second group, "Other levels", each with
 *           their level ("No level" when none is set), and choosing one asks
 *           for a confirmation. A lesson with no level has no second group.
 * Clients never see this. Backfill offers to clients go only to riders at the
 * level (eligible_backfill_riders), unchanged.
 */

export type ClientStatus = "active" | "on_break" | "inactive";

export type PickerRider = {
  id: string;
  name: string;
  level_id: string | null;
  active: boolean;
  /** The rider's CLIENT (families.status). Null if unknown: treated as active. */
  client_status: ClientStatus | null;
};

export type PickerOption = {
  id: string;
  name: string;
  /** The rider's level by name, or "No level". */
  levelLabel: string;
  /** Why it cannot be chosen ("client on break"), or null. */
  note: string | null;
  disabled: boolean;
};

export type RiderPicker = {
  /** At the lesson's level — or everyone, when the lesson has no level. */
  matching: PickerOption[];
  /** Other levels and no level. Empty when the lesson has no level. */
  other: PickerOption[];
  /** The lesson's level by name, or null when it has none. */
  lessonLevel: string | null;
  /** Why nobody at the lesson's level can be chosen; null when someone can. */
  reason: string | null;
  /** The reason is "no riders at all": the form links to where riders are added. */
  noRiders: boolean;
};

export const NO_LEVEL = "No level";

const CLIENT_NOTE: Record<Exclude<ClientStatus, "active">, string> = {
  on_break: "client on break",
  inactive: "client inactive",
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function riderPicker({
  riders,
  lessonLevelId,
  levelNames,
  alreadyIn,
}: {
  /** Every rider the barn has, active or not (the counts need the inactive ones). */
  riders: PickerRider[];
  lessonLevelId: string | null;
  levelNames: Map<string, string>;
  /** Riders already in this lesson or series. */
  alreadyIn: Set<string>;
}): RiderPicker {
  const lessonLevel = lessonLevelId ? (levelNames.get(lessonLevelId) ?? "this level") : null;
  const levelLabel = (r: PickerRider) => (r.level_id ? (levelNames.get(r.level_id) ?? "Unknown level") : NO_LEVEL);
  const atLevel = (r: PickerRider) => !lessonLevelId || r.level_id === lessonLevelId;

  const toOption = (r: PickerRider): PickerOption => {
    const status = r.client_status ?? "active";
    const note = status === "active" ? null : CLIENT_NOTE[status];
    return { id: r.id, name: r.name, levelLabel: levelLabel(r), note, disabled: note !== null };
  };
  const byName = (a: PickerOption, b: PickerOption) => a.name.localeCompare(b.name);

  const active = riders.filter((r) => r.active);
  const offered = active.filter((r) => !alreadyIn.has(r.id));
  const matching = offered.filter(atLevel).map(toOption).sort(byName);
  const other = lessonLevelId ? offered.filter((r) => !atLevel(r)).map(toOption).sort(byName) : [];

  return {
    matching,
    other,
    lessonLevel,
    ...why({ riders, active, atLevel, alreadyIn, matching, lessonLevel }),
  };
}

function why({
  riders,
  active,
  atLevel,
  alreadyIn,
  matching,
  lessonLevel,
}: {
  riders: PickerRider[];
  active: PickerRider[];
  atLevel: (r: PickerRider) => boolean;
  alreadyIn: Set<string>;
  matching: PickerOption[];
  lessonLevel: string | null;
}): { reason: string | null; noRiders: boolean } {
  if (matching.some((o) => !o.disabled)) return { reason: null, noRiders: false };
  if (riders.length === 0) return { reason: "No riders yet.", noRiders: true };
  if (active.length === 0) {
    return { reason: `No active riders. ${plural(riders.length, "rider is", "riders are")} inactive.`, noRiders: false };
  }

  const here = active.filter(atLevel);
  if (lessonLevel && here.length === 0) {
    const elsewhere = active.filter((r) => r.level_id !== null).length;
    const unlevelled = active.length - elsewhere;
    const parts = [
      elsewhere > 0 ? `${plural(elsewhere, "rider", "riders")} at other levels` : null,
      unlevelled > 0 ? `${plural(unlevelled, "rider", "riders")} with no level` : null,
    ].filter(Boolean);
    return { reason: `No riders at ${lessonLevel}. ${parts.join(", ")}.`, noRiders: false };
  }

  const waiting = here.filter((r) => !alreadyIn.has(r.id));
  if (waiting.length === 0) {
    return {
      reason: lessonLevel
        ? `Everyone at ${lessonLevel} is already in this lesson.`
        : "Every active rider is already in this lesson.",
      noRiders: false,
    };
  }
  // Those left all belong to a client on a break or inactive; they are listed, marked.
  // "Other" only when some riders at the level are already in the lesson.
  const every = waiting.length < here.length ? "Every other rider" : "Every rider";
  return {
    reason: lessonLevel
      ? `${every} at ${lessonLevel} is with a client on a break or inactive.`
      : `${every} is with a client on a break or inactive.`,
    noRiders: false,
  };
}

/**
 * The server actions' half of the LABEL rule: a rider whose client is on a
 * break or inactive is not booked or enrolled. `families` is the PostgREST
 * embed of the rider's client (`families(status)`), object or one-row array.
 * Null when they may be.
 */
export function clientStatusProblem(name: string, families: unknown): string | null {
  const family = (Array.isArray(families) ? families[0] : families) as { status?: string } | null | undefined;
  if (family?.status === "on_break") return `${name}'s client is on a break.`;
  if (family?.status === "inactive") return `${name}'s client is inactive.`;
  return null;
}

/** The confirmation for a rider from "Other levels". */
export function offLevelQuestion(option: PickerOption, lessonLevel: string): string {
  const theirs = option.levelLabel === NO_LEVEL ? "has no level" : `is ${option.levelLabel}`;
  return `${option.name} ${theirs}; this lesson is ${lessonLevel}. Add anyway?`;
}
