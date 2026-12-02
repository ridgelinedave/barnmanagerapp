#!/usr/bin/env node
/**
 * Remove every fixture and [demo] row — and their logins — from a project.
 * Written for PRODUCTION (David, 2026-12-02): before Belle invites her clients,
 * the live database must hold nothing the test suite or the walkthrough made.
 *
 *   DRY RUN (the default — reads only, changes nothing):
 *     node --env-file=.env.local scripts/remove-test-data.mjs
 *
 *   BACKUP (reads only; required before EXECUTE):
 *     node --env-file=.env.local scripts/remove-test-data.mjs --backup
 *   writes backups/test-data-<plan id>.json (gitignored) — every planned row
 *   plus every row an ON DELETE CASCADE would take, found from the catalog —
 *   and a copy of each storage file. It refuses if those counts differ from
 *   the dry run's.
 *
 *   EXECUTE (only after David's yes to the dry run's exact list):
 *     node --env-file=.env.local scripts/remove-test-data.mjs --execute=<plan id>
 *
 * Run on production 2026-12-02, plan e70b90d0f82a (David's yes): 348 rows
 * and 6 logins removed; the backup is in backups/ on David's machine.
 *
 * The plan id is a fingerprint of every row the dry run listed. --execute
 * recomputes the plan and refuses unless the fingerprint matches, so what runs
 * is exactly what was approved: a row that appeared since the dry run stops it.
 *
 * HOW A ROW IS CHOSEN — by rule, never "everything of this type":
 *   - a login: its auth email is @example.com AND it is a seed fixture
 *     (phase0.*) or its name starts "[demo]";
 *   - a family: "Phase 0 Test Family", "Phase 0 Control Family", or "[demo] …"
 *     (its riders and everything hanging off them go by FK cascade);
 *   - a content row: its name/title starts "[demo]", "Phase 0 " or
 *     "Phase 2 Fixture ";
 *   - a lesson: notes start "[demo]"; or it has no template and every rider on
 *     it is in a family being removed; or it came from a template being removed;
 *   - a lesson template: the policy suite's fixture shape (private, 09:00,
 *     45 min, one rider, no instructor, no level), created before any real
 *     person had a login, and no rider ever booked on it;
 *   - a notification to a real person: its title names a fixture or demo row.
 *
 * PROTECTED — asserted present before, untouched by the plan, present after.
 * If any is missing or would be touched, the script stops before deleting.
 *
 * NOTHING HERE PRINTS A VALUE FROM AN ENV FILE, and no real person's email.
 */
import pg from "pg";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { isProduction } from "./lib/db-target.mjs";

const PROTECTED = {
  people: ["Belle Crouse", "Dave Price", "David Price", "Ashton Haskins", "Randi Price"],
  invites: ["Ashley Saunders"],
  families: ["Todd Family", "Neighbors Family"],
  horses: [
    "All That Jazz",
    "Good Luck Babe",
    "Sweetie E",
    "Turbo 900",
    "What A Pretty Posie",
    "Louie",
    "Rose",
    "Mo",
    "Copper",
    "Fiadh",
  ],
  courses: [
    "Not-So-Basic Basics - Foundations Of Riding",
    "Enter At A - Dressage 101",
    "Tack Talk",
    "From The Ground Up",
    "Before The Bell",
  ],
  maintenance: ["Hot Water Heater", "Wash Bay Gravel And Mats"],
};

const FIXTURE_EMAILS = [
  "phase0.admin@example.com",
  "phase0.staff@example.com",
  "phase0.parent@example.com",
  "phase0.parent2@example.com",
];
const FIXTURE_FAMILIES = ["Phase 0 Test Family", "Phase 0 Control Family"];
const TEST_PREFIXES = ["[demo]", "Phase 0 ", "Phase 2 Fixture ", "Fan-out test"];
const likeAny = (col) => `(${TEST_PREFIXES.map((p) => `${col} like '${p.replace(/'/g, "''")}%'`).join(" or ")})`;

