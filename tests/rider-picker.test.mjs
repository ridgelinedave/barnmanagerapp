#!/usr/bin/env node
/**
 * The barn's rider picker (lib/rider-picker.ts): who is offered for a lesson,
 * in which group, and the reason when nobody at the level can be chosen.
 *
 * Belle met "No eligible riders" with no reason and no way past it
 * (2026-12-14). These prove the three reasons come from real counts, that the
 * level is a soft rule with a second group, and that the hard rules (inactive,
 * already in) and the client-status label hold. Each deny has its positive
 * control first: the rider exists and IS offered when the rule does not apply.
 *
 * No database. Run:  npm run test:picker
 */
import { riderPicker, offLevelQuestion, clientStatusProblem, NO_LEVEL } from "../lib/rider-picker.ts";

let passed = 0;
const failed = [];
const check = (name, ok, detail = "") => {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed.push(name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const INTRO = "lvl-intro";
const SECOND = "lvl-second";
const levelNames = new Map([
  [INTRO, "Intro"],
  [SECOND, "Second"],
]);
const rider = (id, level_id, extra = {}) => ({ id, name: id, level_id, active: true, client_status: "active", ...extra });
const ids = (options) => options.map((o) => o.id);
const pick = (riders, lessonLevelId, alreadyIn = []) =>
  riderPicker({ riders, lessonLevelId, levelNames, alreadyIn: new Set(alreadyIn) });

console.log("\nthe three reasons\n");
{
  const none = pick([], INTRO);
  check("no riders at all: 'No riders yet.', flagged for the Team and access link", none.reason === "No riders yet." && none.noRiders === true, JSON.stringify(none));
  check("…and nothing to choose", none.matching.length === 0 && none.other.length === 0);
  const noneUnlevelled = pick([], null);
  check("no riders, lesson with no level: the same reason", noneUnlevelled.reason === "No riders yet." && noneUnlevelled.noRiders);

  // Control: a rider at the level is offered, and there is no reason.
  const control = pick([rider("ana", INTRO)], INTRO);
  check("control: a rider at Intro is offered for an Intro lesson, no reason given", ids(control.matching).join() === "ana" && control.reason === null);

  const elsewhere = pick([rider("ben", SECOND), rider("cat", SECOND), rider("dan", null)], INTRO);
  check(
    "none at the level: 'No riders at Intro. 2 riders at other levels, 1 rider with no level.'",
    elsewhere.reason === "No riders at Intro. 2 riders at other levels, 1 rider with no level.",
    elsewhere.reason,
  );
  check("…and they are all in Other levels, so the barn can still choose", ids(elsewhere.other).join() === "ben,cat,dan" && elsewhere.matching.length === 0);
  check("…not flagged as 'no riders'", elsewhere.noRiders === false);
  const oneElsewhere = pick([rider("ben", SECOND)], INTRO);
  check("singular: 'No riders at Intro. 1 rider at other levels.'", oneElsewhere.reason === "No riders at Intro. 1 rider at other levels.", oneElsewhere.reason);

  const full = pick([rider("ana", INTRO), rider("eve", INTRO), rider("ben", SECOND)], INTRO, ["ana", "eve"]);
  check("everyone at the level is in: 'Everyone at Intro is already in this lesson.'", full.reason === "Everyone at Intro is already in this lesson.", full.reason);
  check("…the other level is still offered", ids(full.other).join() === "ben");
  const fullOpen = pick([rider("ana", null), rider("ben", SECOND)], null, ["ana", "ben"]);
  check("no-level lesson, everyone in: 'Every active rider is already in this lesson.'", fullOpen.reason === "Every active rider is already in this lesson.", fullOpen.reason);

  const allInactive = pick([rider("ana", INTRO, { active: false }), rider("ben", null, { active: false })], INTRO);
  check("riders exist but none active: says so, not 'No riders yet'", allInactive.reason === "No active riders. 2 riders are inactive." && !allInactive.noRiders, allInactive.reason);
}

console.log("\nthe level is a soft rule for the barn\n");
{
  const p = pick([rider("zoe", INTRO), rider("ana", INTRO), rider("ben", SECOND), rider("dan", null)], INTRO);
  check("matching riders first, sorted by name", ids(p.matching).join() === "ana,zoe");
  check("Other levels: everyone else, the unlevelled included", ids(p.other).join() === "ben,dan");
  check("each Other-levels rider carries their level; no level reads 'No level'", p.other.map((o) => o.levelLabel).join() === `Second,${NO_LEVEL}`);
  check("the lesson's level is named for the group and the question", p.lessonLevel === "Intro");
  check(
    "the question: 'ben is Second; this lesson is Intro. Add anyway?'",
    offLevelQuestion(p.other[0], "Intro") === "ben is Second; this lesson is Intro. Add anyway?",
    offLevelQuestion(p.other[0], "Intro"),
  );
  check(
    "…and for no level: 'dan has no level; this lesson is Intro. Add anyway?'",
    offLevelQuestion(p.other[1], "Intro") === "dan has no level; this lesson is Intro. Add anyway?",
  );
  const open = pick([rider("ana", INTRO), rider("ben", SECOND), rider("dan", null)], null);
  check("a lesson with no level: one list, everyone matching, no Other levels", ids(open.matching).join() === "ana,ben,dan" && open.other.length === 0 && open.lessonLevel === null);
}

console.log("\nhard rules\n");
{
  check("control: an active rider is offered", ids(pick([rider("ana", INTRO)], INTRO).matching).includes("ana"));
  const inactive = pick([rider("ana", INTRO, { active: false }), rider("ben", SECOND, { active: false })], INTRO);
  check("an inactive rider is never offered, in either group", inactive.matching.length === 0 && inactive.other.length === 0);
  check("control: a rider not in the lesson is offered", ids(pick([rider("ana", INTRO)], INTRO, []).matching).includes("ana"));
  const inLesson = pick([rider("ana", INTRO), rider("ben", SECOND)], INTRO, ["ana", "ben"]);
  check("a rider already in the lesson is never offered, in either group", inLesson.matching.length === 0 && inLesson.other.length === 0);
}

console.log("\nthe client's status is said, not hidden\n");
{
  const p = pick(
    [rider("ana", INTRO), rider("bea", INTRO, { client_status: "on_break" }), rider("cal", SECOND, { client_status: "inactive" })],
    INTRO,
  );
  const bea = p.matching.find((o) => o.id === "bea");
  const cal = p.other.find((o) => o.id === "cal");
  check("control: a rider whose client is active is choosable", p.matching.find((o) => o.id === "ana")?.disabled === false);
  check("a client on a break: listed, marked 'client on break', not choosable", bea?.note === "client on break" && bea.disabled === true, JSON.stringify(bea));
  check("an inactive client: listed in Other levels, marked 'client inactive', not choosable", cal?.note === "client inactive" && cal.disabled === true, JSON.stringify(cal));
  check("someone choosable at the level: no reason", p.reason === null);
  const onlyBreak = pick([rider("bea", INTRO, { client_status: "on_break" })], INTRO);
  check(
    "only riders on a break at the level: they are listed AND the reason says why none can be chosen",
    onlyBreak.matching.length === 1 && onlyBreak.reason === "Every rider at Intro is with a client on a break or inactive.",
    onlyBreak.reason,
  );
  const restOnBreak = pick([rider("ana", INTRO), rider("bea", INTRO, { client_status: "on_break" })], INTRO, ["ana"]);
  check(
    "one already in, the rest on a break: 'Every other rider at Intro is with a client on a break or inactive.'",
    restOnBreak.reason === "Every other rider at Intro is with a client on a break or inactive.",
    restOnBreak.reason,
  );
  const unknown = pick([rider("ana", INTRO, { client_status: null })], INTRO);
  check("an unknown client status is not a reason to refuse", unknown.matching[0]?.disabled === false);
}

console.log("\nthe server actions' client check\n");
{
  check("control: an active client passes", clientStatusProblem("Ana", { status: "active" }) === null);
  check("…and an embed as a one-row array", clientStatusProblem("Ana", [{ status: "active" }]) === null);
  check("on a break: refused, saying so", clientStatusProblem("Ana", { status: "on_break" }) === "Ana's client is on a break.");
  check("inactive: refused, saying so", clientStatusProblem("Ana", [{ status: "inactive" }]) === "Ana's client is inactive.");
}

console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
