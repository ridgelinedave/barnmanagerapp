import "server-only";

import { barn } from "@/config/barn";
import { strictRead } from "@/lib/read-check";
import { feedBoardByHorse } from "@/lib/horses";
import { careDueBetween, careDueSoon, careRecentByHorse, type DueSoonEntry } from "@/lib/care";
import { listMaintenance, type MaintenanceRow } from "@/lib/barn-ops";
import { addBarnDays, barnToday } from "@/lib/dates";
import { barnClockHHMM, buildBoard, currentMeal, type BoardRow } from "@/lib/feed-board";
import type { CareEvent, Horse, Meal } from "@/lib/types";

/**
 * The barn's day, loaded ONCE and read by two screens: the Barn landing's
 * summary blocks (components/barn/DaySummary) and Home's panels and stat
 * tiles (app/(app)/home). One loader per fact, so the two can never disagree
 * about how many horses are fed this meal or what counts as "this week".
 *
 * Every read runs on the viewer's own session (RLS). The caller decides which
 * a role sees, by the gate on the screen each one summarises.
 */

/**
 * Run one of Home's reads so that it can neither take the screen down NOR
 * pass a failure off as "nothing to do".
 *
 * The read runs inside strictRead (lib/read-check.ts), so it counts as failed
 * if it throws OR if any query inside it failed while the loader quietly
 * returned an empty list. A failed read is logged on the server, reported to
 * `onFail`, and replaced by `fallback` so the page still renders; the caller
 * then draws that tile as a dash with "Couldn't load" and that panel as
 * "Couldn't load this. Pull down to refresh." — never a zero, never a tint.
 */
export async function settle<T>(
  what: string,
  read: () => Promise<T>,
  fallback: T,
  onFail?: (what: string) => void,
): Promise<T> {
  try {
    return await strictRead(read);
  } catch (error) {
    console.error(`[home] ${what} failed to load.`, error);
    onFail?.(what);
    return fallback;
  }
}

/** "This week" on the due list: today plus this many days. */
export const DUE_DAYS = 7;

export type FeedNowData = {
  meal: Meal;
  /** Every active horse's board row. */
  rows: BoardRow[];
  /** The rows with something to feed at `meal`. */
  toFeed: BoardRow[];
  horses: Horse[];
};

/** The feed board now: the current meal on the barn's clock, and who it feeds. */
export async function loadFeedNow(): Promise<FeedNowData> {
  const today = barnToday();
  const [board, recent, due] = await Promise.all([
    feedBoardByHorse(),
    careRecentByHorse(),
    careDueBetween(today, today),
  ]);
  const dueToday = new Map<string, CareEvent[]>();
  for (const { event } of due) dueToday.set(event.horse_id, [...(dueToday.get(event.horse_id) ?? []), event]);
  const rows = buildBoard({ board, recent, dueToday, today, timezone: barn.timezone });
  const meal = currentMeal(barnClockHHMM(new Date(), barn.timezone), barn.feedMealCutoffs);
  return { meal, rows, toFeed: rows.filter((r) => r.meals[meal].length > 0), horses: board.map((b) => b.horse) };
}

export type DueThisWeekData = {
  today: string;
  /** Overdue first (soonest due date first), then the week ahead. */
  items: DueSoonEntry[];
  overdue: number;
};

/** Care due within the week, INCLUDING everything already overdue. */
export async function loadDueThisWeek(): Promise<DueThisWeekData> {
  const today = barnToday();
  const until = addBarnDays(today, DUE_DAYS);
  const items = (await careDueSoon()).filter(({ event }) => event.due_next && event.due_next <= until);
  return { today, items, overdue: items.filter(({ event }) => (event.due_next ?? "") < today).length };
}

/** What is broken: open and in-progress maintenance. */
export async function loadOpenMaintenance(): Promise<MaintenanceRow[]> {
  return (await listMaintenance()).filter((r) => r.status !== "done");
}

/* -------------------------------------------------------------------------- */
/* The band's words                                                            */
/* -------------------------------------------------------------------------- */

/** "Saturday · November 28", on the barn's calendar. Small caps are CSS. */
export function homeDateLine(now: Date): string {
  const part = (o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { timeZone: barn.timezone, ...o }).format(now);
  return `${part({ weekday: "long" })} · ${part({ month: "long" })} ${part({ day: "numeric" })}`;
}

/**
 * "Good morning, Belle" — morning before noon, afternoon before 5 pm, evening
 * after, by the BARN's clock, not the server's and not the phone's. The first
 * name is the first word of the profile's full name; with no name on file the
 * greeting stands alone rather than guessing one.
 */
export function homeGreeting(now: Date, fullName: string | null | undefined): string {
  const hour = Number(barnClockHHMM(now, barn.timezone).slice(0, 2));
  const part = hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening";
  const first = fullName?.trim().split(/\s+/)[0];
  return first ? `Good ${part}, ${first}` : `Good ${part}`;
}
