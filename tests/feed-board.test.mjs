#!/usr/bin/env node
/**
 * The feed board's "Changed Tue" (lib/feed-board.ts): on a meal whose plan
 * replaced an earlier one in the last three days, and on nothing else.
 *
 * No database. Run:  npm run test:feed
 */
import { registerHooks } from "node:module";

registerHooks({
  resolve: (specifier, context, next) =>
    specifier.startsWith("@/") ? next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context) : next(specifier, context),
});
const { FEED_CHANGED_DAYS, buildBoard, changedMeals } = await import("../lib/feed-board.ts");

let passed = 0;
const failed = [];
const check = (name, ok, detail = "") => {
  if (ok) passed++;
  else failed.push(name);
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
};

const barnDay = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t));
const plan = (meal, created_at) => ({ meal, created_at, description: "1 scoop", supplements: "", special_instructions: "" });
const SINCE = "2026-12-19"; // today is Tue 22 Dec
const OLD = "2026-11-01T12:00:00+00:00";
const changes = (active, earlier) => JSON.stringify(changedMeals(active, earlier, SINCE, barnDay));

console.log("\nfeed board: changed meals\n");
check("the window is three days", FEED_CHANGED_DAYS === 3);
check("control: a plan that replaced another yesterday is a change", changes([plan("am", "2026-12-21T15:00:00+00:00")], [plan("am", OLD)]) === '{"am":"2026-12-21"}');
check("a horse's first-ever plan is not", changes([plan("am", "2026-12-21T15:00:00+00:00")], []) === "{}");
check("a meal's first plan is not, though another meal was replaced long ago", changes([plan("lunch", "2026-12-21T15:00:00+00:00")], [plan("am", OLD)]) === "{}");
check("three days ago still counts", changes([plan("pm", "2026-12-19T15:00:00+00:00")], [plan("pm", OLD)]) === '{"pm":"2026-12-19"}');
check("four days ago does not", changes([plan("pm", "2026-12-18T15:00:00+00:00")], [plan("pm", OLD)]) === "{}");
check("the day is the barn's, not UTC's: 9 PM on the 18th is out", changes([plan("pm", "2026-12-19T02:00:00+00:00")], [plan("pm", OLD)]) === "{}");
check("only the meal that changed", changes([plan("am", OLD), plan("pm", "2026-12-22T12:00:00+00:00")], [plan("am", "2026-10-01T12:00:00+00:00"), plan("pm", OLD)]) === '{"pm":"2026-12-22"}');

const [row] = buildBoard({
  board: [{ horse: { id: "h", name: "Louie", barn_name: null }, plans: [plan("am", OLD)], changed: { am: "2026-12-22" } }],
  recent: new Map(),
  dueToday: new Map(),
  today: "2026-12-22",
  timezone: "America/New_York",
});
check('the board says "Changed Tue" on that meal only', JSON.stringify(row.changed) === '{"am":"Changed Tue"}', JSON.stringify(row.changed));
check("…and the feed itself is untouched", row.meals.am.join() === "1 scoop" && row.notes.length === 0);

console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