const executeArg = process.argv.find((a) => a.startsWith("--execute"));
const approvedPlan = executeArg?.split("=")[1] ?? null;
if (executeArg && !approvedPlan) {
  console.error("✗ --execute needs the plan id the dry run printed: --execute=<plan id>");
  process.exit(1);
}

const { SUPABASE_DB_URL, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_DB_URL || !NEXT_PUBLIC_SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("✗ Missing env. Run with --env-file=.env.local (production) or .env.test.local.");
  process.exit(1);
}

const target = isProduction();
console.log(
  `Target: ${target === true ? "PRODUCTION — the barn's live database" : target === false ? "the test project" : "UNKNOWN project"}`,
);
console.log(approvedPlan ? "Mode:   EXECUTE\n" : "Mode:   DRY RUN — nothing will be changed\n");

const db = new pg.Client({ connectionString: SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
await db.connect();
const rows = async (sql, params = []) => (await db.query(sql, params)).rows;

// ---------------------------------------------------------------------------
// Protected rows: must all exist, by exact name, before anything else happens.
// ---------------------------------------------------------------------------
async function readProtected() {
  const found = {
    people: await rows(`select id, full_name n from public.profiles where full_name = any($1)`, [PROTECTED.people]),
    invites: await rows(`select id, full_name n, family_id from public.invites where full_name = any($1)`, [PROTECTED.invites]),
    families: await rows(`select id, name n from public.families where name = any($1)`, [PROTECTED.families]),
    horses: await rows(`select id, name n from public.horses where name = any($1)`, [PROTECTED.horses]),
    courses: await rows(`select id, title n from public.learning_modules where title = any($1)`, [PROTECTED.courses]),
    maintenance: await rows(`select id, title n from public.maintenance_requests where title = any($1)`, [PROTECTED.maintenance]),
  };
  const missing = [];
  for (const [kind, names] of Object.entries(PROTECTED)) {
    for (const name of names) if (!found[kind].some((r) => r.n === name)) missing.push(`${kind}: ${name}`);
  }
  return { found, missing };
}

const before = await readProtected();
if (before.missing.length) {
  console.error("✗ STOPPED: a protected row is not where it should be, so this run cannot prove it leaves it alone:");
  for (const m of before.missing) console.error(`    ${m}`);
  await db.end();
  process.exit(1);
}

// ---------------------------------------------------------------------------
// The plan.
// ---------------------------------------------------------------------------
const plan = []; // { table, why, items: [{ id, label }] }
const add = (table, why, items) => plan.push({ table, why, items });

// Logins.
const people = await rows(
  `select p.id, p.user_id, p.full_name, p.role, u.email
     from public.profiles p join auth.users u on u.id = p.user_id
    where lower(u.email) like '%@example.com'
      and (lower(u.email) = any($1) or p.full_name like '[demo]%')
    order by p.full_name`,
  [FIXTURE_EMAILS],
);
const personIds = people.map((p) => p.id);
// Logins with no profile at all, on a test address.
const orphanLogins = await rows(
  `select u.id, u.email from auth.users u
    where not exists (select 1 from public.profiles p where p.user_id = u.id)
      and lower(u.email) like '%@example.com'`,
);

// Families.
const families = await rows(
  `select f.id, f.name, (select count(*)::int from public.riders r where r.family_id = f.id) riders
     from public.families f where f.name = any($1) or f.name like '[demo]%' order by f.name`,
  [FIXTURE_FAMILIES],
);
const familyIds = families.map((f) => f.id);
const riders = await rows(
  `select r.id, r.name, f.name fam from public.riders r join public.families f on f.id = r.family_id
    where r.family_id = any($1) order by f.name, r.name`,
  [familyIds],
);
const riderIds = riders.map((r) => r.id);

// Lesson templates in the suite's fixture shape, made before any real login.
const templates = await rows(
  `select t.id, t.weekday, t.start_time, t.created_at from public.lesson_templates t
    where t.type = 'private' and t.start_time = '09:00' and t.duration_min = 45 and t.max_riders = 1
      and t.instructor_id is null and t.level_id is null
      and t.created_at < (select min(p.created_at) from public.profiles p where not (p.id = any($1)))
      and not exists (select 1 from public.lesson_instances li join public.lesson_riders lr on lr.instance_id = li.id
                       where li.template_id = t.id)`,
  [personIds],
);
const templateIds = templates.map((t) => t.id);

const lessons = await rows(
  `select li.id, li.date, li.start_time, li.type, li.notes, li.template_id,
          (select count(*)::int from public.lesson_riders lr where lr.instance_id = li.id) booked
     from public.lesson_instances li
    where coalesce(li.notes, '') like '[demo]%'
       or li.template_id = any($2)
       or (li.template_id is null
           and exists (select 1 from public.lesson_riders lr where lr.instance_id = li.id)
           and not exists (select 1 from public.lesson_riders lr where lr.instance_id = li.id
                            and not (lr.rider_id = any($1))))
    order by li.date, li.start_time`,
  [riderIds, templateIds],
);

const byPrefix = (table, col, extra = "") =>
  rows(`select id, ${col} label ${extra} from public.${table} where ${likeAny(col)} order by ${col}`);

const events = await byPrefix("events", "title");
const formTemplates = await byPrefix("form_templates", "name");
const shows = await byPrefix("shows", "name");
const maintenance = await byPrefix("maintenance_requests", "title");
const supplies = await byPrefix("supply_items", "name");
const water = await byPrefix("water_sources", "name");
const taskTemplates = await byPrefix("task_templates", "title");
const tasks = await byPrefix("tasks", "title");
const announcements = await byPrefix("announcements", "title");
const horses = await byPrefix("horses", "name");

// Notifications to real people about test rows (theirs to test logins cascade).
const notifications = await rows(
  `select n.id, p.full_name who, n.title from public.notifications n join public.profiles p on p.id = n.profile_id
    where not (n.profile_id = any($1)) and ${likeAny("n.title")} order by p.full_name, n.title`,
  [personIds],
);

// Storage objects that belong to rows going away.
const storage = await rows(
  `select o.id, o.bucket_id, o.name from storage.objects o
    where exists (select 1 from unnest($1::uuid[]) f(id) where o.name like 'family_' || f.id || '/%')
       or exists (select 1 from unnest($2::uuid[]) r(id) where o.name like r.id || '/%' or o.name like '%/' || r.id || '/%')
       or o.name in (select s.document_path from public.form_submissions s
                      where s.document_path is not null and (s.family_id = any($1) or s.rider_id = any($2)))`,
  [familyIds, riderIds],
);

// What the cascades take with them — counted per table, so the list is
// complete and the backup can be checked against it row for row.
const cascade = async (sql, params) => (await rows(sql, params))[0].n;
const lessonIds = lessons.map((l) => l.id);
const showIds = shows.map((s) => s.id);
const CASCADES = [
  ["lesson_riders", "lesson bookings", `select count(*)::int n from public.lesson_riders where rider_id = any($1) or instance_id = any($2)`, [riderIds, lessonIds]],
  ["backfill_offers", "makeup offers", `select count(*)::int n from public.backfill_offers where rider_id = any($1) or instance_id = any($2)`, [riderIds, lessonIds]],
  ["form_submissions", "signed forms", `select count(*)::int n from public.form_submissions where family_id = any($1) or rider_id = any($2) or template_id = any($3)`, [familyIds, riderIds, formTemplates.map((t) => t.id)]],
  ["show_entries", "show entries", `select count(*)::int n from public.show_entries where rider_id = any($1) or show_id = any($2)`, [riderIds, showIds]],
  ["show_results", "show results", `select count(*)::int n from public.show_results where rider_id = any($1) or show_id = any($2)`, [riderIds, showIds]],
  ["punches", "time-clock punches (test logins only)", `select count(*)::int n from public.punches where profile_id = any($1)`, [personIds]],
  ["ical_tokens", "calendar subscriptions", `select count(*)::int n from public.ical_tokens where profile_id = any($1)`, [personIds]],
  ["notifications", "notifications to test logins", `select count(*)::int n from public.notifications where profile_id = any($1)`, [personIds]],
  ["learning_progress", "Academy progress (test logins)", `select count(*)::int n from public.learning_progress where profile_id = any($1)`, [personIds]],
  ["learning_enrolments", "Academy enrolments (test logins)", `select count(*)::int n from public.learning_enrolments where profile_id = any($1)`, [personIds]],
  ["emergency_contacts", "emergency contacts", `select count(*)::int n from public.emergency_contacts where rider_id = any($1)`, [riderIds]],
  ["horse_riders", "horse assignments", `select count(*)::int n from public.horse_riders where rider_id = any($1)`, [riderIds]],
  ["lesson_enrolments", "standing enrolments", `select count(*)::int n from public.lesson_enrolments where rider_id = any($1)`, [riderIds]],
  ["invites", "pending invites into these families", `select count(*)::int n from public.invites where family_id = any($1)`, [familyIds]],
];
const cascades = {}; // table -> { label, n }
for (const [table, label, sql, params] of CASCADES) cascades[table] = { label, n: await cascade(sql, params) };

const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));
add("notifications", "to real people, about fixture or demo rows", notifications.map((n) => ({ id: n.id, label: `${n.who} — ${n.title}` })));
add("lesson_instances", "demo lessons, fixture lessons, lessons from the fixture template", lessons.map((l) => ({
  id: l.id,
  label: `${day(l.date)} ${String(l.start_time).slice(0, 5)} ${l.type}${l.notes ? ` — ${l.notes.slice(0, 40)}` : ""}${l.booked ? ` (${l.booked} booked)` : ""}`,
})));
add("lesson_templates", "the policy suite's fixture template, left by an interrupted run", templates.map((t) => ({
  id: t.id,
  label: `private, weekday ${t.weekday} at ${String(t.start_time).slice(0, 5)}, made ${day(t.created_at)}`,
})));
for (const [table, list] of [
  ["events", events],
  ["form_templates", formTemplates],
  ["shows", shows],
  ["maintenance_requests", maintenance],
  ["supply_items", supplies],
  ["water_sources", water],
  ["task_templates", taskTemplates],
  ["tasks", tasks],
  ["announcements", announcements],
  ["horses", horses],
]) add(table, "named as a fixture or [demo]", list.map((r) => ({ id: r.id, label: r.label })));
add("families", "fixture and [demo] families — their riders go with them", families.map((f) => ({ id: f.id, label: `${f.name} (${f.riders} rider${f.riders === 1 ? "" : "s"})` })));
add("riders", "(by cascade, with their family)", riders.map((r) => ({ id: r.id, label: `${r.name} — ${r.fam}` })));
add("profiles", "fixture and [demo] logins (@example.com)", people.map((p) => ({ id: p.id, label: `${p.full_name} — ${p.role}, ${p.email}` })));
add("auth.users", "the same logins, so none can still sign in", [
  ...people.map((p) => ({ id: p.user_id, label: p.email })),
  ...orphanLogins.map((u) => ({ id: u.id, label: `${u.email} (no profile)` })),
]);
add("storage.objects", "files belonging to the families and riders above", storage.map((o) => ({ id: o.id, label: `${o.bucket_id}/${o.name}` })));

