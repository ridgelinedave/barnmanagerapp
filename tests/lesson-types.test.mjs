#!/usr/bin/env node
/**
 * The barn's lesson types (config/barn.ts, lib/lesson-types.ts): every type is
 * worded from the list, and nothing offered would be refused by the database
 * (0036: 15 to 120 minutes in fives, and the types its check names).
 *
 * No database. Run:  npm run test:lessons
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.startsWith("@/") ? next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context) : next(specifier, context),
});
const lt = await import("../lib/lesson-types.ts");

let passed = 0;
const failed = [];
const check = (name, ok, detail = "") => {
  if (ok) passed++;
  else failed.push(name);
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
};

console.log("\nlesson types\n");
check("control: private and group read as before", lt.lessonTypeLabel("private") === "Private" && lt.lessonKindLabel("group") === "Group lesson");
check("pony: 'Pony program · 30 min'", lt.lessonSummary({ type: "pony", duration_min: 30 }) === "Pony program · 30 min");
check("pony on the calendar: 'Pony program lesson', never 'Private lesson'", lt.lessonKindLabel("pony") === "Pony program lesson");
check("a type no longer in config reads 'Lesson', not somebody else's name", lt.lessonTypeLabel("gone") === "Lesson" && lt.lessonKindLabel("gone") === "Lesson");
check("the lengths offered: 30, 45, 60", lt.LESSON_LENGTHS.join() === "30,45,60", lt.LESSON_LENGTHS.join());
check("a length not offered is refused", lt.isLessonLength(45) && !lt.isLessonLength(50) && !lt.isLessonLength(NaN));
check("a private is one rider whatever is sent; pony keeps what is asked", lt.lessonSeats("private", 6) === 1 && lt.lessonSeats("pony", 3) === 3);
check("an unknown type is refused", lt.isLessonType("pony") && !lt.isLessonType("vaulting") && !lt.isLessonType(null));

const dirs = ["supabase/migrations", "supabase/pending"].map((d) => join(root, d)).filter(existsSync);
const sql = dirs.flatMap((d) => readdirSync(d).filter((f) => /^2.*lesson_types\.sql$/.test(f)).map((f) => readFileSync(join(d, f), "utf8"))).join("\n");
const allowed = [...sql.matchAll(/check \(type in \(([^)]*)\)\)/g)].map((m) => m[1].replace(/['\s]/g, "").split(","));
check("both lesson tables' type checks were found", allowed.length === 2, `${allowed.length}`);
check("every type in config is one the database accepts, on both tables", allowed.every((list) => lt.LESSON_TYPE_DEFS.every((t) => list.includes(t.key))));
check("every default length is one the database accepts", lt.LESSON_TYPE_DEFS.every((t) => t.minutes >= 15 && t.minutes <= 120 && t.minutes % 5 === 0));
check("every default seat count is a whole number of at least one", lt.LESSON_TYPE_DEFS.every((t) => Number.isInteger(t.maxRiders) && t.maxRiders >= 1));

console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
