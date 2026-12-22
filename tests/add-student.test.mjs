#!/usr/bin/env node
/**
 * "Add a student" (lib/add-student.ts): the client and the rider together, or
 * neither. A stand-in for the Supabase client keeps the rows, so a failure can
 * be injected at each step and the rows left behind counted.
 *
 * No database. Run:  npm run test:student
 */
import { addStudent } from "../lib/add-student.ts";

let passed = 0;
const failed = [];
const check = (name, ok, detail = "") => {
  if (ok) passed++;
  else failed.push(name);
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
};

/** `fail`: { "riders.insert": true, "families.delete": "error" | "filtered" } */
function fakeDb(fail = {}) {
  const rows = { families: [{ id: "existing-1", name: "Existing" }], riders: [] };
  let n = 0;
  return {
    rows,
    from: (table) => ({
      insert: (row) => {
        const failing = fail[`${table}.insert`];
        const saved = { id: `${table}-${++n}`, ...row };
        if (!failing) rows[table].push(saved);
        const result = failing ? { data: null, error: { message: "refused" } } : { data: saved, error: null };
        return { select: () => ({ single: async () => result }), then: (ok, no) => Promise.resolve(result).then(ok, no) };
      },
      delete: () => ({
        eq: (_col, id) => ({
          select: async () => {
            const how = fail[`${table}.delete`];
            if (how === "error") return { data: null, error: { message: "refused" } };
            if (how === "filtered") return { data: [], error: null };
            const gone = rows[table].filter((r) => r.id === id);
            rows[table] = rows[table].filter((r) => r.id !== id);
            return { data: gone, error: null };
          },
        }),
      }),
    }),
  };
}
const input = (extra) => ({ client: "self", guardianName: "", familyId: "", name: "Ana Reyes", levelId: null, dob: null, ...extra });

console.log("\nthe three choices\n");
{
  const db = fakeDb();
  const r = await addStudent(db, input({ levelId: "lvl", dob: "1990-05-01" }));
  const [, client] = db.rows.families;
  const [rider] = db.rows.riders;
  check("the rider themselves: a client named after the rider", r.error === null && client?.name === "Ana Reyes");
  check("…and the rider under it, with level and date of birth", rider?.family_id === client?.id && rider.level_id === "lvl" && rider.dob === "1990-05-01" && rider.active === true);
}
{
  const db = fakeDb();
  await addStudent(db, input({ client: "guardian", guardianName: "Maria Reyes" }));
  check("a parent or guardian: the client has THEIR name, the rider their own", db.rows.families[1]?.name === "Maria Reyes" && db.rows.riders[0]?.name === "Ana Reyes");
}
{
  const db = fakeDb();
  await addStudent(db, input({ client: "existing", familyId: "existing-1" }));
  check("an existing client: no new client, the rider under the chosen one", db.rows.families.length === 1 && db.rows.riders[0]?.family_id === "existing-1");
}

console.log("\nneither is kept when one fails\n");
{
  const db = fakeDb({ "families.insert": true });
  const r = await addStudent(db, input());
  check("the client insert fails: no rider either", r.error !== null && db.rows.riders.length === 0 && db.rows.families.length === 1);
}
{
  const db = fakeDb({ "riders.insert": true });
  const r = await addStudent(db, input());
  check("the rider insert fails: the new client is removed", db.rows.families.length === 1 && r.error === "The rider could not be added. Nothing was saved.", JSON.stringify(db.rows.families));
}
{
  const db = fakeDb({ "riders.insert": true });
  await addStudent(db, input({ client: "existing", familyId: "existing-1" }));
  check("the rider insert fails on an EXISTING client: that client is never deleted", db.rows.families.some((f) => f.id === "existing-1"));
}
for (const how of ["error", "filtered"]) {
  const db = fakeDb({ "riders.insert": true, "families.delete": how });
  const r = await addStudent(db, input());
  check(`the undo itself fails (${how}): said, naming the client left behind`, r.error?.includes('"Ana Reyes" was left behind'), r.error);
}

console.log("\nwhat is missing\n");
for (const [what, extra] of [
  ["no rider name", { name: "" }],
  ["guardian with no name", { client: "guardian" }],
  ["existing with none picked", { client: "existing" }],
]) {
  const db = fakeDb();
  const r = await addStudent(db, input(extra));
  check(`${what}: refused before anything is written`, r.error !== null && db.rows.families.length === 1 && db.rows.riders.length === 0);
}

console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