// ---------------------------------------------------------------------------
// Prove the plan never reaches a protected row.
// ---------------------------------------------------------------------------
const planned = new Set(plan.flatMap((g) => g.items.map((i) => i.id)));
const violations = [];
for (const [kind, list] of Object.entries(before.found)) {
  for (const r of list) if (planned.has(r.id)) violations.push(`${kind}: ${r.n}`);
}
for (const inv of before.found.invites) {
  if (inv.family_id && familyIds.includes(inv.family_id)) violations.push(`invites: ${inv.n} (its family is being removed)`);
}
if (violations.length) {
  console.error("✗ STOPPED: the plan would touch a protected row:");
  for (const v of violations) console.error(`    ${v}`);
  await db.end();
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Unsure — listed, never deleted.
// ---------------------------------------------------------------------------
const unsure = [];
for (const p of await rows(
  `select pp.id, pp.start_date, pp.end_date, pp.created_at,
          (select count(*)::int from public.timesheet_approvals a where a.period_id = pp.id) approvals
     from public.pay_periods pp order by pp.start_date`,
)) {
  unsure.push(`pay_periods: ${day(p.start_date)} → ${day(p.end_date)}, made ${day(p.created_at)}, ${p.approvals} approvals — no owner recorded; real or a test can't be told apart`);
}
for (const t of await rows(
  `select t.id, t.type, t.weekday, t.start_time, p.full_name who from public.lesson_templates t
     left join public.profiles p on p.id = t.instructor_id where not (t.id = any($1))`,
  [templateIds],
)) {
  unsure.push(`lesson_templates: ${t.type}, weekday ${t.weekday} at ${String(t.start_time).slice(0, 5)}, instructor ${t.who ?? "none"} — kept, looks real`);
}

// ---------------------------------------------------------------------------
// Print.
// ---------------------------------------------------------------------------
const fingerprint = createHash("sha256")
  .update(JSON.stringify(plan.map((g) => [g.table, g.items.map((i) => i.id).sort()])))
  .digest("hex")
  .slice(0, 12);

console.log("WILL DELETE");
for (const g of plan) {
  if (!g.items.length) continue;
  console.log(`\n  ${g.table} — ${g.items.length}  (${g.why})`);
  // Collapse identical labels (notifications repeat) to "label ×n".
  const counts = new Map();
  for (const i of g.items) counts.set(i.label, (counts.get(i.label) ?? 0) + 1);
  for (const [label, n] of counts) console.log(`    - ${label}${n > 1 ? `  ×${n}` : ""}`);
}
console.log("\n  Also removed by FK cascade with the rows above:");
for (const [table, { label, n }] of Object.entries(cascades)) console.log(`    - ${label} (${table}): ${n}`);

console.log("\nPROTECTED — confirmed present, and not in the plan");
for (const [kind, names] of Object.entries(PROTECTED)) console.log(`  ${kind}: ${names.join(", ")}`);

console.log("\nUNSURE — left alone");
for (const u of unsure) console.log(`  - ${u}`);

const total = plan.reduce((n, g) => n + g.items.length, 0);
console.log(`\nPlan id: ${fingerprint}   (${total} rows named above, plus the cascades)`);

const supabase = createClient(NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const backupDir = join(dirname(fileURLToPath(import.meta.url)), "..", "backups");
const backupFile = join(backupDir, `test-data-${fingerprint}.json`);

if (process.argv.includes("--backup")) {
  await writeBackup();
  await db.end();
  process.exit(0);
}

if (!approvedPlan) {
  console.log("\nDRY RUN — nothing was changed.");
  await db.end();
  process.exit(0);
}

if (approvedPlan !== fingerprint) {
  console.error(`\n✗ STOPPED: the approved plan id (${approvedPlan}) is not this plan (${fingerprint}).`);
  console.error("  Something changed since the dry run. Run the dry run again and re-approve.");
  await db.end();
  process.exit(1);
}

if (!existsSync(backupFile)) {
  console.error(`\n✗ STOPPED: no backup for this plan. Run with --backup first (writes backups/test-data-${fingerprint}.json).`);
  await db.end();
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Backup: every row the plan deletes, AND every row any ON DELETE CASCADE
// would take with it, found from the catalog (not from the list above), so
// the backup also proves the dry run's cascade counts were complete. Columns
// an ON DELETE SET NULL will clear are recorded too. Read-only.
// ---------------------------------------------------------------------------
async function writeBackup() {
  const fks = await rows(
    `select ps.nspname parent_schema, p.relname parent_table, pa.attname parent_col,
            cs.nspname child_schema, c.relname child_table, a.attname child_col, con.confdeltype rule
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid join pg_namespace cs on cs.oid = c.relnamespace
       join pg_class p on p.oid = con.confrelid join pg_namespace ps on ps.oid = p.relnamespace
       join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
       join pg_attribute pa on pa.attrelid = con.confrelid and pa.attnum = con.confkey[1]
      where con.contype = 'f' and cs.nspname = 'public' and con.confdeltype in ('c', 'n')`,
  );
  const deleted = new Map(); // "schema.table" -> Map(key -> row)
  const keyOf = (row) => row.id ?? JSON.stringify(row);
  const addRows = (qt, list) => {
    if (!deleted.has(qt)) deleted.set(qt, new Map());
    const m = deleted.get(qt);
    const fresh = [];
    for (const r of list) if (!m.has(keyOf(r))) { m.set(keyOf(r), r); fresh.push(r); }
    return fresh;
  };

  // Seeds: the plan's own rows.
  const queue = [];
  for (const g of plan) {
    const list = g.items.map((i) => i.id);
    if (!list.length) continue;
    let got;
    if (g.table === "auth.users") {
      // The login record without its password hash: these are test logins,
      // and a hash is never something to keep in a file.
      got = await rows(
        `select id, email, created_at, email_confirmed_at, last_sign_in_at, raw_user_meta_data, raw_app_meta_data
           from auth.users where id = any($1)`,
        [list],
      );
    } else if (g.table === "storage.objects") {
      got = await rows(`select * from storage.objects where id = any($1)`, [list]);
    } else {
      got = await rows(`select * from public.${g.table} where id = any($1)`, [list]);
    }
    const qt = g.table.includes(".") ? g.table : `public.${g.table}`;
    queue.push([qt, addRows(qt, got)]);
  }

  // Follow every cascade, to any depth.
  const setNull = [];
  while (queue.length) {
    const [qt, parentRows] = queue.shift();
    if (!parentRows.length) continue;
    const [schema, table] = qt.split(".");
    for (const fk of fks.filter((f) => f.parent_schema === schema && f.parent_table === table)) {
      const values = [...new Set(parentRows.map((r) => r[fk.parent_col]).filter((v) => v != null))];
      if (!values.length) continue;
      const children = await rows(`select * from public.${fk.child_table} where ${fk.child_col} = any($1)`, [values]);
      if (fk.rule === "c") queue.push([`public.${fk.child_table}`, addRows(`public.${fk.child_table}`, children)]);
      else if (children.length) setNull.push({ table: fk.child_table, column: fk.child_col, rows: children });
    }
  }
  // A SET NULL on a row that is itself deleted is not a change worth keeping.
  const nulled = setNull
    .map((s) => ({
      table: s.table,
      column: s.column,
      rows: s.rows.filter((r) => !deleted.get(`public.${s.table}`)?.has(keyOf(r))).map((r) => ({ id: r.id, [s.column]: r[s.column] })),
    }))
    .filter((s) => s.rows.length);

  // Check against the dry run: plan rows + cascade counts, per table.
  const expected = new Map();
  for (const g of plan) {
    const qt = g.table.includes(".") ? g.table : `public.${g.table}`;
    expected.set(qt, new Set(g.items.map((i) => i.id)));
  }
  const expectedCount = new Map([...expected].map(([qt, s]) => [qt, s.size]));
  // The dry run's cascade figures are disjoint from its named rows (the only
  // table in both, notifications, splits by recipient: real people named,
  // test logins cascaded), so the expected total is the sum.
  for (const [table, { n }] of Object.entries(cascades)) {
    const qt = `public.${table}`;
    expectedCount.set(qt, (expectedCount.get(qt) ?? 0) + n);
  }
  const mismatches = [];
  const tables = new Set([...deleted.keys(), ...expectedCount.keys()]);
  const counts = {};
  for (const qt of [...tables].sort()) {
    const got = deleted.get(qt)?.size ?? 0;
    const want = expectedCount.get(qt) ?? 0;
    counts[qt] = got;
    if (got !== want) mismatches.push(`${qt}: backup has ${got}, dry run said ${want}`);
  }

  console.log("\nBACKUP — rows per table");
  for (const [qt, n] of Object.entries(counts)) if (n) console.log(`  ${qt.padEnd(30)} ${n}`);
  for (const s of nulled) console.log(`  (set to null, kept) ${s.table}.${s.column}: ${s.rows.length}`);

  if (mismatches.length) {
    console.error("\n✗ STOPPED: the backup does not match the dry run — no file written:");
    for (const m of mismatches) console.error(`    ${m}`);
    process.exitCode = 1;
    return;
  }

  mkdirSync(backupDir, { recursive: true });
  const files = [];
  for (const o of deleted.get("storage.objects")?.values() ?? []) {
    const { data, error } = await supabase.storage.from(o.bucket_id).download(o.name);
    if (error) {
      console.error(`\n✗ STOPPED: could not download ${o.bucket_id}/${o.name}: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    const local = join(backupDir, `test-data-${fingerprint}-files`, o.bucket_id, ...o.name.split("/"));
    mkdirSync(dirname(local), { recursive: true });
    const bytes = Buffer.from(await data.arrayBuffer());
    writeFileSync(local, bytes);
    files.push({ bucket: o.bucket_id, path: o.name, local, bytes: bytes.length });
  }
  const out = {
    plan_id: fingerprint,
    taken_at: new Date().toISOString(),
    target: target === true ? "production" : target === false ? "test" : "unknown",
    counts,
    set_null: nulled,
    files,
    rows: Object.fromEntries([...deleted].map(([qt, m]) => [qt, [...m.values()]])),
  };
  writeFileSync(backupFile, JSON.stringify(out, null, 2));
  console.log(`\n✓ Backup written: backups/test-data-${fingerprint}.json`);
  for (const f of files) console.log(`✓ File copied:    ${f.local} (${f.bytes} bytes)`);
}

// ---------------------------------------------------------------------------
// Execute: every database row in one transaction, checked, then the logins
// and files (which live behind the Auth and Storage APIs).
// ---------------------------------------------------------------------------
const ids = (table) => plan.find((g) => g.table === table)?.items.map((i) => i.id) ?? [];
const ORDER = [
  "notifications",
  "lesson_instances",
  "lesson_templates",
  "events",
  "form_templates",
  "shows",
  "maintenance_requests",
  "supply_items",
  "water_sources",
  "task_templates",
  "tasks",
  "announcements",
  "horses",
  "families", // riders cascade
  "profiles",
];

try {
  await db.query("begin");
  for (const table of ORDER) {
    const list = ids(table);
    if (!list.length) continue;
    const res = await db.query(`delete from public.${table} where id = any($1)`, [list]);
    if (res.rowCount !== list.length) throw new Error(`${table}: deleted ${res.rowCount}, planned ${list.length}`);
    console.log(`  ✓ ${table.padEnd(22)} ${res.rowCount}`);
  }
  const leftRiders = await rows(`select count(*)::int n from public.riders where id = any($1)`, [riderIds]);
  if (leftRiders[0].n !== 0) throw new Error(`riders: ${leftRiders[0].n} survived their family`);
  console.log(`  ✓ ${"riders (cascade)".padEnd(22)} ${riderIds.length}`);

  const after = await readProtected();
  if (after.missing.length) throw new Error(`protected rows missing after delete: ${after.missing.join("; ")}`);
  await db.query("commit");
  console.log("  ✓ committed — every protected row still present");
} catch (e) {
  await db.query("rollback").catch(() => {});
  console.error(`\n✗ ROLLED BACK — nothing in the database was changed. ${e.message}`);
  await db.end();
  process.exit(1);
}
await db.end();

let loginFailures = 0;
for (const id of ids("auth.users")) {
  const { error } = await supabase.auth.admin.deleteUser(id);
  if (error && !/not found/i.test(error.message)) {
    loginFailures++;
    console.error(`  ✗ login ${id}: ${error.message}`);
  }
}
console.log(`  ✓ ${"auth.users".padEnd(22)} ${ids("auth.users").length - loginFailures}`);

const objects = plan.find((g) => g.table === "storage.objects")?.items ?? [];
const byBucket = new Map();
for (const o of objects) {
  const [bucket, ...rest] = o.label.split("/");
  byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), rest.join("/")]);
}
for (const [bucket, paths] of byBucket) {
  const { error } = await supabase.storage.from(bucket).remove(paths);
  console.log(error ? `  ✗ storage ${bucket}: ${error.message}` : `  ✓ storage ${bucket.padEnd(14)} ${paths.length}`);
}

console.log(loginFailures ? "\n✗ Done, with login failures above." : "\n✓ Done.");
process.exit(loginFailures ? 1 : 0);
