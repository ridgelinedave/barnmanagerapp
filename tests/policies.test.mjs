#!/usr/bin/env node
/**
 * RLS policy test suite (Phase 0).
 *
 * Two parts, deliberately separated:
 *
 *   PART 1 — ALLOW: for each role fixture, the exact rows that must be visible.
 *   PART 2 — DENY (adversarial): the reads and writes each role must NOT have.
 *
 * Part 2 is the part that matters. A suite that only checks the happy path
 * passes just as happily against a table with RLS switched off — every allow
 * assertion still succeeds, because "can see it" is true when everyone can see
 * everything. Only the deny cases can tell a working policy from an absent one.
 *
 * Everything here runs through the ANON key with a real signed-in session, i.e.
 * exactly what a browser gets. The service role key is never used, on purpose:
 * a test that bypasses RLS proves nothing about RLS.
 *
 * Prerequisites: migrations applied, `npm run db:seed` run (Part 2 of the
 * README). Run against a development project only — the deny tests deliberately
 * attempt destructive writes, which are expected to be refused. If a policy is
 * broken, a delete may actually land; re-run `npm run db:seed` to restore.
 *
 * Run:  npm run test:policies
 */
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

/**
 * A direct connection, used by ONE section — the at-least-one-admin guard.
 *
 * That section tests a TRIGGER, not a policy, and it needs a transaction it
 * can roll back so it never touches a real account. PostgREST gives no
 * transaction control, so it cannot be done through the anon client. Required
 * rather than optional: a missing URL must fail loudly, because a section that
 * quietly skips itself is a guard nobody notices has stopped running.
 */
const DB_URL = process.env.SUPABASE_DB_URL;

if (!SUPABASE_URL || !ANON_KEY) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY.");
  process.exit(1);
}
if (!DB_URL) {
  console.error(
    "Missing SUPABASE_DB_URL — the at-least-one-admin guard needs a transaction it can roll back.",
  );
  process.exit(1);
}
if (SUPABASE_URL.includes("placeholder") || ANON_KEY.includes("placeholder")) {
  console.error(
    "Refusing to run: .env.local still holds placeholder values. Connect Supabase first (README → Part 2).",
  );
  process.exit(1);
}

let fixtures;
try {
  fixtures = JSON.parse(readFileSync(join(root, "supabase", "seed", "seed-output.json"), "utf8"));
} catch {
  console.error(
    "supabase/seed/seed-output.json not found. Run `npm run db:seed` before the policy tests.",
  );
  process.exit(1);
}

// -----------------------------------------------------------------------------
// Tiny assertion harness — no test-runner dependency.
// -----------------------------------------------------------------------------
let passed = 0;
let skipped = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** A section that could not run. Counted, so it is never mistaken for a pass. */
function skip(name, reason) {
  skipped += 1;
  console.log(`\n  ⚠ ${name} — SKIPPED: ${reason}`);
}

/** Sign in as a fixture and return a client carrying that session. */
async function clientFor(key) {
  const client = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  if (key === "anon") return client;

  const { email } = fixtures.users[key];
  const { error } = await client.auth.signInWithPassword({ email, password: fixtures.password });
  if (error) {
    console.error(`\nCould not sign in as ${email}: ${error.message}`);
    console.error("Re-run `npm run db:seed` — the fixture password may have rotated.");
    process.exit(1);
  }
  return client;
}

/** Row ids visible to this client for a table. */
async function visibleIds(client, table) {
  const { data, error } = await client.from(table).select("id");
  if (error) return { error: error.message, ids: [] };
  return { error: null, ids: data.map((row) => row.id) };
}

/**
 * True when a write was refused — either rejected outright (a policy or trigger
 * raised) or silently filtered to zero affected rows (RLS matched nothing).
 * Both are correct refusals; PostgREST reports them differently.
 */
async function writeRefused(promise) {
  const { data, error } = await promise;
  if (error) return true;
  return !data || (Array.isArray(data) && data.length === 0);
}

/** Describes HOW a write was refused, for the failure output. */
async function refusalMode(promise) {
  const { data, error } = await promise;
  if (error) return `rejected: ${error.code ?? ""} ${error.message}`.trim();
  if (!data || data.length === 0) return "filtered to zero rows";
  return `ALLOWED — ${data.length} row(s) affected`;
}

// -----------------------------------------------------------------------------
// Function-exposure inventory, parsed from the migrations.
//
// PostgREST publishes EVERY function in `public` as an RPC endpoint, and
// Postgres grants EXECUTE to PUBLIC by default — and on Supabase, separately to
// anon and authenticated. So a helper written as an internal primitive is a
// public API unless it is explicitly revoked from all three. That mistake
// already shipped once here: backfill_book_rider() was callable by any parent
// and really did seat a rider.
//
// Rather than one hand-written assertion per primitive, this reads the
// migrations, works out what each function was INTENDED to be, and then proves
// it behaviourally over RPC. A function added in a later migration that is
// neither revoked nor allowlisted fails the suite, which forces the decision to
// be made rather than defaulted.
// -----------------------------------------------------------------------------

/**
 * Functions that are exposed on purpose and need no gate: read-only, scoped to
 * the caller, and required by RLS policies (a policy calling a function the
 * user cannot execute would deny everything).
 */
const EXPOSED_BY_DESIGN = new Set([
  "current_role",
  "current_family",
  "current_profile",
  "has_permission",
  "family_sees_instance",
  "family_owns_rider",
  "instance_taken_seats",
  // Phase 2 slice 1. Policy helpers, so they MUST stay callable by
  // authenticated — an RLS policy is evaluated as the querying user, and a
  // user who cannot execute the helper is denied the table entirely. Both
  // answer only about the caller's own family (no family argument exists to
  // pass), and both return false when current_family() is null, which is every
  // staff, admin and signed-out caller.
  "family_owns_horse",
  "family_rides_horse",
  // Phase 2 slice 3. Policy helper for storage.objects — same reasoning: the
  // policy is evaluated as the querying user, so it must stay callable, and it
  // answers only about the caller's own family.
  "family_may_read_document",
]);

/** Reads the balanced parenthesised argument list starting at `open`. */
function readArgList(sql, open) {
  let depth = 0;
  for (let i = open; i < sql.length; i++) {
    if (sql[i] === "(") depth++;
    else if (sql[i] === ")") {
      depth--;
      if (depth === 0) return { text: sql.slice(open + 1, i), end: i };
    }
  }
  return { text: "", end: open };
}

/** "a uuid, b text default 'x'" → ["a", "b"], respecting nested parens. */
function argNames(argText) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of argText) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  if (current.trim()) parts.push(current);
  return parts
    .map((part) => part.trim().split(/\s+/)[0])
    .filter((name) => name && /^[a-z_][a-z0-9_]*$/i.test(name));
}

function parseMigrationFunctions() {
  const dir = join(root, "supabase", "migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && !f.startsWith("_"))
    .sort();
  const sql = files.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");

  const functions = new Map();

  // Declarations.
  const declRe = /create\s+or\s+replace\s+function\s+public\.(?:"([^"]+)"|([a-z_][a-z0-9_]*))\s*\(/gi;
  let match;
  while ((match = declRe.exec(sql)) !== null) {
    const name = match[1] ?? match[2];
    const open = declRe.lastIndex - 1;
    const { text, end } = readArgList(sql, open);
    const after = sql.slice(end + 1, end + 60);
    const returns = /returns\s+(?:table|setof\s+)?(\w+)/i.exec(after)?.[1]?.toLowerCase() ?? "";

    functions.set(name, {
      name,
      args: argNames(text),
      arity: argNames(text).length,
      returnsTrigger: returns === "trigger",
      revokedFrom: functions.get(name)?.revokedFrom ?? new Set(),
      grantedTo: functions.get(name)?.grantedTo ?? new Set(),
      declaredAt: match.index,
    });
  }

  // Drops. `drop function [if exists] public.f(...)` removes f from the
  // inventory UNLESS a later migration declares it again — the files are
  // concatenated in apply order, so "later" is simply a higher offset. Without
  // this, a function a migration deliberately dropped (0028 drops the
  // module-level learning_reorder_lessons) would still be expected to exist,
  // and "admin CAN reach it" would fail against a schema that is right.
  //
  // A drop removes only the SAME SIGNATURE (by argument count): 0029 replaces
  // learning_audience_allows(boolean, text, uuid) with a 4-argument version
  // and then drops the 3-argument one — the new rule must stay in the
  // inventory, and so under this guard.
  const dropRe = /drop\s+function\s+(?:if\s+exists\s+)?public\.(?:"([^"]+)"|([a-z_][a-z0-9_]*))\s*\(/gi;
  while ((match = dropRe.exec(sql)) !== null) {
    const name = match[1] ?? match[2];
    const { text } = readArgList(sql, dropRe.lastIndex - 1);
    const dropArity = text.trim() ? text.split(",").length : 0;
    const entry = functions.get(name);
    if (entry && entry.declaredAt < match.index && entry.arity === dropArity) functions.delete(name);
  }

  // Revokes and grants. Later statements win, which matches apply order.
  const revokeRe =
    /revoke\s+all\s+on\s+function\s+public\.(?:"([^"]+)"|([a-z_][a-z0-9_]*))\s*\([^)]*\)\s*from\s+([^;]+);/gi;
  while ((match = revokeRe.exec(sql)) !== null) {
    const name = match[1] ?? match[2];
    const roles = match[3].split(",").map((r) => r.trim().toLowerCase());
    const entry = functions.get(name);
    if (entry) for (const role of roles) entry.revokedFrom.add(role);
  }

  const grantRe =
    /grant\s+execute\s+on\s+function\s+public\.(?:"([^"]+)"|([a-z_][a-z0-9_]*))\s*\([^)]*\)\s*to\s+([^;]+);/gi;
  while ((match = grantRe.exec(sql)) !== null) {
    const name = match[1] ?? match[2];
    const roles = match[3].split(",").map((r) => r.trim().toLowerCase());
    const entry = functions.get(name);
    if (entry) for (const role of roles) entry.grantedTo.add(role);
  }

  return [...functions.values()];
}

/**
 * Did this RPC call bounce off the function's EXECUTE privilege, rather than
 * running and rejecting the caller on its own terms?
 *
 * The distinction is the whole point: a domain error like "that lesson no
 * longer exists" proves the function EXECUTED, which for an internal primitive
 * is a failure even though an error came back.
 */
function blockedAtTheDoor(error) {
  if (!error) return false;
  const code = error.code ?? "";
  const message = (error.message ?? "").toLowerCase();
  // PGRST202: not in the exposed schema cache. 42883: no such function.
  if (code === "PGRST202" || code === "42883") return true;
  return code === "42501" && message.includes("permission denied for function");
}

/** Asserts a specific row id is invisible to this client. */
async function assertCannotSee(name, client, table, id) {
  const { data, error } = await client.from(table).select("id").eq("id", id);
  check(name, !error && (data?.length ?? 0) === 0, error?.message ?? `saw ${data?.length} row(s)`);
}

// -----------------------------------------------------------------------------
async function main() {
  console.log(`Policy tests against ${SUPABASE_URL}\n`);

  const anon = await clientFor("anon");
  const admin = await clientFor("admin");
  const staff = await clientFor("staff");
  const parent = await clientFor("parent");
  // The control family's own login. Null only when seed-output.json predates
  // this fixture, which the horses section reports as a skip rather than
  // quietly testing one direction and calling it symmetry.
  const parent2 = fixtures.users?.parent2 ? await clientFor("parent2") : null;

  const { familyId, controlFamilyId, riderId, controlRiderId, levelCount, users } = fixtures;

  // ===========================================================================
  console.log("═══ PART 1 — ALLOW: exact row visibility per role ═══\n");
  // ===========================================================================

  console.log("anon (signed out) — default deny everywhere");
  for (const table of ["levels", "families", "riders", "profiles", "notifications"]) {
    const { ids } = await visibleIds(anon, table);
    check(`anon sees 0 rows in ${table}`, ids.length === 0, `saw ${ids.length}`);
  }

  console.log("\nlevels — read-all-authenticated lookup");
  for (const [name, client] of [
    ["admin", admin],
    ["staff", staff],
    ["parent", parent],
  ]) {
    const { ids } = await visibleIds(client, "levels");
    check(`${name} sees all ${levelCount} levels`, ids.length >= levelCount, `saw ${ids.length}`);
  }
  {
    const { data, error } = await admin
      .from("levels")
      .insert({ name: "Policy Test Level", sort: 999 })
      .select()
      .single();
    check("admin can insert a level", !error && Boolean(data), error?.message);
    if (data) await admin.from("levels").delete().eq("id", data.id);
  }

  console.log("\nfamilies — admin/staff read all, parent reads only their own");
  {
    const { ids: adminIds } = await visibleIds(admin, "families");
    check(
      "admin sees both fixture families",
      adminIds.includes(familyId) && adminIds.includes(controlFamilyId),
    );
    const { ids: staffIds } = await visibleIds(staff, "families");
    check(
      "staff sees both fixture families",
      staffIds.includes(familyId) && staffIds.includes(controlFamilyId),
    );
    const { ids: parentIds } = await visibleIds(parent, "families");
    check("parent sees exactly 1 family", parentIds.length === 1, `saw ${parentIds.length}`);
    check("parent sees their own family", parentIds.includes(familyId));
  }

  console.log("\nriders — admin/staff read all, parent reads only their family's");
  {
    const { ids: adminIds } = await visibleIds(admin, "riders");
    check(
      "admin sees both fixture riders",
      adminIds.includes(riderId) && adminIds.includes(controlRiderId),
    );
    const { ids: staffIds } = await visibleIds(staff, "riders");
    check(
      "staff sees both fixture riders",
      staffIds.includes(riderId) && staffIds.includes(controlRiderId),
    );
    const { ids: parentIds } = await visibleIds(parent, "riders");
    check("parent sees exactly 1 rider", parentIds.length === 1, `saw ${parentIds.length}`);
    check("parent sees their own rider", parentIds.includes(riderId));
  }

  console.log("\nprofiles — self + own family; admin/staff see all");
  {
    const { ids: adminIds } = await visibleIds(admin, "profiles");
    check("admin sees all 3 fixture profiles", adminIds.length >= 3, `saw ${adminIds.length}`);
    const { ids: staffIds } = await visibleIds(staff, "profiles");
    check("staff sees all 3 fixture profiles", staffIds.length >= 3, `saw ${staffIds.length}`);
    const { ids: parentIds } = await visibleIds(parent, "profiles");
    check("parent sees exactly 1 profile", parentIds.length === 1, `saw ${parentIds.length}`);
    check("parent sees their own profile", parentIds.includes(users.parent.profileId));
  }

  console.log("\nthe writes each role legitimately has");
  {
    const { error } = await parent
      .from("profiles")
      .update({ full_name: "Renamed By Parent" })
      .eq("id", users.parent.profileId)
      .select();
    check("parent CAN edit their own name", !error, error?.message);
  }
  {
    const { error } = await staff
      .from("profiles")
      .update({ phone: "555-0100" })
      .eq("id", users.staff.profileId)
      .select();
    check("staff CAN edit their own phone", !error, error?.message);
  }
  {
    const { error } = await parent
      .from("notifications")
      .update({ read_at: new Date().toISOString() })
      .eq("type", "phase0_fixture")
      .select();
    check("parent CAN mark their own notification read", !error, error?.message);
  }

  console.log("\nnotifications — each user sees only their own");
  // Scoped to the seeded fixture type on purpose. Counting *all* notifications
  // would make this assertion depend on whether the announcement fan-out
  // section has run yet, so the suite would only pass immediately after a
  // re-seed. Tests that are order-dependent get ignored the first time they go
  // red for the wrong reason.
  for (const [name, client] of [
    ["admin", admin],
    ["staff", staff],
    ["parent", parent],
  ]) {
    const { data, error } = await client
      .from("notifications")
      .select("id, profile_id")
      .eq("type", "phase0_fixture");
    check(`${name} sees exactly 1 fixture notification`, !error && data?.length === 1, error?.message);
    check(
      `${name}'s notification belongs to them`,
      data?.every((row) => row.profile_id === users[name].profileId) ?? false,
    );
  }

  // ===========================================================================
  console.log("\n\n═══ PART 2 — DENY (adversarial): every case here MUST be refused ═══\n");
  // ===========================================================================

  // ---------------------------------------------------------------------------
  // (a) Privilege escalation on `profiles`.
  //
  // The UPDATE policy lets a user edit their own row. Without the
  // profiles_guard_privileged_columns trigger, that same policy would let them
  // set role='admin'. These are the cases that prove the trigger is live.
  // ---------------------------------------------------------------------------
  console.log("(a) privilege escalation — profiles trigger must reject");

  const escalations = [
    ["set role='admin'", { role: "admin" }],
    ["set role='staff'", { role: "staff" }],
    ["grant themselves manage_shows", { manage_shows: true }],
    ["grant themselves manage_schedule", { manage_schedule: true }],
    ["grant themselves manage_horses", { manage_horses: true }],
    ["move themselves into another family", { family_id: controlFamilyId }],
    ["detach themselves from their family", { family_id: null }],
    ["repoint their row at another auth user", { user_id: users.admin.userId }],
    ["claim another family's QBO customer mapping", { qbo_customer_id: "hijacked" }],
  ];

  for (const [label, patch] of escalations) {
    const mode = await refusalMode(
      parent.from("profiles").update(patch).eq("id", users.parent.profileId).select(),
    );
    check(`parent CANNOT ${label}`, !mode.startsWith("ALLOWED"), mode);
  }

  {
    const mode = await refusalMode(
      staff.from("profiles").update({ role: "admin" }).eq("id", users.staff.profileId).select(),
    );
    check("staff CANNOT promote themselves to admin", !mode.startsWith("ALLOWED"), mode);
  }
  {
    const mode = await refusalMode(
      staff
        .from("profiles")
        .update({ manage_horses: true })
        .eq("id", users.staff.profileId)
        .select(),
    );
    check("staff CANNOT grant themselves a manage_* flag", !mode.startsWith("ALLOWED"), mode);
  }

  // Escalation via someone else's row, and via INSERT rather than UPDATE.
  check(
    "parent CANNOT edit the admin's profile",
    await writeRefused(
      parent
        .from("profiles")
        .update({ full_name: "Hijacked" })
        .eq("id", users.admin.profileId)
        .select(),
    ),
  );
  check(
    "parent CANNOT insert a second, admin-role profile for themselves",
    await writeRefused(
      parent
        .from("profiles")
        .insert({ user_id: users.parent.userId, role: "admin", full_name: "Backdoor" })
        .select(),
    ),
  );
  check(
    "parent CANNOT delete their own profile row",
    await writeRefused(parent.from("profiles").delete().eq("id", users.parent.profileId).select()),
  );

  // ---------------------------------------------------------------------------
  // (b) Column-level protection on `notifications`.
  //
  // RLS is row-level: the recipient's row IS theirs, so a row policy alone
  // would let them rewrite its contents. Only read_at is granted.
  // ---------------------------------------------------------------------------
  console.log("\n(b) notifications — only read_at is writable by the recipient");

  for (const [label, patch] of [
    ["title", { title: "Tampered title" }],
    ["body", { body: "Tampered body" }],
    ["type", { type: "tampered" }],
    ["link_path", { link_path: "/tampered" }],
    ["profile_id (reassign to the admin)", { profile_id: users.admin.profileId }],
  ]) {
    const mode = await refusalMode(
      parent.from("notifications").update(patch).eq("type", "phase0_fixture").select(),
    );
    check(`parent CANNOT change a notification's ${label}`, !mode.startsWith("ALLOWED"), mode);
  }

  check(
    "parent CANNOT insert a notification",
    await writeRefused(
      parent
        .from("notifications")
        .insert({ profile_id: users.parent.profileId, type: "forged", title: "Forged" })
        .select(),
    ),
  );
  check(
    "staff CANNOT insert a notification for another user",
    await writeRefused(
      staff
        .from("notifications")
        .insert({ profile_id: users.parent.profileId, type: "forged", title: "Forged" })
        .select(),
    ),
  );
  check(
    "parent CANNOT delete a notification",
    await writeRefused(
      parent.from("notifications").delete().eq("profile_id", users.parent.profileId).select(),
    ),
  );

  // ---------------------------------------------------------------------------
  // (c) Cross-family reads. The control family exists solely so this section
  //     has something that CAN leak — without it, "family-scoped" and "sees
  //     everything" would look identical.
  // ---------------------------------------------------------------------------
  console.log("\n(c) cross-family reads — parent must see zero rows of another family");

  await assertCannotSee(
    "parent CANNOT read the control family row",
    parent,
    "families",
    controlFamilyId,
  );
  await assertCannotSee(
    "parent CANNOT read the control family's rider",
    parent,
    "riders",
    controlRiderId,
  );
  await assertCannotSee(
    "parent CANNOT read the admin's profile",
    parent,
    "profiles",
    users.admin.profileId,
  );
  await assertCannotSee(
    "parent CANNOT read the staff profile",
    parent,
    "profiles",
    users.staff.profileId,
  );
  await assertCannotSee(
    "parent CANNOT read the admin's notification",
    parent,
    "notifications",
    users.admin.notificationId,
  );
  await assertCannotSee(
    "staff CANNOT read the parent's notification",
    staff,
    "notifications",
    users.parent.notificationId,
  );

  // Filtering explicitly by another family must not widen visibility either.
  {
    const { data, error } = await parent
      .from("riders")
      .select("id")
      .eq("family_id", controlFamilyId);
    check(
      "parent CANNOT list riders by filtering on another family_id",
      !error && (data?.length ?? 0) === 0,
      error?.message ?? `saw ${data?.length} row(s)`,
    );
  }

  // Writes into another family are refused too.
  check(
    "parent CANNOT rename another family",
    await writeRefused(
      parent.from("families").update({ name: "Hijacked" }).eq("id", controlFamilyId).select(),
    ),
  );
  check(
    "parent CANNOT move their rider into another family",
    await writeRefused(
      parent.from("riders").update({ family_id: controlFamilyId }).eq("id", riderId).select(),
    ),
  );
  check(
    "parent CANNOT rename their OWN family",
    await writeRefused(
      parent.from("families").update({ name: "Renamed" }).eq("id", familyId).select(),
    ),
  );
  check(
    "parent CANNOT add a rider to their own family",
    await writeRefused(
      parent.from("riders").insert({ family_id: familyId, name: "Extra Rider" }).select(),
    ),
  );
  check(
    "parent CANNOT create a family",
    await writeRefused(parent.from("families").insert({ name: "Sneaky Family" }).select()),
  );
  check(
    "parent CANNOT insert a level",
    await writeRefused(parent.from("levels").insert({ name: "Parent Level", sort: 99 }).select()),
  );

  // ---------------------------------------------------------------------------
  // (d) Staff are read-mostly. They see everything operationally, but Phase 0
  //     gives them no write on any of these tables — the one exception being
  //     their own profile's name/phone, asserted in Part 1.
  // ---------------------------------------------------------------------------
  console.log("\n(d) staff — read all four tables, write none of them");

  for (const table of ["levels", "families", "riders", "profiles"]) {
    const { ids, error } = await visibleIds(staff, table);
    check(`staff CAN read ${table}`, !error && ids.length > 0, error ?? `saw ${ids.length}`);
  }

  const staffWrites = [
    ["INSERT levels", staff.from("levels").insert({ name: "Staff Level", sort: 98 }).select()],
    ["INSERT families", staff.from("families").insert({ name: "Staff Family" }).select()],
    [
      "INSERT riders",
      staff.from("riders").insert({ family_id: familyId, name: "Staff Rider" }).select(),
    ],
    [
      "INSERT profiles",
      staff
        .from("profiles")
        .insert({ user_id: users.staff.userId, role: "admin", full_name: "Second" })
        .select(),
    ],
    [
      "UPDATE families",
      staff.from("families").update({ name: "Staff Renamed" }).eq("id", familyId).select(),
    ],
    ["UPDATE riders", staff.from("riders").update({ name: "Staff Renamed" }).eq("id", riderId).select()],
    [
      "UPDATE another user's profile",
      staff
        .from("profiles")
        .update({ full_name: "Staff Renamed" })
        .eq("id", users.parent.profileId)
        .select(),
    ],
    ["DELETE levels", staff.from("levels").delete().eq("name", "Intro").select()],
    ["DELETE families", staff.from("families").delete().eq("id", familyId).select()],
    ["DELETE riders", staff.from("riders").delete().eq("id", riderId).select()],
    [
      "DELETE profiles",
      staff.from("profiles").delete().eq("id", users.parent.profileId).select(),
    ],
  ];

  for (const [label, query] of staffWrites) {
    const mode = await refusalMode(query);
    check(`staff CANNOT ${label}`, !mode.startsWith("ALLOWED"), mode);
  }

  // ===========================================================================
  // announcements (Phase 1, slice 1)
  //
  // Audience is the whole point: a 'staff' announcement is internal, and a
  // parent must not be able to reach it by any route — not by listing, not by
  // filtering, not by fetching it directly by id.
  // ===========================================================================
  const ann = fixtures.announcements ?? {};
  const haveAnnouncements = Boolean(ann.allId && ann.staffId);

  if (!haveAnnouncements) {
    console.log("\n\n═══ announcements — SKIPPED ═══");
    console.log("  Migration 0005 is not applied yet, so there are no fixtures to test.");
    console.log("  Paste supabase/migrations/20260728000100_announcements.sql, re-seed, re-run.");
    skipped += 1;
  } else {
    console.log("\n\n═══ announcements — ALLOW ═══\n");

    {
      const { ids: adminIds } = await visibleIds(admin, "announcements");
      check(
        "admin sees both the 'all' and 'staff' announcements",
        adminIds.includes(ann.allId) && adminIds.includes(ann.staffId),
      );

      const { ids: staffIds } = await visibleIds(staff, "announcements");
      check(
        "staff sees both the 'all' and 'staff' announcements",
        staffIds.includes(ann.allId) && staffIds.includes(ann.staffId),
      );

      const { ids: parentIds } = await visibleIds(parent, "announcements");
      check("parent sees the 'all' announcement", parentIds.includes(ann.allId));
    }

    {
      const { data, error } = await admin
        .from("announcements")
        .insert({ title: "Policy test announcement", body_md: "temp", audience: "all" })
        .select()
        .single();
      check("admin can post an announcement", !error && Boolean(data), error?.message);

      if (data) {
        const { error: updateError } = await admin
          .from("announcements")
          .update({ pinned: true })
          .eq("id", data.id)
          .select();
        check("admin can edit an announcement", !updateError, updateError?.message);

        const { data: deleted } = await admin
          .from("announcements")
          .delete()
          .eq("id", data.id)
          .select();
        check("admin can delete an announcement", (deleted?.length ?? 0) === 1);
      }
    }

    console.log("\n═══ announcements — DENY (adversarial) ═══\n");

    // (e) The staff-only leak. Three different routes to the same row.
    await assertCannotSee(
      "parent CANNOT see the staff-only announcement in a plain list",
      parent,
      "announcements",
      ann.staffId,
    );
    {
      const { data, error } = await parent
        .from("announcements")
        .select("id")
        .eq("audience", "staff");
      check(
        "parent CANNOT surface it by filtering audience='staff'",
        !error && (data?.length ?? 0) === 0,
        error?.message ?? `saw ${data?.length} row(s)`,
      );
    }
    {
      const { data, error } = await parent
        .from("announcements")
        .select("title, body_md")
        .eq("id", ann.staffId)
        .maybeSingle();
      check(
        "parent CANNOT fetch its body by id",
        !error && data === null,
        error?.message ?? "row returned",
      );
    }

    // Writes: parents and staff are readers only.
    for (const [label, client] of [
      ["parent", parent],
      ["staff", staff],
    ]) {
      const mode = await refusalMode(
        client
          .from("announcements")
          .insert({ title: `Forged by ${label}`, body_md: "x", audience: "all" })
          .select(),
      );
      check(`${label} CANNOT post an announcement`, !mode.startsWith("ALLOWED"), mode);

      const editMode = await refusalMode(
        client
          .from("announcements")
          .update({ title: `Edited by ${label}` })
          .eq("id", ann.allId)
          .select(),
      );
      check(`${label} CANNOT edit an announcement`, !editMode.startsWith("ALLOWED"), editMode);

      const deleteMode = await refusalMode(
        client.from("announcements").delete().eq("id", ann.allId).select(),
      );
      check(`${label} CANNOT delete an announcement`, !deleteMode.startsWith("ALLOWED"), deleteMode);
    }

    // Escalation through the audience column: flipping a staff-only notice to
    // 'all' would publish it to every family.
    {
      const mode = await refusalMode(
        staff
          .from("announcements")
          .update({ audience: "all" })
          .eq("id", ann.staffId)
          .select(),
      );
      check("staff CANNOT republish a staff-only notice to everyone", !mode.startsWith("ALLOWED"), mode);
    }

    check(
      "anon sees 0 announcements",
      (await visibleIds(anon, "announcements")).ids.length === 0,
    );

    // -------------------------------------------------------------------------
    // Notification fan-out. Runs LAST because it deliberately creates
    // notifications, which changes the per-user counts asserted earlier.
    // `npm run db:seed` clears them again.
    // -------------------------------------------------------------------------
    console.log("\n═══ announcements — notification fan-out ═══\n");

    // Measured as DELTAS, not absolute counts. A client using the anon key
    // cannot delete notifications (there is deliberately no DELETE policy), so
    // this section cannot clean up after itself and absolute counts would drift
    // on every re-run.
    const announcementNotifs = async (client) => {
      const { data } = await client.from("notifications").select("id").eq("type", "announcement");
      return data?.length ?? 0;
    };

    {
      // `author` is set explicitly because that is what the app does
      // (createAnnouncement passes the caller's profile id). Leaving it null
      // here would make the "author is not notified" assertion vacuous: the
      // trigger excludes `p.id is distinct from new.author`, and against a null
      // author that excludes nobody.
      const before = {
        admin: await announcementNotifs(admin),
        staff: await announcementNotifs(staff),
        parent: await announcementNotifs(parent),
      };

      const { data: posted, error } = await admin
        .from("announcements")
        .insert({
          title: "Fan-out test — staff only",
          body_md: "Should notify admin and staff, never the parent.",
          audience: "staff",
          notify: true,
          author: users.admin.profileId,
        })
        .select()
        .single();

      check("admin can post a notifying announcement", !error && Boolean(posted), error?.message);

      if (posted) {
        check("the announcement records notified_at", Boolean(posted.notified_at));

        const staffDelta = (await announcementNotifs(staff)) - before.staff;
        check(
          "staff received a notification for the staff-only announcement",
          staffDelta === 1,
          `delta ${staffDelta}`,
        );

        const parentDelta = (await announcementNotifs(parent)) - before.parent;
        check(
          "parent received NO notification for the staff-only announcement",
          parentDelta === 0,
          `delta ${parentDelta}`,
        );

        const adminDelta = (await announcementNotifs(admin)) - before.admin;
        check("the author does NOT notify themselves", adminDelta === 0, `delta ${adminDelta}`);

        // Editing must not re-notify.
        await admin
          .from("announcements")
          .update({ title: "Fan-out test — edited" })
          .eq("id", posted.id);

        const staffAfterEdit = (await announcementNotifs(staff)) - before.staff;
        check(
          "editing the announcement does NOT re-notify",
          staffAfterEdit === 1,
          `delta ${staffAfterEdit}`,
        );

        await admin.from("announcements").delete().eq("id", posted.id);
      }
    }

    // An announcement with no author — e.g. posted straight from the SQL
    // Editor, or by a future scheduled job — has nobody to exclude, so the
    // whole audience is notified. Asserted so the behaviour is a decision on
    // the record rather than an accident of `is distinct from null`.
    {
      const before = {
        admin: await announcementNotifs(admin),
        parent: await announcementNotifs(parent),
      };

      const { data: posted, error } = await admin
        .from("announcements")
        .insert({
          title: "Fan-out test — no author",
          body_md: "Authorless announcements notify the entire audience.",
          audience: "staff",
          notify: true,
        })
        .select()
        .single();

      check("admin can post an authorless announcement", !error && Boolean(posted), error?.message);

      if (posted) {
        const adminDelta = (await announcementNotifs(admin)) - before.admin;
        check(
          "an authorless announcement notifies the whole audience, admin included",
          adminDelta === 1,
          `delta ${adminDelta}`,
        );

        const parentDelta = (await announcementNotifs(parent)) - before.parent;
        check(
          "audience still holds — the parent is not notified of a staff-only post",
          parentDelta === 0,
          `delta ${parentDelta}`,
        );

        await admin.from("announcements").delete().eq("id", posted.id);
      }
    }
  }

  // ===========================================================================
  // tasks + task_templates (Phase 1, slice 2)
  //
  // The rule under test: a staff member sees ONLY work assigned to them, and
  // the only thing they may do to it is complete it. Everything else — who owns
  // it, what it says, when it is due, whether it exists — is the admin's.
  //
  // Fixtures are created here rather than in the seed, because the interesting
  // cases need two staff-owned tasks and there is only one staff fixture user;
  // the second task is assigned to the ADMIN's profile and stands in for
  // "somebody else's task".
  // ===========================================================================
  {
    const probe = await admin.from("tasks").select("id").limit(1);

    if (probe.error && /schema cache|does not exist/i.test(probe.error.message)) {
      console.log("\n\n═══ tasks — SKIPPED ═══");
      console.log("  Migration 0006 is not applied yet.");
      console.log("  Paste supabase/migrations/20260728000200_tasks.sql, then re-run.");
      skipped += 1;
    } else {
      console.log("\n\n═══ tasks — ALLOW ═══\n");

      const today = new Date().toISOString().slice(0, 10);
      const created = [];

      // Paused on purpose: the generator ignores inactive templates, so this one
      // exists solely to give the staff task something to be detached FROM.
      // Without a template attached, "staff cannot detach it from its template"
      // is a no-op update that the trigger has no reason to block — the
      // assertion would pass while testing nothing.
      const pausedTemplate = await admin
        .from("task_templates")
        .insert({ title: "Policy test template (paused)", recurrence: "daily", active: false })
        .select()
        .single();

      // A task belonging to the staff fixture, and one belonging to the admin.
      const mine = await admin
        .from("tasks")
        .insert({
          title: "Policy test — staff's own task",
          date: today,
          assignee: users.staff.profileId,
          template_id: pausedTemplate.data?.id ?? null,
        })
        .select()
        .single();
      check("admin can create a task", !mine.error && Boolean(mine.data), mine.error?.message);
      check(
        "the staff fixture task IS attached to a template (keeps the detach case real)",
        Boolean(mine.data?.template_id),
        "template_id is null — the detach assertion below would be vacuous",
      );
      if (mine.data) created.push(mine.data.id);

      const theirs = await admin
        .from("tasks")
        .insert({
          title: "Policy test — someone else's task",
          date: today,
          assignee: users.admin.profileId,
        })
        .select()
        .single();
      check("admin can create a task for another person", !theirs.error, theirs.error?.message);
      if (theirs.data) created.push(theirs.data.id);

      const template = await admin
        .from("task_templates")
        .insert({ title: "Policy test template", recurrence: "daily" })
        .select()
        .single();
      check("admin can create a template", !template.error, template.error?.message);

      if (mine.data && theirs.data) {
        const { ids: adminIds } = await visibleIds(admin, "tasks");
        check(
          "admin sees both tasks",
          adminIds.includes(mine.data.id) && adminIds.includes(theirs.data.id),
        );

        const { ids: staffIds } = await visibleIds(staff, "tasks");
        check("staff sees their own task", staffIds.includes(mine.data.id));

        // Staff completing their own task — the one write they have.
        const { error: doneError } = await staff
          .from("tasks")
          .update({
            status: "done",
            completed_at: new Date().toISOString(),
            completed_by: users.staff.profileId,
          })
          .eq("id", mine.data.id)
          .select();
        check("staff CAN mark their own task done", !doneError, doneError?.message);

        const { error: undoError } = await staff
          .from("tasks")
          .update({ status: "open", completed_at: null, completed_by: null })
          .eq("id", mine.data.id)
          .select();
        check("staff CAN un-complete their own task", !undoError, undoError?.message);
      }

      console.log("\n═══ tasks — DENY (adversarial) ═══\n");

      if (mine.data && theirs.data) {
        // Somebody else's task must be invisible and untouchable.
        await assertCannotSee(
          "staff CANNOT see another person's task",
          staff,
          "tasks",
          theirs.data.id,
        );
        {
          const mode = await refusalMode(
            staff
              .from("tasks")
              .update({ status: "done", completed_at: new Date().toISOString(), completed_by: users.staff.profileId })
              .eq("id", theirs.data.id)
              .select(),
          );
          check("staff CANNOT mark someone else's task done", !mode.startsWith("ALLOWED"), mode);
        }

        // Row is theirs, but the columns are not. Each of these would let a
        // staff member rewrite the work rather than just do it.
        for (const [label, patch] of [
          ["retitle their own task", { title: "Rewritten by staff" }],
          ["rewrite the description", { description: "Rewritten by staff" }],
          ["move it to another date", { date: "2030-01-01" }],
          ["hand it to someone else", { assignee: users.admin.profileId }],
          ["make it unassigned", { assignee: null }],
          ["detach it from its template", { template_id: null }],
        ]) {
          const mode = await refusalMode(
            staff.from("tasks").update(patch).eq("id", mine.data.id).select(),
          );
          check(`staff CANNOT ${label}`, !mode.startsWith("ALLOWED"), mode);
        }

        // Completions must be attributable to the person who made them.
        {
          const mode = await refusalMode(
            staff
              .from("tasks")
              .update({
                status: "done",
                completed_at: new Date().toISOString(),
                completed_by: users.admin.profileId,
              })
              .eq("id", mine.data.id)
              .select(),
          );
          check("staff CANNOT credit the completion to someone else", !mode.startsWith("ALLOWED"), mode);
        }

        {
          const mode = await refusalMode(
            staff.from("tasks").delete().eq("id", mine.data.id).select(),
          );
          check("staff CANNOT delete their own task", !mode.startsWith("ALLOWED"), mode);
        }
      }

      {
        const mode = await refusalMode(
          staff
            .from("tasks")
            .insert({ title: "Forged by staff", date: today, assignee: users.staff.profileId })
            .select(),
        );
        check("staff CANNOT create a task", !mode.startsWith("ALLOWED"), mode);
      }

      // Templates are admin-only in every direction, including reads: staff see
      // the generated work, never the machinery that produced it.
      check(
        "staff CANNOT read task templates",
        (await visibleIds(staff, "task_templates")).ids.length === 0,
      );
      {
        const mode = await refusalMode(
          staff
            .from("task_templates")
            .insert({ title: "Forged template", recurrence: "daily" })
            .select(),
        );
        check("staff CANNOT create a template", !mode.startsWith("ALLOWED"), mode);
      }
      if (template.data) {
        const mode = await refusalMode(
          staff.from("task_templates").update({ active: false }).eq("id", template.data.id).select(),
        );
        check("staff CANNOT edit a template", !mode.startsWith("ALLOWED"), mode);

        const delMode = await refusalMode(
          staff.from("task_templates").delete().eq("id", template.data.id).select(),
        );
        check("staff CANNOT delete a template", !delMode.startsWith("ALLOWED"), delMode);
      }

      // Only an admin may materialise a day's work.
      {
        const { error } = await staff.rpc("generate_tasks_for_date", { target_date: today });
        check("staff CANNOT call generate_tasks_for_date", Boolean(error), "no error raised");
      }
      {
        const { error } = await parent.rpc("generate_tasks_for_date", { target_date: today });
        check("parent CANNOT call generate_tasks_for_date", Boolean(error), "no error raised");
      }

      // Parents and anon have no business here at all.
      check("parent sees 0 tasks", (await visibleIds(parent, "tasks")).ids.length === 0);
      check(
        "parent sees 0 task templates",
        (await visibleIds(parent, "task_templates")).ids.length === 0,
      );
      check("anon sees 0 tasks", (await visibleIds(anon, "tasks")).ids.length === 0);
      check(
        "anon sees 0 task templates",
        (await visibleIds(anon, "task_templates")).ids.length === 0,
      );

      // Idempotency of the generator, which is the whole reason for the unique
      // index on (template_id, date).
      {
        const first = await admin.rpc("generate_tasks_for_date", { target_date: today });
        const second = await admin.rpc("generate_tasks_for_date", { target_date: today });
        check("admin CAN call generate_tasks_for_date", !first.error, first.error?.message);
        check(
          "running the generator twice creates no duplicates",
          second.data === 0,
          `second run created ${second.data}`,
        );
      }

      // Clean up: remove the fixtures this section made, including any tasks the
      // generator produced from the test templates.
      for (const tpl of [template.data, pausedTemplate.data]) {
        if (!tpl) continue;
        await admin.from("tasks").delete().eq("template_id", tpl.id);
        await admin.from("task_templates").delete().eq("id", tpl.id);
      }
      for (const id of created) await admin.from("tasks").delete().eq("id", id);
    }
  }

  // ===========================================================================
  // lessons (Phase 1, slice 3a)
  //
  // Every DENY below is preceded by a POSITIVE CONTROL proving the thing being
  // attacked actually exists and is reachable by somebody. Two assertions in
  // this suite have already passed while testing nothing — a null author, and a
  // null template_id — because the attack was a no-op against absent data. A
  // deny test that cannot distinguish "blocked" from "not there" is worthless.
  // ===========================================================================
  {
    const probe = await admin.from("lesson_instances").select("id").limit(1);

    if (probe.error && /schema cache|does not exist/i.test(probe.error.message)) {
      console.log("\n\n═══ lessons — SKIPPED ═══");
      console.log("  Migration 0007 is not applied yet.");
      console.log("  Paste supabase/migrations/20260728000300_lessons.sql, then re-run.");
      skipped += 1;
    } else {
      console.log("\n\n═══ lessons — ALLOW ═══\n");

      const today = new Date().toISOString().slice(0, 10);
      const isoDow = ((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;

      const madeInstances = [];
      const madeTemplates = [];

      // --- fixtures ---------------------------------------------------------
      const template = await admin
        .from("lesson_templates")
        .insert({
          weekday: isoDow,
          start_time: "09:00:00",
          duration_min: 45,
          type: "private",
          max_riders: 1,
          active: true,
        })
        .select()
        .single();
      check("admin can create a lesson template", !template.error, template.error?.message);
      if (template.data) madeTemplates.push(template.data.id);

      // Instance A holds THIS family's rider. Instance B holds the control
      // family's rider and is what the parent must never reach.
      const insertInstance = (startTime) =>
        admin
          .from("lesson_instances")
          .insert({
            template_id: null,
            date: today,
            start_time: startTime,
            duration_min: 45,
            type: "private",
          })
          .select()
          .single();

      const instanceA = await insertInstance("10:00:00");
      const instanceB = await insertInstance("11:00:00");
      check("admin can create a lesson instance", !instanceA.error, instanceA.error?.message);
      if (instanceA.data) madeInstances.push(instanceA.data.id);
      if (instanceB.data) madeInstances.push(instanceB.data.id);

      const bookingMine = await admin
        .from("lesson_riders")
        .insert({ instance_id: instanceA.data?.id, rider_id: riderId })
        .select()
        .single();
      check("admin can book a rider into a lesson", !bookingMine.error, bookingMine.error?.message);

      const bookingTheirs = await admin
        .from("lesson_riders")
        .insert({ instance_id: instanceB.data?.id, rider_id: controlRiderId })
        .select()
        .single();
      check(
        "admin can book another family's rider",
        !bookingTheirs.error,
        bookingTheirs.error?.message,
      );

      // Double-booking is a unique-constraint violation, not a policy question.
      {
        const { error } = await admin
          .from("lesson_riders")
          .insert({ instance_id: instanceA.data?.id, rider_id: riderId })
          .select();
        check("the same rider cannot be booked into a lesson twice", Boolean(error), "no error");
      }

      // --- reads ------------------------------------------------------------
      check(
        "staff can read lesson templates",
        (await visibleIds(staff, "lesson_templates")).ids.length > 0,
      );
      if (instanceA.data && instanceB.data) {
        const { ids: staffIds } = await visibleIds(staff, "lesson_instances");
        check(
          "staff can read all lesson instances",
          staffIds.includes(instanceA.data.id) && staffIds.includes(instanceB.data.id),
        );

        const { ids: parentIds } = await visibleIds(parent, "lesson_instances");
        check(
          "parent CAN see the instance their own rider is in",
          parentIds.includes(instanceA.data.id),
        );
      }

      // --- the one write a parent has ---------------------------------------
      if (bookingMine.data) {
        const beforeCancel = await parent
          .from("lesson_riders")
          .select("status")
          .eq("id", bookingMine.data.id)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the parent can see their own booking, currently 'booked'",
          beforeCancel.data?.status === "booked",
          `saw ${beforeCancel.data?.status ?? "nothing"}`,
        );

        const { error } = await parent
          .from("lesson_riders")
          .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
          .eq("id", bookingMine.data.id)
          .select();
        check("parent CAN cancel their own rider's booking", !error, error?.message);

        const afterCancel = await admin
          .from("lesson_riders")
          .select("status, cancelled_at")
          .eq("id", bookingMine.data.id)
          .maybeSingle();
        check("the cancellation is recorded with a timestamp", Boolean(afterCancel.data?.cancelled_at));
      }

      console.log("\n═══ lessons — DENY (adversarial, each with a positive control) ═══\n");

      // (1) Another family's instance must be invisible.
      if (instanceB.data) {
        const adminSeesB = await admin
          .from("lesson_instances")
          .select("id")
          .eq("id", instanceB.data.id)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — instance B exists and is visible to the admin",
          Boolean(adminSeesB.data),
        );
        await assertCannotSee(
          "parent CANNOT see an instance none of their riders are in",
          parent,
          "lesson_instances",
          instanceB.data.id,
        );
      }

      // (2) Another family's booking must be invisible and uncancellable.
      if (bookingTheirs.data) {
        const adminSeesBooking = await admin
          .from("lesson_riders")
          .select("status")
          .eq("id", bookingTheirs.data.id)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the other family's booking exists and is 'booked'",
          adminSeesBooking.data?.status === "booked",
          `saw ${adminSeesBooking.data?.status ?? "nothing"}`,
        );
        await assertCannotSee(
          "parent CANNOT see another family's booking",
          parent,
          "lesson_riders",
          bookingTheirs.data.id,
        );
        {
          const mode = await refusalMode(
            parent
              .from("lesson_riders")
              .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
              .eq("id", bookingTheirs.data.id)
              .select(),
          );
          check("parent CANNOT cancel another family's booking", !mode.startsWith("ALLOWED"), mode);
        }
        // And it is genuinely untouched afterwards.
        const stillBooked = await admin
          .from("lesson_riders")
          .select("status")
          .eq("id", bookingTheirs.data.id)
          .maybeSingle();
        check(
          "the other family's booking is still 'booked' after the attempt",
          stillBooked.data?.status === "booked",
          `saw ${stillBooked.data?.status}`,
        );
      }

      // (3) A released slot must not be re-taken by flipping status back.
      if (bookingMine.data) {
        const nowCancelled = await parent
          .from("lesson_riders")
          .select("status")
          .eq("id", bookingMine.data.id)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the parent's own booking is reachable and now 'cancelled'",
          nowCancelled.data?.status === "cancelled",
          `saw ${nowCancelled.data?.status ?? "nothing"}`,
        );

        for (const [label, status] of [
          ["re-book a cancelled slot", "booked"],
          ["promote themselves to a backfill", "backfilled"],
        ]) {
          const mode = await refusalMode(
            parent.from("lesson_riders").update({ status }).eq("id", bookingMine.data.id).select(),
          );
          check(`parent CANNOT ${label}`, !mode.startsWith("ALLOWED"), mode);
        }
      }

      // (4) A booking must not be moved to another rider or another lesson.
      if (bookingMine.data && instanceB.data) {
        const targetsExist = await admin
          .from("lesson_instances")
          .select("id")
          .eq("id", instanceB.data.id)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the reassignment targets (other instance, other rider) really exist",
          Boolean(targetsExist.data) && Boolean(controlRiderId),
        );

        for (const [label, patch] of [
          ["move their booking to another lesson", { instance_id: instanceB.data.id }],
          ["reassign their booking to another family's rider", { rider_id: controlRiderId }],
        ]) {
          const mode = await refusalMode(
            parent.from("lesson_riders").update(patch).eq("id", bookingMine.data.id).select(),
          );
          check(`parent CANNOT ${label}`, !mode.startsWith("ALLOWED"), mode);
        }
      }

      // (5) Parents write nothing else; staff write nothing at all.
      {
        const mode = await refusalMode(
          parent
            .from("lesson_riders")
            .insert({ instance_id: instanceA.data?.id, rider_id: riderId })
            .select(),
        );
        check("parent CANNOT book a rider into a lesson", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const mode = await refusalMode(
          parent.from("lesson_riders").delete().eq("id", bookingMine.data?.id).select(),
        );
        check("parent CANNOT delete a booking", !mode.startsWith("ALLOWED"), mode);
      }
      check(
        "parent CANNOT read lesson templates",
        (await visibleIds(parent, "lesson_templates")).ids.length === 0,
      );

      const staffWrites = [
        [
          "INSERT a lesson template",
          staff
            .from("lesson_templates")
            .insert({ weekday: 1, start_time: "08:00:00", duration_min: 45, type: "private" })
            .select(),
        ],
        [
          "UPDATE a lesson template",
          staff.from("lesson_templates").update({ active: false }).eq("id", template.data?.id).select(),
        ],
        [
          "DELETE a lesson template",
          staff.from("lesson_templates").delete().eq("id", template.data?.id).select(),
        ],
        [
          "INSERT a lesson instance",
          staff
            .from("lesson_instances")
            .insert({ date: today, start_time: "12:00:00", duration_min: 45, type: "private" })
            .select(),
        ],
        [
          "cancel a lesson instance",
          staff
            .from("lesson_instances")
            .update({ status: "cancelled" })
            .eq("id", instanceA.data?.id)
            .select(),
        ],
        [
          "DELETE a lesson instance",
          staff.from("lesson_instances").delete().eq("id", instanceA.data?.id).select(),
        ],
        [
          "book a rider",
          staff
            .from("lesson_riders")
            .insert({ instance_id: instanceB.data?.id, rider_id: riderId })
            .select(),
        ],
        [
          "cancel someone's booking",
          staff
            .from("lesson_riders")
            .update({ status: "cancelled" })
            .eq("id", bookingTheirs.data?.id)
            .select(),
        ],
      ];
      for (const [label, query] of staffWrites) {
        const mode = await refusalMode(query);
        check(`staff CANNOT ${label}`, !mode.startsWith("ALLOWED"), mode);
      }

      // (6) The generator is admin-only and idempotent.
      {
        const { error } = await staff.rpc("generate_lesson_instances", {
          from_date: today,
          through_date: today,
        });
        check("staff CANNOT call generate_lesson_instances", Boolean(error), "no error raised");
      }
      {
        const { error } = await parent.rpc("generate_lesson_instances", {
          from_date: today,
          through_date: today,
        });
        check("parent CANNOT call generate_lesson_instances", Boolean(error), "no error raised");
      }
      {
        const first = await admin.rpc("generate_lesson_instances", {
          from_date: today,
          through_date: today,
        });
        check(
          "admin CAN generate instances, and the active template produced one",
          !first.error && (first.data ?? 0) >= 1,
          first.error?.message ?? `created ${first.data}`,
        );
        const second = await admin.rpc("generate_lesson_instances", {
          from_date: today,
          through_date: today,
        });
        check(
          "running the generator twice creates no duplicates",
          second.data === 0,
          `second run created ${second.data}`,
        );
      }

      // (7) Signed out sees nothing anywhere.
      for (const table of ["lesson_templates", "lesson_instances", "lesson_riders"]) {
        check(`anon sees 0 rows in ${table}`, (await visibleIds(anon, table)).ids.length === 0);
      }

      // --- clean up ---------------------------------------------------------
      for (const id of madeTemplates) {
        await admin.from("lesson_instances").delete().eq("template_id", id);
        await admin.from("lesson_templates").delete().eq("id", id);
      }
      for (const id of madeInstances) await admin.from("lesson_instances").delete().eq("id", id);
    }
  }

  // ===========================================================================
  // backfill engine (Phase 1, slice 3b)
  //
  // The seat race is the reason this lives in the database. The concurrency
  // case below fires two accepts for one seat SIMULTANEOUSLY (Promise.all, not
  // sequentially) — run them one after the other and the test passes against a
  // completely unlocked implementation, which is the trap this whole slice was
  // split out to avoid.
  // ===========================================================================
  {
    const probe = await admin.from("backfill_offers").select("id").limit(1);

    if (probe.error && /schema cache|does not exist/i.test(probe.error.message)) {
      console.log("\n\n═══ backfill — SKIPPED ═══");
      console.log("  Migration 0008 is not applied yet.");
      console.log("  Paste supabase/migrations/20260728000400_backfill.sql, then re-run.");
      skipped += 1;
    } else {
      console.log("\n\n═══ backfill — ALLOW ═══\n");

      const today = new Date().toISOString().slice(0, 10);
      const madeInstances = [];

      // Level the two fixture riders onto the same rung so both are eligible.
      const { data: levels } = await admin.from("levels").select("id, name").order("sort");
      const levelId = levels?.[1]?.id ?? levels?.[0]?.id ?? null;
      await admin.from("riders").update({ level_id: levelId }).eq("id", riderId);
      await admin.from("riders").update({ level_id: levelId }).eq("id", controlRiderId);

      const newInstance = async (startTime, seats = 1) => {
        const { data } = await admin
          .from("lesson_instances")
          .insert({
            template_id: null,
            date: today,
            start_time: startTime,
            duration_min: 45,
            type: "private",
            level_id: levelId,
            max_riders: seats,
          })
          .select()
          .single();
        if (data) madeInstances.push(data.id);
        return data;
      };

      // --- eligibility ------------------------------------------------------
      const elig = await newInstance("14:00:00");
      {
        const { data, error } = await admin.rpc("eligible_backfill_riders", {
          instance: elig.id,
        });
        const ids = (data ?? []).map((r) => r.id);
        check(
          "eligibility includes both same-level riders on an empty lesson",
          !error && ids.includes(riderId) && ids.includes(controlRiderId),
          error?.message ?? `saw ${ids.length}`,
        );
      }
      {
        // Booking one of them must remove them from the eligible list.
        await admin
          .from("lesson_riders")
          .insert({ instance_id: elig.id, rider_id: riderId, status: "booked" });
        const { data } = await admin.rpc("eligible_backfill_riders", { instance: elig.id });
        const ids = (data ?? []).map((r) => r.id);
        check(
          "a rider already in the lesson is NOT eligible",
          !ids.includes(riderId) && ids.includes(controlRiderId),
        );
      }
      {
        // A different level must exclude a rider.
        const otherLevel = levels?.find((l) => l.id !== levelId)?.id ?? null;
        if (otherLevel) {
          await admin.from("riders").update({ level_id: otherLevel }).eq("id", controlRiderId);
          const { data } = await admin.rpc("eligible_backfill_riders", { instance: elig.id });
          check(
            "a rider at a different level is NOT eligible",
            !(data ?? []).map((r) => r.id).includes(controlRiderId),
          );
          await admin.from("riders").update({ level_id: levelId }).eq("id", controlRiderId);
        }
      }

      // --- a parent accepts their own offer ---------------------------------
      const solo = await newInstance("15:00:00");
      {
        const sent = await admin.rpc("send_backfill_offers", {
          instance: solo.id,
          rider_ids: [riderId],
        });
        check("admin can send a backfill offer", !sent.error && sent.data === 1, sent.error?.message);

        const { data: offer } = await admin
          .from("backfill_offers")
          .select("*")
          .eq("instance_id", solo.id)
          .eq("rider_id", riderId)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the offer exists and is 'sent'",
          offer?.status === "sent",
          `saw ${offer?.status ?? "nothing"}`,
        );

        const parentSees = await parent
          .from("backfill_offers")
          .select("id")
          .eq("id", offer?.id)
          .maybeSingle();
        check("parent CAN see their own offer", Boolean(parentSees.data));

        const parentSeesLesson = await parent
          .from("lesson_instances")
          .select("id")
          .eq("id", solo.id)
          .maybeSingle();
        check(
          "parent CAN see the offered lesson (offer grants visibility)",
          Boolean(parentSeesLesson.data),
        );

        const res = await parent.rpc("respond_to_backfill_offer", {
          offer: offer?.id,
          accept: true,
        });
        check("parent CAN accept their own offer", res.data === "accepted", res.error?.message ?? String(res.data));

        const { data: booking } = await admin
          .from("lesson_riders")
          .select("status")
          .eq("instance_id", solo.id)
          .eq("rider_id", riderId)
          .maybeSingle();
        check(
          "accepting books the rider as 'backfilled'",
          booking?.status === "backfilled",
          `saw ${booking?.status ?? "nothing"}`,
        );

        const { data: after } = await admin
          .from("backfill_offers")
          .select("status, responded_at")
          .eq("id", offer?.id)
          .maybeSingle();
        check("the offer is marked 'accepted' with a timestamp",
          after?.status === "accepted" && Boolean(after?.responded_at));
      }

      // --- decline ----------------------------------------------------------
      const declineInstance = await newInstance("16:00:00");
      {
        await admin.rpc("send_backfill_offers", {
          instance: declineInstance.id,
          rider_ids: [riderId],
        });
        const { data: offer } = await admin
          .from("backfill_offers")
          .select("id")
          .eq("instance_id", declineInstance.id)
          .maybeSingle();

        const res = await parent.rpc("respond_to_backfill_offer", {
          offer: offer?.id,
          accept: false,
        });
        check("parent CAN decline an offer", res.data === "declined", res.error?.message);

        const { data: seats } = await admin
          .from("lesson_riders")
          .select("id")
          .eq("instance_id", declineInstance.id);
        check("declining books nobody", (seats?.length ?? 0) === 0);
      }

      console.log("\n═══ backfill — RACE: two accepts, one seat ═══\n");

      // The heart of the slice. One seat, two outstanding offers, both accepted
      // at the same instant.
      {
        const contested = await newInstance("17:00:00", 1);

        const sent = await admin.rpc("send_backfill_offers", {
          instance: contested.id,
          rider_ids: [riderId, controlRiderId],
        });
        check("two offers went out for one seat", sent.data === 2, `sent ${sent.data}`);

        const { data: offers } = await admin
          .from("backfill_offers")
          .select("id, rider_id, status")
          .eq("instance_id", contested.id);
        check(
          "POSITIVE CONTROL — the seat is open and both offers are 'sent'",
          (offers ?? []).length === 2 &&
            (offers ?? []).every((o) => o.status === "sent") &&
            (await admin.rpc("instance_taken_seats", { instance: contested.id })).data === 0,
        );

        const offerMine = offers.find((o) => o.rider_id === riderId);
        const offerTheirs = offers.find((o) => o.rider_id === controlRiderId);

        // Fired together, not one after the other — sequential calls would pass
        // even with no locking at all.
        const [resA, resB] = await Promise.all([
          parent.rpc("respond_to_backfill_offer", { offer: offerMine.id, accept: true }),
          admin.rpc("respond_to_backfill_offer", { offer: offerTheirs.id, accept: true }),
        ]);

        const outcomes = [resA.data, resB.data].sort();
        check(
          "exactly one accept succeeds; the other is told the seat is gone",
          outcomes.length === 2 &&
            outcomes.includes("accepted") &&
            (outcomes.includes("full") || outcomes.includes("expired")),
          `outcomes: ${JSON.stringify([resA.data, resB.data])} errors: ${resA.error?.message ?? ""} ${resB.error?.message ?? ""}`,
        );

        const { data: seated } = await admin
          .from("lesson_riders")
          .select("rider_id, status")
          .eq("instance_id", contested.id)
          .in("status", ["booked", "backfilled"]);
        check(
          "max_riders is never exceeded — exactly one rider is seated",
          (seated?.length ?? 0) === 1,
          `seated ${seated?.length}`,
        );

        const { data: finalOffers } = await admin
          .from("backfill_offers")
          .select("status")
          .eq("instance_id", contested.id);
        const statuses = (finalOffers ?? []).map((o) => o.status).sort();
        check(
          "the losing offer is closed out, not left dangling as 'sent'",
          statuses.length === 2 && statuses.includes("accepted") && !statuses.includes("sent"),
          `statuses: ${JSON.stringify(statuses)}`,
        );
      }

      console.log("\n═══ backfill — DENY (adversarial, each with a positive control) ═══\n");

      // (1) Another family's offer.
      const foreign = await newInstance("18:00:00");
      {
        await admin.rpc("send_backfill_offers", {
          instance: foreign.id,
          rider_ids: [controlRiderId],
        });
        const { data: offer } = await admin
          .from("backfill_offers")
          .select("id, status")
          .eq("instance_id", foreign.id)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the other family's offer exists and is 'sent'",
          offer?.status === "sent",
          `saw ${offer?.status ?? "nothing"}`,
        );

        await assertCannotSee(
          "parent CANNOT see another family's offer",
          parent,
          "backfill_offers",
          offer.id,
        );

        for (const [label, accept] of [
          ["accept another family's offer", true],
          ["decline another family's offer", false],
        ]) {
          const { error } = await parent.rpc("respond_to_backfill_offer", {
            offer: offer.id,
            accept,
          });
          check(`parent CANNOT ${label}`, Boolean(error), "no error raised");
        }

        const { data: untouched } = await admin
          .from("backfill_offers")
          .select("status")
          .eq("id", offer.id)
          .maybeSingle();
        check(
          "that offer is still 'sent' after the attempts",
          untouched?.status === "sent",
          `saw ${untouched?.status}`,
        );
      }

      // (2) Direct table writes on offers.
      {
        const { data: myOffer } = await admin
          .from("backfill_offers")
          .select("id")
          .eq("rider_id", riderId)
          .limit(1)
          .maybeSingle();
        check("POSITIVE CONTROL — a real offer row for this family exists", Boolean(myOffer));

        const mode = await refusalMode(
          parent.from("backfill_offers").update({ status: "accepted" }).eq("id", myOffer.id).select(),
        );
        check("parent CANNOT directly UPDATE an offer to 'accepted'", !mode.startsWith("ALLOWED"), mode);

        const forge = await refusalMode(
          parent
            .from("backfill_offers")
            .insert({ instance_id: elig.id, rider_id: riderId, status: "sent" })
            .select(),
        );
        check("parent CANNOT forge an offer", !forge.startsWith("ALLOWED"), forge);

        const del = await refusalMode(
          parent.from("backfill_offers").delete().eq("id", myOffer.id).select(),
        );
        check("parent CANNOT delete an offer", !del.startsWith("ALLOWED"), del);
      }

      // (3) The guard bypass must not be reachable from outside the engine.
      {
        const openSeat = await newInstance("19:00:00");
        check("POSITIVE CONTROL — a lesson with a free seat exists", Boolean(openSeat));

        const direct = await refusalMode(
          parent
            .from("lesson_riders")
            .insert({ instance_id: openSeat.id, rider_id: riderId, status: "backfilled" })
            .select(),
        );
        check(
          "parent CANNOT insert a 'backfilled' booking directly",
          !direct.startsWith("ALLOWED"),
          direct,
        );

        // And via the update path on a row they DO own.
        await admin
          .from("lesson_riders")
          .insert({ instance_id: openSeat.id, rider_id: riderId, status: "booked" });
        const { data: own } = await admin
          .from("lesson_riders")
          .select("id, status")
          .eq("instance_id", openSeat.id)
          .eq("rider_id", riderId)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the parent owns a real booking on that lesson",
          own?.status === "booked",
        );
        const promote = await refusalMode(
          parent.from("lesson_riders").update({ status: "backfilled" }).eq("id", own.id).select(),
        );
        check(
          "parent CANNOT promote their own booking to 'backfilled'",
          !promote.startsWith("ALLOWED"),
          promote,
        );
      }

      // (4) Capacity cannot be exceeded, and a closed offer cannot be revived.
      {
        const full = await newInstance("20:00:00", 1);
        await admin
          .from("lesson_riders")
          .insert({ instance_id: full.id, rider_id: controlRiderId, status: "booked" });
        check(
          "POSITIVE CONTROL — the lesson is now at capacity",
          (await admin.rpc("instance_taken_seats", { instance: full.id })).data === 1,
        );

        const { error } = await admin.rpc("admin_assign_backfill", {
          instance: full.id,
          rider: riderId,
        });
        check("even an admin CANNOT overfill a lesson", Boolean(error), "no error raised");
      }
      {
        const { data: declined } = await admin
          .from("backfill_offers")
          .select("id, status")
          .eq("status", "declined")
          .limit(1)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — a declined offer exists to attempt against",
          declined?.status === "declined",
        );
        const res = await parent.rpc("respond_to_backfill_offer", {
          offer: declined.id,
          accept: true,
        });
        check(
          "a declined offer CANNOT be accepted later",
          res.data === "declined",
          `returned ${JSON.stringify(res.data)}`,
        );
      }

      // (5) Staff and anon.
      {
        const mode = await refusalMode(
          staff
            .from("backfill_offers")
            .insert({ instance_id: elig.id, rider_id: riderId, status: "sent" })
            .select(),
        );
        check("staff CANNOT create an offer", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const { error } = await staff.rpc("send_backfill_offers", {
          instance: elig.id,
          rider_ids: [controlRiderId],
        });
        check("staff CANNOT call send_backfill_offers", Boolean(error), "no error raised");
      }
      {
        const { error } = await parent.rpc("admin_assign_backfill", {
          instance: elig.id,
          rider: riderId,
        });
        check("parent CANNOT call admin_assign_backfill", Boolean(error), "no error raised");
      }
      {
        const { error } = await staff.rpc("enqueue_lesson_reminders", { target_date: today });
        check("staff CANNOT call enqueue_lesson_reminders", Boolean(error), "no error raised");
      }
      check("anon sees 0 backfill offers", (await visibleIds(anon, "backfill_offers")).ids.length === 0);

      // (5b) The one hand-written primitive case worth keeping: it attacks with
      // REAL arguments and then proves no rider was seated. The generic
      // "no internal function is reachable" sweep lives in the STANDING GUARD
      // section and covers every primitive, including ones added later.
      {
        const openSeat = await newInstance("21:00:00");
        const { error } = await parent.rpc("backfill_book_rider", {
          instance: openSeat.id,
          rider: riderId,
        });
        check(
          "parent CANNOT call backfill_book_rider directly (internal primitive)",
          Boolean(error),
          "no error raised — the primitive is exposed",
        );
        const { data: seated } = await admin
          .from("lesson_riders")
          .select("id")
          .eq("instance_id", openSeat.id);
        check("nobody was seated by that attempt", (seated?.length ?? 0) === 0);
      }

      // (6) Reminders are idempotent.
      {
        const first = await admin.rpc("enqueue_lesson_reminders", { target_date: today });
        check("admin CAN enqueue lesson reminders", !first.error, first.error?.message);
        const second = await admin.rpc("enqueue_lesson_reminders", { target_date: today });
        check(
          "running reminders twice sends nothing the second time",
          second.data === 0,
          `second run created ${second.data}`,
        );
      }

      // --- clean up ---------------------------------------------------------
      for (const id of madeInstances) await admin.from("lesson_instances").delete().eq("id", id);
    }
  }

  // ===========================================================================
  // time clock (Phase 1, slice 4)
  //
  // punches is an append-only ledger: it decides what people are paid, so the
  // absence of any UPDATE or DELETE policy — for EVERY role, admin included —
  // is the property under test. A correction is a new adjusting row; the
  // original stays. If a later migration ever adds an update path, the deny
  // cases here go red.
  // ===========================================================================
  {
    const probe = await admin.from("punches").select("id").limit(1);

    if (probe.error && /schema cache|does not exist/i.test(probe.error.message)) {
      console.log("\n\n═══ time clock — SKIPPED ═══");
      console.log("  Migration 0009 is not applied yet.");
      skipped += 1;
    } else {
      console.log("\n\n═══ time clock — ALLOW ═══\n");

      const madePunches = [];
      const madePeriods = [];

      // Staff clocking themselves in and out — the only write they have.
      const inPunch = await staff
        .from("punches")
        .insert({
          profile_id: users.staff.profileId,
          direction: "in",
          punched_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
        })
        .select()
        .single();
      check("staff CAN clock in", !inPunch.error && Boolean(inPunch.data), inPunch.error?.message);
      if (inPunch.data) madePunches.push(inPunch.data.id);

      const outPunch = await staff
        .from("punches")
        .insert({
          profile_id: users.staff.profileId,
          direction: "out",
          punched_at: new Date().toISOString(),
        })
        .select()
        .single();
      check("staff CAN clock out", !outPunch.error, outPunch.error?.message);
      if (outPunch.data) madePunches.push(outPunch.data.id);

      // A punch with no location must still be accepted — denying GPS cannot
      // cost someone their shift.
      {
        const { error } = await staff
          .from("punches")
          .insert({
            profile_id: users.staff.profileId,
            direction: "in",
            punched_at: new Date(Date.now() - 26 * 3600_000).toISOString(),
            lat: null,
            lng: null,
          })
          .select();
        check("a punch with no location is still accepted", !error, error?.message);
      }

      check(
        "staff CAN read their own punches",
        (await visibleIds(staff, "punches")).ids.includes(inPunch.data?.id),
      );
      check(
        "admin CAN read everyone's punches",
        (await visibleIds(admin, "punches")).ids.includes(inPunch.data?.id),
      );

      // Admin corrections.
      const correction = await admin
        .from("punches")
        .insert({
          profile_id: users.staff.profileId,
          direction: "out",
          punched_at: new Date().toISOString(),
          source: "admin_adjustment",
          adjusts_punch_id: inPunch.data?.id,
          note: "Forgot to clock out",
        })
        .select()
        .single();
      check("admin CAN insert a correction", !correction.error, correction.error?.message);
      if (correction.data) madePunches.push(correction.data.id);

      check(
        "the corrected punch is still in the ledger",
        Boolean(
          (await admin.from("punches").select("id").eq("id", inPunch.data?.id).maybeSingle()).data,
        ),
      );

      // Pay periods and approvals.
      const period = await admin
        .from("pay_periods")
        .insert({ start_date: "2026-01-05", end_date: "2026-01-11" })
        .select()
        .single();
      check("admin CAN open a pay period", !period.error, period.error?.message);
      if (period.data) madePeriods.push(period.data.id);

      const approval = await admin
        .from("timesheet_approvals")
        .insert({
          period_id: period.data?.id,
          profile_id: users.staff.profileId,
          total_minutes: 480,
          approved_by: users.admin.profileId,
          approved_at: new Date().toISOString(),
        })
        .select()
        .single();
      check("admin CAN approve a timesheet", !approval.error, approval.error?.message);

      check(
        "staff CAN read their own approval",
        (await visibleIds(staff, "timesheet_approvals")).ids.includes(approval.data?.id),
      );
      check(
        "staff CAN read pay periods",
        (await visibleIds(staff, "pay_periods")).ids.includes(period.data?.id),
      );

      console.log("\n═══ time clock — DENY (adversarial, each with a positive control) ═══\n");

      // (1) The ledger is immutable — for staff AND for admin.
      {
        const own = await staff
          .from("punches")
          .select("id, punched_at")
          .eq("id", inPunch.data.id)
          .maybeSingle();
        check(
          "POSITIVE CONTROL — the staff member can see their own punch, so the row is reachable",
          Boolean(own.data),
        );

        const edit = await refusalMode(
          staff
            .from("punches")
            .update({ punched_at: new Date().toISOString() })
            .eq("id", inPunch.data.id)
            .select(),
        );
        check("staff CANNOT edit their own punch", !edit.startsWith("ALLOWED"), edit);

        const del = await refusalMode(
          staff.from("punches").delete().eq("id", inPunch.data.id).select(),
        );
        check("staff CANNOT delete their own punch", !del.startsWith("ALLOWED"), del);

        // The admin is not exempt: this is an audit trail, not an admin's notes.
        const adminEdit = await refusalMode(
          admin
            .from("punches")
            .update({ note: "rewritten" })
            .eq("id", inPunch.data.id)
            .select(),
        );
        check("even an ADMIN cannot edit a punch", !adminEdit.startsWith("ALLOWED"), adminEdit);

        const adminDel = await refusalMode(
          admin.from("punches").delete().eq("id", inPunch.data.id).select(),
        );
        check("even an ADMIN cannot delete a punch", !adminDel.startsWith("ALLOWED"), adminDel);

        const stillThere = await admin
          .from("punches")
          .select("punched_at, note")
          .eq("id", inPunch.data.id)
          .maybeSingle();
        check(
          "the punch survived every attempt, unchanged",
          stillThere.data?.punched_at === inPunch.data.punched_at && stillThere.data?.note === "",
          JSON.stringify(stillThere.data),
        );
      }

      // (2) Staff cannot choose WHEN their punch happened.
      //
      // Paid hours must not be client-assertable: without this, anyone holding
      // the publishable key could POST a punch dated to last Tuesday.
      {
        const backdated = new Date(Date.now() - 3 * 86_400_000).toISOString();

        // POSITIVE CONTROL — punched_at really is settable, and a supplied time
        // really does survive. Without this, "staff cannot backdate" would pass
        // just as happily against a column that ignored the field for everyone.
        const adminBackdated = await admin
          .from("punches")
          .insert({
            profile_id: users.staff.profileId,
            direction: "in",
            punched_at: backdated,
            source: "admin_adjustment",
            adjusts_punch_id: inPunch.data.id,
            note: "Backdated correction — the whole point of an adjustment",
          })
          .select()
          .single();
        check(
          "POSITIVE CONTROL — an admin correction keeps the time it was given",
          !adminBackdated.error &&
            Math.abs(Date.parse(adminBackdated.data.punched_at) - Date.parse(backdated)) < 1000,
          adminBackdated.error?.message ?? `got ${adminBackdated.data?.punched_at}`,
        );
        if (adminBackdated.data) madePunches.push(adminBackdated.data.id);

        // The same field, from staff: silently overwritten with now().
        const staffBackdated = await staff
          .from("punches")
          .insert({
            profile_id: users.staff.profileId,
            direction: "out",
            punched_at: backdated,
          })
          .select()
          .single();
        check(
          "staff CAN still punch when they send a bogus time",
          !staffBackdated.error,
          staffBackdated.error?.message,
        );
        if (staffBackdated.data) madePunches.push(staffBackdated.data.id);

        const drift = staffBackdated.data
          ? Math.abs(Date.parse(staffBackdated.data.punched_at) - Date.now())
          : Infinity;
        check(
          "a backdated staff punch is recorded at ~now(), not the time it claimed",
          drift < 60_000,
          `recorded ${staffBackdated.data?.punched_at} — ${Math.round(drift / 1000)}s from now`,
        );

        // And forward, which is the direction that inflates a timesheet.
        const future = new Date(Date.now() + 6 * 3600_000).toISOString();
        const staffFuture = await staff
          .from("punches")
          .insert({
            profile_id: users.staff.profileId,
            direction: "in",
            punched_at: future,
          })
          .select()
          .single();
        if (staffFuture.data) madePunches.push(staffFuture.data.id);
        check(
          "a forward-dated staff punch is also recorded at ~now()",
          Boolean(staffFuture.data) &&
            Math.abs(Date.parse(staffFuture.data.punched_at) - Date.now()) < 60_000,
          `recorded ${staffFuture.data?.punched_at}`,
        );
      }

      // (3) Staff cannot punch for anyone else, or forge a correction.
      check(
        "POSITIVE CONTROL — another profile exists to attempt against",
        Boolean(users.admin.profileId) && users.admin.profileId !== users.staff.profileId,
      );
      {
        const mode = await refusalMode(
          staff
            .from("punches")
            .insert({
              profile_id: users.admin.profileId,
              direction: "in",
              punched_at: new Date().toISOString(),
            })
            .select(),
        );
        check("staff CANNOT punch for another profile", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const mode = await refusalMode(
          staff
            .from("punches")
            .insert({
              profile_id: users.staff.profileId,
              direction: "out",
              punched_at: new Date().toISOString(),
              source: "admin_adjustment",
              adjusts_punch_id: inPunch.data.id,
              note: "self-approved",
            })
            .select(),
        );
        check("staff CANNOT record a punch as an admin_adjustment", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const mode = await refusalMode(
          staff
            .from("punches")
            .insert({
              profile_id: users.staff.profileId,
              direction: "in",
              punched_at: new Date().toISOString(),
              adjusts_punch_id: inPunch.data.id,
            })
            .select(),
        );
        check("staff CANNOT attach adjusts_punch_id to their own punch", !mode.startsWith("ALLOWED"), mode);
      }

      // (4) One employee's hours are not another's business.
      {
        const adminPunch = await admin
          .from("punches")
          .insert({
            profile_id: users.admin.profileId,
            direction: "in",
            punched_at: new Date().toISOString(),
            source: "admin_adjustment",
            adjusts_punch_id: inPunch.data.id,
            note: "control row on another profile",
          })
          .select()
          .single();
        check(
          "POSITIVE CONTROL — a punch belonging to someone else exists and the admin can see it",
          !adminPunch.error && Boolean(adminPunch.data),
          adminPunch.error?.message,
        );
        if (adminPunch.data) madePunches.push(adminPunch.data.id);

        await assertCannotSee(
          "staff CANNOT read another employee's punch",
          staff,
          "punches",
          adminPunch.data.id,
        );
      }

      // (5) Pay periods and approvals are the barn's to manage.
      const staffWrites = [
        ["INSERT a pay period", staff.from("pay_periods").insert({ start_date: "2026-02-02", end_date: "2026-02-08" }).select()],
        ["UPDATE a pay period", staff.from("pay_periods").update({ status: "approved" }).eq("id", period.data.id).select()],
        ["DELETE a pay period", staff.from("pay_periods").delete().eq("id", period.data.id).select()],
        [
          "approve their own timesheet",
          staff
            .from("timesheet_approvals")
            .insert({ period_id: period.data.id, profile_id: users.staff.profileId, total_minutes: 9999 })
            .select(),
        ],
        [
          "inflate an existing approval",
          staff.from("timesheet_approvals").update({ total_minutes: 9999 }).eq("id", approval.data?.id).select(),
        ],
      ];
      for (const [label, query] of staffWrites) {
        const mode = await refusalMode(query);
        check(`staff CANNOT ${label}`, !mode.startsWith("ALLOWED"), mode);
      }
      {
        const after = await admin
          .from("timesheet_approvals")
          .select("total_minutes")
          .eq("id", approval.data?.id)
          .maybeSingle();
        check(
          "the approved total is untouched after those attempts",
          after.data?.total_minutes === 480,
          `saw ${after.data?.total_minutes}`,
        );
      }

      // (6) Parents and anon have no business in payroll at all.
      for (const table of ["punches", "pay_periods", "timesheet_approvals"]) {
        check(`parent sees 0 rows in ${table}`, (await visibleIds(parent, table)).ids.length === 0);
        check(`anon sees 0 rows in ${table}`, (await visibleIds(anon, table)).ids.length === 0);
      }
      {
        const mode = await refusalMode(
          parent
            .from("punches")
            .insert({
              profile_id: users.parent.profileId,
              direction: "in",
              punched_at: new Date().toISOString(),
            })
            .select(),
        );
        check("parent CANNOT clock in", !mode.startsWith("ALLOWED"), mode);
      }

      // --- clean up ---------------------------------------------------------
      // Pay periods and approvals can be removed (admin has a DELETE policy,
      // and approvals cascade). Punches deliberately CANNOT be: there is no
      // DELETE policy for anyone, which is the property this section exists to
      // prove. They are cleared by `npm run db:seed`, which uses the service
      // role — the one thing that legitimately sits outside RLS.
      //
      // That is also why nothing here counts punches absolutely: between two
      // runs without a re-seed, the previous run's rows are still there.
      for (const id of madePeriods) await admin.from("pay_periods").delete().eq("id", id);
      void madePunches;
    }
  }

  // ===========================================================================
  // horses, horse_riders, feed_plans (Phase 2, slice 1)
  //
  // The property under test is a COLUMN boundary, not a row boundary, so the
  // controls have to be sharper than usual. Three things must all be true at
  // once for "the riding family cannot read the breed" to mean anything:
  //
  //   1. the breed is actually stored on that row  (else nothing is hidden)
  //   2. somebody CAN read it — admin, staff, and the owning family
  //   3. the riding family, who demonstrably reaches the horse's basics,
  //      cannot
  //
  // Miss (1) and the assertion passes against a null. Miss (2) and it passes
  // against a column nobody can read. Miss (3) and it is not testing the tier
  // at all. Every deny below is preceded by the matching allow.
  // ===========================================================================
  {
    const horseFx = fixtures.horses ?? {};
    const haveHorses = Boolean(
      horseFx.owned?.id && horseFx.ridden?.id && horseFx.barn?.id && horseFx.unrelated?.id && parent2,
    );

    if (!haveHorses) {
      console.log("\n\n═══ horses — SKIPPED ═══");
      console.log("  Migration 0010 is not applied yet, or seed-output.json predates the second");
      console.log("  parent fixture. Apply supabase/migrations/20260728000600_horses.sql,");
      console.log("  re-seed, re-run.");
      skipped += 1;
    } else {
      const owned = horseFx.owned;
      const ridden = horseFx.ridden;
      const barnHorse = horseFx.barn;
      const unrelated = horseFx.unrelated;
      const fixtureHorseIds = [owned.id, ridden.id, barnHorse.id, unrelated.id];

      console.log("\n\n═══ horses — ALLOW ═══\n");

      // --- the fixtures themselves are the control ---------------------------
      check(
        "fixture control: every fixture horse carries a breed, dob and notes",
        [owned, ridden, barnHorse, unrelated].every((h) => h.breed && h.dob && h.notes),
        "a null sensitive column would make every deny below vacuous",
      );

      console.log("\nadmin and staff — full read on every horse");
      for (const [label, client] of [
        ["admin", admin],
        ["staff", staff],
      ]) {
        const { data, error } = await client
          .from("horses")
          .select("id, name, breed, dob, notes")
          .in("id", fixtureHorseIds);

        check(
          `${label} sees all 4 fixture horses`,
          !error && (data?.length ?? 0) === 4,
          error?.message ?? `saw ${data?.length}`,
        );

        // The row the parent will be refused, read in full by someone allowed
        // to. This is the positive control the column-deny tests hang off.
        const riddenRow = data?.find((h) => h.id === ridden.id);
        check(
          `${label} reads breed/dob/notes on the ridden horse`,
          Boolean(riddenRow?.breed && riddenRow?.dob && riddenRow?.notes),
          riddenRow ? "a sensitive column came back empty" : "row not visible",
        );
      }

      console.log("\nowner family — full read on the horse it owns");
      {
        const { data, error } = await parent
          .from("horses")
          .select("id, name, breed, dob, notes")
          .eq("id", owned.id)
          .maybeSingle();

        check("owner parent sees their own horse", !error && data?.id === owned.id, error?.message);
        check(
          "owner parent reads breed, dob and notes on their OWN horse",
          Boolean(data?.breed && data?.dob && data?.notes),
          "parents are not blanket-denied these columns — ownership is what decides",
        );
        check(
          "the values match what was seeded (not a coincidentally-truthy row)",
          data?.breed === owned.breed && data?.notes === owned.notes,
          `got ${data?.breed} / ${data?.notes}`,
        );
      }

      console.log("\nriding family — the basics tier, and only the basics tier");
      let basics = [];
      {
        const { data, error } = await parent.rpc("horses_basics");
        basics = data ?? [];

        check("parent can call horses_basics()", !error, error?.message);

        const riddenBasics = basics.find((h) => h.id === ridden.id);
        const barnBasics = basics.find((h) => h.id === barnHorse.id);

        // POSITIVE CONTROL for every "cannot reach breed" below: the parent
        // demonstrably reaches this horse, and gets real values for the three
        // columns they are entitled to.
        check(
          "parent reaches the ridden horse through basics",
          Boolean(riddenBasics),
          `basics returned ${basics.length} row(s)`,
        );
        check(
          "the basics row carries name, barn_name and photo",
          Boolean(riddenBasics?.name && riddenBasics?.barn_name && riddenBasics?.photo_url),
          JSON.stringify(riddenBasics ?? null),
        );
        check(
          "parent also reaches the barn-owned horse their rider rides",
          Boolean(barnBasics),
          "barn-owned + ridden is the same tier as another family's horse + ridden",
        );

        // The projection IS the boundary. Not "the app did not ask for breed" —
        // the columns are not in the return type at all.
        const keys = Object.keys(riddenBasics ?? {});
        check(
          "the basics projection contains no sensitive column",
          keys.length > 0 && !["breed", "dob", "notes", "owner_family_id"].some((k) => keys.includes(k)),
          `keys: ${keys.join(", ")}`,
        );

        check(
          "the unrelated horse is absent from basics — riding is what earns it",
          !basics.some((h) => h.id === unrelated.id),
        );
        check(
          "the owned horse is absent from basics — it is read in full from the table",
          !basics.some((h) => h.id === owned.id),
        );
      }

      console.log("\nfeed plans");
      {
        const { data, error } = await parent.from("feed_plans").select("*").eq("horse_id", owned.id);
        check(
          "owner parent reads their own horse's feed chart (both meals)",
          !error && (data?.length ?? 0) === 2,
          error?.message ?? `saw ${data?.length}`,
        );
        check(
          "the chart carries the special instructions staff and owner both need",
          Boolean(data?.some((p) => p.meal === "am" && p.special_instructions)),
          "the am plan came back without its instructions",
        );

        const { data: board, error: boardError } = await staff
          .from("feed_plans")
          .select("id, horse_id, meal")
          .in("horse_id", fixtureHorseIds)
          .eq("active", true);
        check(
          "staff sees every fixture horse's active plans — the feed board",
          !boardError && (board?.length ?? 0) === 4,
          boardError?.message ?? `saw ${board?.length}`,
        );
      }

      console.log("\nhorse_riders");
      {
        const { data, error } = await parent.from("horse_riders").select("horse_id, rider_id");
        const seen = new Set((data ?? []).map((r) => r.horse_id));
        check(
          "parent sees their own rider's horse assignments",
          !error && seen.has(ridden.id) && seen.has(barnHorse.id),
          error?.message ?? `saw ${[...seen].length} link(s)`,
        );
        check(
          "parent does NOT see another family's rider assignment",
          !seen.has(unrelated.id),
          "the control rider's link to the unrelated horse leaked",
        );
        // Both families have a rider on the barn horse, so "which horse" no
        // longer distinguishes them — assert on the rider instead. Every link
        // this parent can read must belong to their own rider.
        check(
          "every link the parent reads belongs to their own rider",
          (data ?? []).every((r) => r.rider_id === riderId),
          `saw rider ids: ${[...new Set((data ?? []).map((r) => r.rider_id))].join(", ")}`,
        );
      }

      // =======================================================================
      console.log("\n\nthe OTHER family, from their own login — the mirror image");
      //
      // Everything above is one family's view. A policy that leaked in the
      // other direction would pass every assertion so far, because there was
      // nobody signed in on the other side to notice. This section is that
      // second side: the control family's parent, checked against the same
      // rules, in reverse.
      // =======================================================================
      {
        const { data, error } = await parent2.from("horses").select("id, name, breed, notes");
        const visible = new Set((data ?? []).map((h) => h.id));

        // Control: they really do reach their own horses, in full.
        check(
          "the other family sees BOTH horses it owns",
          !error && visible.has(ridden.id) && visible.has(unrelated.id),
          error?.message ?? `saw ${visible.size} horse(s)`,
        );
        const riddenRow = (data ?? []).find((h) => h.id === ridden.id);
        check(
          "…and reads breed and notes on them, being the owner",
          Boolean(riddenRow?.breed && riddenRow?.notes),
          "the owner tier is not working from this side",
        );

        // The deny, in the direction nothing could previously test.
        check(
          "the other family CANNOT see the first family's horse",
          !visible.has(owned.id),
          "cross-family read leaked in the reverse direction",
        );
        check(
          "the other family CANNOT see the barn horse it does not own",
          !visible.has(barnHorse.id),
          "barn-owned is not the same as visible-to-everyone",
        );
        check(
          "the other family sees exactly the 2 fixture horses it owns",
          fixtureHorseIds.filter((id) => visible.has(id)).length === 2,
          `saw ${fixtureHorseIds.filter((id) => visible.has(id)).length} of the 4`,
        );
      }

      {
        const { data, error } = await parent2.rpc("horses_basics");
        const basics2 = data ?? [];

        // Control: the second family HAS a basics tier, so the deny below is
        // about scoping and not about an empty function.
        check(
          "the other family reaches the barn horse through basics",
          !error && basics2.some((h) => h.id === barnHorse.id),
          error?.message ?? `basics returned ${basics2.length} row(s)`,
        );
        check(
          "the other family's basics carry no sensitive column either",
          basics2.length > 0 &&
            !["breed", "dob", "notes"].some((k) => Object.keys(basics2[0]).includes(k)),
          `keys: ${Object.keys(basics2[0] ?? {}).join(", ")}`,
        );
        check(
          "the first family's horse is absent from the other family's basics",
          !basics2.some((h) => h.id === owned.id),
        );
      }

      {
        // Control first: they read their own horse's chart.
        const { data: own } = await parent2.from("feed_plans").select("id").eq("horse_id", ridden.id);
        check(
          "the other family reads the feed chart of a horse it owns",
          (own?.length ?? 0) === 1,
          `saw ${own?.length}`,
        );

        const { data: theirs } = await parent2
          .from("feed_plans")
          .select("id")
          .eq("horse_id", owned.id);
        check(
          "the other family CANNOT read the first family's feed chart",
          (theirs?.length ?? 0) === 0,
          `LEAKED ${theirs?.length} row(s)`,
        );
      }

      {
        const { data } = await parent2.from("horse_riders").select("rider_id");
        check(
          "every link the other family reads belongs to THEIR rider",
          (data ?? []).length > 0 && (data ?? []).every((r) => r.rider_id === controlRiderId),
          `saw rider ids: ${[...new Set((data ?? []).map((r) => r.rider_id))].join(", ")}`,
        );
      }

      {
        const mode = await refusalMode(
          parent2.from("horses").update({ notes: "rewritten" }).eq("id", ridden.id).select(),
        );
        check("the other family CANNOT edit the horse it owns either", !mode.startsWith("ALLOWED"), mode);
      }

      // =======================================================================
      console.log("\n\n═══ horses — DENY (adversarial) ═══\n");
      // =======================================================================

      console.log("the riding family cannot cross from basics to the table");
      await assertCannotSee(
        "parent CANNOT see the ridden horse's row in `horses`",
        parent,
        "horses",
        ridden.id,
      );
      await assertCannotSee(
        "parent CANNOT see the barn-owned horse's row in `horses`",
        parent,
        "horses",
        barnHorse.id,
      );
      await assertCannotSee(
        "parent CANNOT see the unrelated horse at all",
        parent,
        "horses",
        unrelated.id,
      );

      {
        // Asking for the sensitive columns by name, on a horse they provably
        // reach through basics. This is the query the app is not trusted to
        // avoid writing.
        const { data, error } = await parent
          .from("horses")
          .select("id, breed, dob, notes")
          .eq("id", ridden.id);
        check(
          "parent CANNOT read breed/dob/notes on the horse their rider rides",
          !error && (data?.length ?? 0) === 0,
          error?.message ?? `LEAKED: ${JSON.stringify(data)}`,
        );
      }

      {
        // The realistic bypass: reach the horse through a row they ARE allowed
        // to read. PostgREST embeds respect the embedded table's RLS, and this
        // proves it rather than assuming it.
        const { data, error } = await parent
          .from("horse_riders")
          .select("horse_id, horses(breed, notes)")
          .eq("horse_id", ridden.id);
        const leaked = (data ?? []).some((row) => row.horses?.breed || row.horses?.notes);
        check(
          "parent CANNOT reach breed/notes by embedding horses through horse_riders",
          !error && !leaked,
          error?.message ?? `LEAKED: ${JSON.stringify(data)}`,
        );
      }

      {
        // And the projection will not even name the column.
        const { error } = await parent.rpc("horses_basics").select("id, breed");
        check(
          "horses_basics() cannot be asked for breed — it is not in the return type",
          Boolean(error),
          "selecting a column that should not exist succeeded",
        );
      }

      console.log("\nunrelated family, and the write boundary");
      {
        const { data } = await parent.from("horses").select("id");
        const visible = new Set((data ?? []).map((h) => h.id));
        check(
          "parent sees exactly ONE fixture horse — the one they own",
          fixtureHorseIds.filter((id) => visible.has(id)).length === 1 && visible.has(owned.id),
          `saw ${fixtureHorseIds.filter((id) => visible.has(id)).length} of the 4 fixture horses`,
        );
      }

      {
        const mode = await refusalMode(
          parent.from("horses").insert({ name: "Parent-created horse" }).select(),
        );
        check("parent CANNOT create a horse", !mode.startsWith("ALLOWED"), mode);
      }

      {
        // The sharpest write test: a row the parent CAN see. Read access is
        // real, so a refusal here is about the write policy, not visibility.
        const mode = await refusalMode(
          parent.from("horses").update({ notes: "rewritten by a parent" }).eq("id", owned.id).select(),
        );
        check("parent CANNOT edit the horse they own", !mode.startsWith("ALLOWED"), mode);

        const { data } = await parent.from("horses").select("notes").eq("id", owned.id).maybeSingle();
        check(
          "…and the note is unchanged when re-read",
          data?.notes === owned.notes,
          `now: ${data?.notes}`,
        );
      }

      {
        const mode = await refusalMode(parent.from("horses").delete().eq("id", owned.id).select());
        check("parent CANNOT delete the horse they own", !mode.startsWith("ALLOWED"), mode);

        // Re-read rather than trust the refusal: a delete that reported zero
        // rows and still removed one would pass the line above.
        const { data } = await admin.from("horses").select("id").eq("id", owned.id).maybeSingle();
        check("…and the horse is still there when admin re-reads it", data?.id === owned.id);
      }

      {
        // Seating your own rider on any horse you like would be the horse
        // equivalent of the backfill_book_rider hole.
        const mode = await refusalMode(
          parent
            .from("horse_riders")
            .insert({ horse_id: unrelated.id, rider_id: riderId })
            .select(),
        );
        check("parent CANNOT assign their rider to a horse", !mode.startsWith("ALLOWED"), mode);
      }

      {
        const mode = await refusalMode(
          parent
            .from("feed_plans")
            .insert({ horse_id: owned.id, meal: "lunch", description: "parent-written" })
            .select(),
        );
        check("parent CANNOT write a feed plan for their own horse", !mode.startsWith("ALLOWED"), mode);
      }

      {
        // Feed access follows OWNERSHIP, not riding — and the control is that
        // this exact plan is readable by admin and sits on a horse the parent
        // provably reaches through basics.
        const { data: control } = await admin
          .from("feed_plans")
          .select("id")
          .eq("horse_id", ridden.id)
          .eq("active", true);
        check(
          "control: the ridden horse really does have an active feed plan",
          (control?.length ?? 0) === 1,
          `admin saw ${control?.length}`,
        );

        const { data, error } = await parent.from("feed_plans").select("*").eq("horse_id", ridden.id);
        check(
          "parent CANNOT read the feed chart of a horse they ride but do not own",
          !error && (data?.length ?? 0) === 0,
          error?.message ?? `LEAKED ${data?.length} row(s)`,
        );

        const { data: other } = await parent.from("feed_plans").select("*").eq("horse_id", unrelated.id);
        check(
          "parent CANNOT read an unrelated family's feed chart",
          (other?.length ?? 0) === 0,
          `LEAKED ${other?.length} row(s)`,
        );
      }

      console.log("\nstaff read everything, and write nothing");
      {
        // Control first: staff genuinely reach this row (asserted above), so a
        // refused write is about the write policy.
        const mode = await refusalMode(
          staff.from("horses").update({ notes: "rewritten by staff" }).eq("id", barnHorse.id).select(),
        );
        check("staff CANNOT edit a horse", !mode.startsWith("ALLOWED"), mode);

        const { data } = await staff.from("horses").select("notes").eq("id", barnHorse.id).maybeSingle();
        check(
          "…and the barn horse's notes are unchanged",
          data?.notes === barnHorse.notes,
          `now: ${data?.notes}`,
        );
      }

      {
        const mode = await refusalMode(
          staff.from("horses").insert({ name: "Staff-created horse" }).select(),
        );
        check("staff CANNOT create a horse", !mode.startsWith("ALLOWED"), mode);
      }

      {
        const mode = await refusalMode(staff.from("horses").delete().eq("id", barnHorse.id).select());
        check("staff CANNOT delete a horse", !mode.startsWith("ALLOWED"), mode);
      }

      {
        const mode = await refusalMode(
          staff
            .from("feed_plans")
            .update({ description: "rewritten by staff" })
            .eq("horse_id", owned.id)
            .eq("meal", "am")
            .select(),
        );
        check("staff CANNOT rewrite a feed plan", !mode.startsWith("ALLOWED"), mode);
      }

      {
        const mode = await refusalMode(
          staff
            .from("horse_riders")
            .insert({ horse_id: owned.id, rider_id: controlRiderId })
            .select(),
        );
        check("staff CANNOT assign a rider to a horse", !mode.startsWith("ALLOWED"), mode);
      }

      console.log("\nanon");
      for (const table of ["horses", "horse_riders", "feed_plans"]) {
        const { ids } = await visibleIds(anon, table);
        check(`anon sees 0 rows in ${table}`, ids.length === 0, `saw ${ids.length}`);
      }
      {
        const { data, error } = await anon.rpc("horses_basics");
        check(
          "anon CANNOT call horses_basics()",
          blockedAtTheDoor(error),
          error
            ? `it ran and returned ${error.code}: ${error.message}`
            : `it executed and returned ${data?.length ?? 0} row(s)`,
        );
      }

      // --- admin can, which is the control for every "cannot" above ----------
      console.log("\nadmin — the control proving the write policies are not simply broken");
      {
        const { data, error } = await admin
          .from("horses")
          .insert({ name: "Policy Test Horse", breed: "Test", active: true })
          .select()
          .single();
        check("admin CAN create a horse", !error && Boolean(data), error?.message);

        if (data) {
          const { error: updateError } = await admin
            .from("horses")
            .update({ notes: "admin edit" })
            .eq("id", data.id);
          check("admin CAN edit a horse", !updateError, updateError?.message);

          const { error: linkError } = await admin
            .from("horse_riders")
            .insert({ horse_id: data.id, rider_id: riderId });
          check("admin CAN assign a rider", !linkError, linkError?.message);

          const { error: planError } = await admin
            .from("feed_plans")
            .insert({ horse_id: data.id, meal: "am", description: "admin plan" });
          check("admin CAN write a feed plan", !planError, planError?.message);

          // Cascades clean up the link and the plan.
          await admin.from("horses").delete().eq("id", data.id);
          const { data: gone } = await admin.from("horses").select("id").eq("id", data.id);
          check("admin CAN delete a horse", (gone?.length ?? 0) === 0);
        }
      }
    }
  }

  // ===========================================================================
  // care_events (Phase 2, slice 2)
  //
  // The most sensitive table in the app, so the denials are the point and each
  // one is preceded by proof that the thing being denied exists and is
  // reachable by somebody.
  //
  // The sharpest control here is the riding family's: they provably reach the
  // ridden horse through horses_basics(), and that horse provably has care
  // events an admin can read. Only then does "they see zero care rows" mean
  // the care boundary held, rather than the horse simply being invisible or
  // the table being empty.
  // ===========================================================================
  {
    const horseFx = fixtures.horses ?? {};
    const care = horseFx.careEvents ?? {};
    const haveCare = Boolean(
      care.ownedVaccine?.id &&
        care.ownedFarrier?.id &&
        care.ownedOverdue?.id &&
        care.riddenCoggins?.id &&
        parent2,
    );

    if (!haveCare) {
      console.log("\n\n═══ care events — SKIPPED ═══");
      console.log("  Migration 0011 is not applied yet, or seed-output.json predates the care");
      console.log("  fixtures. Apply supabase/migrations/20260728000700_care_events.sql,");
      console.log("  re-seed, re-run.");
      skipped += 1;
    } else {
      const owned = horseFx.owned;
      const ridden = horseFx.ridden;
      const ownedCareIds = [care.ownedVaccine.id, care.ownedFarrier.id, care.ownedOverdue.id];
      const riddenCareIds = [care.riddenCoggins.id, care.riddenMedication.id];
      const allCareIds = [...ownedCareIds, ...riddenCareIds];

      console.log("\n\n═══ care events — ALLOW ═══\n");

      check(
        "fixture control: the care events carry a description and a performed date",
        [care.ownedVaccine, care.riddenCoggins].every((e) => e.description && e.performed_at),
        "an empty care row would make every deny below vacuous",
      );

      for (const [label, client] of [
        ["admin", admin],
        ["staff", staff],
      ]) {
        const { data, error } = await client
          .from("care_events")
          .select("id, type, description, performed_at, due_next")
          .in("id", allCareIds);
        check(
          `${label} reads every fixture care event`,
          !error && (data?.length ?? 0) === 5,
          error?.message ?? `saw ${data?.length}`,
        );
        const coggins = data?.find((e) => e.id === care.riddenCoggins.id);
        check(
          `${label} reads the description on another family's horse`,
          Boolean(coggins?.description),
          "the row came back without its description",
        );
      }

      console.log("\nthe owning family — full care history for the horse they own");
      {
        const { data, error } = await parent
          .from("care_events")
          .select("id, type, description, performed_at, due_next")
          .eq("horse_id", owned.id);
        check(
          "owner parent reads ALL THREE care events on their own horse",
          !error && (data?.length ?? 0) === 3,
          error?.message ?? `saw ${data?.length}`,
        );
        const vaccine = data?.find((e) => e.id === care.ownedVaccine.id);
        check(
          "…in full — description, date performed, and what is due next",
          Boolean(vaccine?.description && vaccine?.performed_at && vaccine?.due_next),
          JSON.stringify(vaccine ?? null),
        );
        check(
          "…and the worming/farrier history is there, which is the point for a boarder",
          data?.some((e) => e.type === "farrier") ?? false,
        );
      }

      console.log("\nstaff log care — insert only, attributed to them");
      const staffLogged = [];
      {
        // The spoof attempt: staff claims the admin logged it.
        const { data, error } = await staff
          .from("care_events")
          .insert({
            horse_id: owned.id,
            type: "wound",
            description: "Policy test — staff-logged care event.",
            performed_at: "2026-07-20",
            logged_by: users.admin.profileId,
          })
          .select()
          .single();

        check("staff CAN log a care event", !error && Boolean(data), error?.message);

        if (data) {
          staffLogged.push(data.id);
          check(
            "logged_by is forced to the caller — the claimed profile is ignored",
            data.logged_by === users.staff.profileId,
            `recorded ${data.logged_by}, staff is ${users.staff.profileId}, admin is ${users.admin.profileId}`,
          );
          check(
            "a past performed_at is accepted — care is routinely logged after the fact",
            data.performed_at === "2026-07-20",
            `stored ${data.performed_at}`,
          );
        }
      }

      console.log("\ndue soon, and the digest");
      {
        const { data, error } = await admin
          .from("care_events")
          .select("id, due_next")
          .not("due_next", "is", null)
          .gte("due_next", new Date().toISOString().slice(0, 10))
          .order("due_next", { ascending: true });

        check(
          "admin's due-soon surface finds the fixture item due in 14 days",
          !error && (data ?? []).some((e) => e.id === care.ownedVaccine.id),
          error?.message ?? `saw ${data?.length} due item(s)`,
        );
        const dues = (data ?? []).map((e) => e.due_next);
        check(
          "…soonest first",
          dues.every((d, i) => i === 0 || dues[i - 1] <= d),
          dues.join(", "),
        );
      }

      {
        const digestLink = `/manage/care?event=${care.ownedVaccine.id}`;
        const existedBefore = async () => {
          const { data } = await admin
            .from("notifications")
            .select("id")
            .eq("type", "care_due")
            .eq("link_path", digestLink);
          return (data?.length ?? 0) > 0;
        };

        const before = await existedBefore();
        const { data: firstRun, error } = await admin.rpc("enqueue_care_due_digest");
        check("admin CAN run the care digest", !error, error?.message);

        // Order-independent, and deliberately ONE assertion rather than a
        // conditional block: a check that only sometimes runs makes the suite
        // total change between runs, which reads like a flake.
        //
        // `db:seed` clears care_due, so on the first run after a seed `before`
        // is false and this genuinely tests that the digest creates. On the
        // second run of the same seed it is satisfied by `before`, and the two
        // assertions after it carry the weight instead.
        check(
          "the digest creates the notification when it is missing",
          before || (firstRun ?? 0) >= 1,
          `already present: ${before}, created this call: ${firstRun}`,
        );

        const { data: secondRun } = await admin.rpc("enqueue_care_due_digest");
        check(
          "running it again creates nothing — idempotent per care item",
          secondRun === 0,
          `created ${secondRun} on the second call`,
        );

        check(
          "the admin has a care_due notification for the item that is due",
          await existedBefore(),
          "the digest reported success but nothing landed",
        );

        // The amendment: overdue care is IN the digest, not only on the screen.
        // Control first — the fixture really is in the past, so this is not
        // just re-testing the future item under another name.
        check(
          "control: the overdue fixture's due date really is in the past",
          care.ownedOverdue.due_next < new Date().toISOString().slice(0, 10),
          `due_next is ${care.ownedOverdue.due_next}`,
        );

        const { data: overdueNotif } = await admin
          .from("notifications")
          .select("id")
          .eq("type", "care_due")
          .eq("link_path", `/manage/care?event=${care.ownedOverdue.id}`);
        check(
          "the digest includes care that is already OVERDUE",
          (overdueNotif?.length ?? 0) === 1,
          `found ${overdueNotif?.length} notification(s) for the overdue item`,
        );
      }

      // =======================================================================
      console.log("\n\n═══ care events — DENY (adversarial) ═══\n");
      // =======================================================================

      console.log("riding a horse earns NOTHING here — there is no basics tier for care");
      {
        // Control: they really do reach this horse.
        const { data: basics } = await parent.rpc("horses_basics");
        check(
          "control: the parent reaches the ridden horse through basics",
          (basics ?? []).some((h) => h.id === ridden.id),
          "if they cannot see the horse at all, the care denial proves nothing",
        );

        // Control: the horse really does have care events.
        const { data: exists } = await admin
          .from("care_events")
          .select("id")
          .eq("horse_id", ridden.id);
        check(
          "control: that horse really does have care events",
          (exists?.length ?? 0) === 2,
          `admin saw ${exists?.length}`,
        );

        const { data, error } = await parent
          .from("care_events")
          .select("*")
          .eq("horse_id", ridden.id);
        check(
          "parent sees ZERO care events for a horse their rider rides",
          !error && (data?.length ?? 0) === 0,
          error?.message ?? `LEAKED ${data?.length} row(s)`,
        );

        for (const id of riddenCareIds) {
          await assertCannotSee(
            `parent CANNOT fetch that care event by id (${id.slice(0, 8)}…)`,
            parent,
            "care_events",
            id,
          );
        }
      }

      console.log("\nand neither family can read the other's — checked from both logins");
      {
        // Control on each side first.
        const { data: mine } = await parent
          .from("care_events")
          .select("id")
          .in("id", ownedCareIds);
        check(
          "control: the first family reads its own three care events",
          (mine?.length ?? 0) === 3,
          `saw ${mine?.length}`,
        );

        const { data: theirs } = await parent2
          .from("care_events")
          .select("id")
          .in("id", riddenCareIds);
        check(
          "control: the other family reads its own two care events",
          (theirs?.length ?? 0) === 2,
          `saw ${theirs?.length}`,
        );

        const { data: leak1 } = await parent.from("care_events").select("id").in("id", riddenCareIds);
        check(
          "the first family CANNOT read the other family's care events",
          (leak1?.length ?? 0) === 0,
          `LEAKED ${leak1?.length}`,
        );

        const { data: leak2 } = await parent2.from("care_events").select("id").in("id", ownedCareIds);
        check(
          "the other family CANNOT read the first family's care events",
          (leak2?.length ?? 0) === 0,
          `LEAKED ${leak2?.length}`,
        );
      }

      console.log("\nstaff log, and nothing else — the append-only half");
      {
        const target = staffLogged[0] ?? care.ownedVaccine.id;

        // Control: staff can READ the row they are about to fail to change.
        const { data: readable } = await staff.from("care_events").select("id").eq("id", target);
        check(
          "control: staff can read the care event they are about to try to edit",
          (readable?.length ?? 0) === 1,
          "a refusal means nothing if the row is invisible",
        );

        const mode = await refusalMode(
          staff
            .from("care_events")
            .update({ description: "rewritten by staff" })
            .eq("id", target)
            .select(),
        );
        check(
          "staff CANNOT edit a care event — even one they logged themselves",
          !mode.startsWith("ALLOWED"),
          mode,
        );

        const { data: after } = await admin
          .from("care_events")
          .select("description")
          .eq("id", target)
          .maybeSingle();
        check(
          "…and the description is unchanged when admin re-reads it",
          after?.description !== "rewritten by staff",
          `now: ${after?.description}`,
        );

        const deleteMode = await refusalMode(
          staff.from("care_events").delete().eq("id", target).select(),
        );
        check("staff CANNOT delete a care event", !deleteMode.startsWith("ALLOWED"), deleteMode);

        const { data: survived } = await admin.from("care_events").select("id").eq("id", target);
        check("…and the row survives", (survived?.length ?? 0) === 1);
      }

      console.log("\nparents write nothing; anon sees nothing");
      {
        const mode = await refusalMode(
          parent
            .from("care_events")
            .insert({
              horse_id: owned.id,
              type: "vet",
              description: "Parent-logged care.",
              performed_at: "2026-07-20",
            })
            .select(),
        );
        check("parent CANNOT log care, even on their own horse", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const mode = await refusalMode(
          parent
            .from("care_events")
            .update({ description: "rewritten by a parent" })
            .eq("id", care.ownedVaccine.id)
            .select(),
        );
        check("parent CANNOT edit their own horse's care history", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const { ids } = await visibleIds(anon, "care_events");
        check("anon sees 0 care events", ids.length === 0, `saw ${ids.length}`);
      }
      {
        const { error } = await anon.rpc("enqueue_care_due_digest");
        check(
          "anon CANNOT run the care digest",
          blockedAtTheDoor(error),
          error ? `it ran and returned ${error.code}: ${error.message}` : "it executed",
        );
      }
      {
        // Granted to authenticated, gated on role INSIDE. So this must fail on
        // the function's own terms, not at the door — which is a different
        // failure from anon's above, and worth telling apart.
        const { error } = await staff.rpc("enqueue_care_due_digest");
        check(
          "staff CANNOT run the care digest — refused by the function, not the grant",
          Boolean(error) && !blockedAtTheDoor(error),
          error ? `blocked at the door: ${error.code}` : "it ran for a staff member",
        );
      }

      console.log("\nadmin — the control proving the write policies are not simply broken");
      {
        const { data, error } = await admin
          .from("care_events")
          .insert({
            horse_id: owned.id,
            type: "dental",
            description: "Policy test — admin-logged.",
            performed_at: "2026-07-21",
          })
          .select()
          .single();
        check("admin CAN log a care event", !error && Boolean(data), error?.message);

        if (data) {
          const { error: updateError } = await admin
            .from("care_events")
            .update({ description: "Policy test — admin-edited." })
            .eq("id", data.id);
          check("admin CAN correct a care event", !updateError, updateError?.message);

          await admin.from("care_events").delete().eq("id", data.id);
          const { data: gone } = await admin.from("care_events").select("id").eq("id", data.id);
          check("admin CAN delete a care event", (gone?.length ?? 0) === 0);
        }
      }

      // Clean up what this section created, so counts stay stable across runs.
      for (const id of staffLogged) await admin.from("care_events").delete().eq("id", id);
    }
  }

  // ===========================================================================
  // documents bucket — Storage (Phase 2, slice 3)
  //
  // Table RLS does not cover Storage, so none of the work above says anything
  // about this. Everything here runs through the storage API with a real
  // session, which is what a browser would do.
  //
  // The bucket being PRIVATE is asserted first and separately: if it were
  // public, every policy below could pass while anyone with the URL read the
  // file anyway, without a session and without evaluating a single policy.
  // ===========================================================================
  {
    const horseFx = fixtures.horses ?? {};
    const haveDocs = Boolean(horseFx.owned?.id && horseFx.ridden?.id && parent2);

    if (!haveDocs) {
      console.log("\n\n═══ documents (Storage) — SKIPPED ═══");
      console.log("  Horse fixtures are missing. Apply the migrations, re-seed, re-run.");
      skipped += 1;
    } else {
      const owned = horseFx.owned;
      const ridden = horseFx.ridden;
      const ownedPath = `horse_${owned.id}/policy-test-owned.txt`;
      const riddenPath = `horse_${ridden.id}/policy-test-ridden.txt`;
      const familyPath = `family_${familyId}/policy-test-family.txt`;
      const body = () => new Blob(["policy test document"], { type: "text/plain" });
      const uploaded = [];

      console.log("\n\n═══ documents (Storage) — ALLOW ═══\n");

      for (const [label, client, path] of [
        ["admin", admin, ownedPath],
        ["staff", staff, riddenPath],
      ]) {
        const { error } = await client.storage.from("documents").upload(path, body(), {
          upsert: true,
          contentType: "text/plain",
        });
        check(`${label} CAN upload a document`, !error, error?.message);
        if (!error) uploaded.push(path);
      }

      {
        const { error } = await admin.storage.from("documents").upload(familyPath, body(), {
          upsert: true,
          contentType: "text/plain",
        });
        check("admin CAN upload into a family folder", !error, error?.message);
        if (!error) uploaded.push(familyPath);
      }

      {
        // Control for every "cannot download" below: the file is really there
        // and is really readable by someone.
        const { data, error } = await admin.storage.from("documents").download(ownedPath);
        check(
          "admin CAN download it — the object exists and is reachable",
          !error && Boolean(data),
          error?.message,
        );
      }

      {
        // THE BUCKET IS PRIVATE — asserted behaviourally, not by reading a
        // flag. `listBuckets()` returns nothing useful over an anon-key
        // session (bucket metadata is service-role territory), and a flag is
        // the wrong thing to test anyway: what matters is that the public URL
        // for a real object, fetched with no session at all, does not serve
        // the file. If the bucket were public, every policy above would still
        // pass while anyone with the link read the document.
        const { data } = admin.storage.from("documents").getPublicUrl(ownedPath);
        const response = await fetch(data.publicUrl, { redirect: "manual" });
        check(
          "the bucket is PRIVATE — the public URL serves nothing without a session",
          !response.ok,
          `public URL returned ${response.status}`,
        );
      }

      console.log("\nthe owning family reads its own scope, and nothing else");
      {
        const { data, error } = await parent.storage.from("documents").download(ownedPath);
        check(
          "owner parent CAN download their own horse's document",
          !error && Boolean(data),
          error?.message,
        );
      }
      {
        const { data, error } = await parent.storage.from("documents").download(familyPath);
        check(
          "owner parent CAN download their own family folder's document",
          !error && Boolean(data),
          error?.message,
        );
      }
      {
        const { data, error } = await parent.storage.from("documents").list(`horse_${owned.id}`);
        check(
          "owner parent CAN list their own horse's folder",
          !error && (data ?? []).some((o) => o.name === "policy-test-owned.txt"),
          error?.message ?? `saw ${data?.length} object(s)`,
        );
      }

      // =======================================================================
      console.log("\n\n═══ documents (Storage) — DENY (adversarial) ═══\n");
      // =======================================================================

      console.log("riding a horse earns nothing here either");
      {
        // Control: they provably reach the horse itself.
        const { data: basics } = await parent.rpc("horses_basics");
        check(
          "control: the parent reaches the ridden horse through basics",
          (basics ?? []).some((h) => h.id === ridden.id),
          "if the horse were invisible the document denial would prove nothing",
        );

        const { data, error } = await parent.storage.from("documents").download(riddenPath);
        check(
          "parent CANNOT download a document for a horse they only ride",
          Boolean(error) || !data,
          "LEAKED the document",
        );

        const { data: listed } = await parent.storage.from("documents").list(`horse_${ridden.id}`);
        check(
          "…and CANNOT list that horse's folder",
          (listed ?? []).length === 0,
          `LEAKED ${listed?.length} object name(s)`,
        );
      }

      console.log("\nand neither family reaches the other's — both directions");
      {
        // Control: parent2 really can read its own horse's folder.
        const { data: own, error: ownError } = await parent2.storage
          .from("documents")
          .download(riddenPath);
        check(
          "control: the other family CAN download its own horse's document",
          !ownError && Boolean(own),
          ownError?.message,
        );

        const { data, error } = await parent2.storage.from("documents").download(ownedPath);
        check(
          "the other family CANNOT download the first family's horse document",
          Boolean(error) || !data,
          "LEAKED across families",
        );

        const { data: fam } = await parent2.storage.from("documents").download(familyPath);
        check(
          "the other family CANNOT download the first family's folder",
          !fam,
          "LEAKED a family folder",
        );
      }

      console.log("\nfamilies never write to the vault");
      {
        const { error } = await parent.storage
          .from("documents")
          .upload(`horse_${owned.id}/parent-upload.txt`, body(), { contentType: "text/plain" });
        check(
          "parent CANNOT upload, even for the horse they own",
          Boolean(error),
          "a family wrote to the legal vault",
        );
      }
      {
        const { error } = await parent.storage.from("documents").remove([ownedPath]);
        const { data: stillThere } = await admin.storage.from("documents").download(ownedPath);
        check(
          "parent CANNOT delete their own horse's document",
          Boolean(error) || Boolean(stillThere),
          "the document was removed by a family",
        );
        check("…and the document survives", Boolean(stillThere));
      }

      console.log("\nanon");
      {
        const { data, error } = await anon.storage.from("documents").download(ownedPath);
        check("anon CANNOT download from the vault", Boolean(error) || !data, "LEAKED to anon");
      }
      {
        const { data } = await anon.storage.from("documents").list(`horse_${owned.id}`);
        check("anon CANNOT list the vault", (data ?? []).length === 0, `saw ${data?.length}`);
      }

      // Clean up. Staff and admin both hold delete, so this also exercises it.
      {
        const { error } = await staff.storage.from("documents").remove(uploaded);
        check("staff CAN delete a document — the barn owns the vault", !error, error?.message);
      }
    }
  }

  // ===========================================================================
  // onboarding forms (Phase 2, slice 4)
  //
  // The property under test is that a SIGNATURE MEANS SOMETHING. Three ways it
  // could be worthless, each asserted:
  //
  //   * a family marks a form complete without signing it
  //   * a family edits a form after signing it
  //   * a family answers, or reads, another family's form
  //
  // The row policy decides which rows; the trigger decides which changes. Both
  // are exercised, and every deny is preceded by the matching allow so a
  // refusal cannot be confused with an unreachable row.
  // ===========================================================================
  {
    const formFx = fixtures.forms ?? {};
    const templates = formFx.templates ?? {};
    const submissions = formFx.submissions ?? {};
    const haveForms = Boolean(
      templates.waiver?.id && submissions.mainWaiver?.id && submissions.controlWaiver?.id && parent2,
    );

    if (!haveForms) {
      console.log("\n\n═══ onboarding forms — SKIPPED ═══");
      console.log("  Migration 0013 is not applied yet, or seed-output.json predates the form");
      console.log("  fixtures. Apply supabase/migrations/20260729000200_onboarding_forms.sql,");
      console.log("  re-seed, re-run.");
      skipped += 1;
    } else {
      const mine = submissions.mainWaiver;
      const theirs = submissions.controlWaiver;

      console.log("\n\n═══ onboarding forms — ALLOW ═══\n");

      {
        const { data, error } = await parent
          .from("form_templates")
          .select("id, name, schema")
          .eq("id", templates.waiver.id)
          .maybeSingle();
        check(
          "parent can read the template they have to fill in",
          !error && data?.id === templates.waiver.id,
          error?.message,
        );
        check(
          "…including its field definitions, or there is nothing to render",
          Array.isArray(data?.schema) && data.schema.length > 0,
          JSON.stringify(data?.schema ?? null),
        );
      }

      {
        const { data, error } = await parent
          .from("form_submissions")
          .select("id, status")
          .eq("id", mine.id)
          .maybeSingle();
        check(
          "parent sees their own pending submission",
          !error && data?.id === mine.id,
          error?.message,
        );
        check("…and it starts pending", data?.status === "pending", `status ${data?.status}`);
      }

      {
        // Filling in answers without signing: allowed, stays pending.
        const { error } = await parent
          .from("form_submissions")
          .update({ data: { emergency_contact: "A Person", emergency_phone: "555-0111" } })
          .eq("id", mine.id);
        check("parent CAN save answers without signing", !error, error?.message);

        const { data } = await parent
          .from("form_submissions")
          .select("status, signed_at, data")
          .eq("id", mine.id)
          .maybeSingle();
        check("…it is still pending", data?.status === "pending", `status ${data?.status}`);
        check("…with no signature recorded", data?.signed_at === null, `signed_at ${data?.signed_at}`);
        check(
          "…and the answers were stored",
          data?.data?.emergency_contact === "A Person",
          JSON.stringify(data?.data),
        );
      }

      {
        // Signing it.
        const { error } = await parent
          .from("form_submissions")
          .update({ status: "complete", signed_name: "A Parent" })
          .eq("id", mine.id);
        check("parent CAN sign their own form", !error, error?.message);

        const { data } = await parent
          .from("form_submissions")
          .select("status, signed_name, signed_at")
          .eq("id", mine.id)
          .maybeSingle();
        check("…it is complete", data?.status === "complete", `status ${data?.status}`);
        check("…the signed name is recorded", data?.signed_name === "A Parent", data?.signed_name);
        check(
          "…and signed_at was set BY THE DATABASE, not sent by the client",
          Boolean(data?.signed_at),
          "no signing timestamp",
        );
      }

      {
        const { data, error } = await admin.from("form_submissions").select("id, family_id");
        const ids = new Set((data ?? []).map((s) => s.id));
        check(
          "admin reads every family's submissions",
          !error && ids.has(mine.id) && ids.has(theirs.id),
          error?.message ?? `saw ${ids.size}`,
        );
      }

      {
        const { data, error } = await admin.rpc("ensure_family_onboarding", {
          family: fixtures.familyId,
        });
        check("admin CAN materialise a family's onboarding checklist", !error, error?.message);
        // Idempotent: everything already exists from the seed, so a second run
        // adds nothing. Asserted rather than assumed — this function will be
        // re-run every time the barn adds a template.
        const { data: again } = await admin.rpc("ensure_family_onboarding", {
          family: fixtures.familyId,
        });
        check(
          "…and running it again creates nothing",
          again === 0,
          `created ${again} on the second call (first: ${data})`,
        );
      }

      // =======================================================================
      console.log("\n\n═══ onboarding forms — DENY (adversarial) ═══\n");
      // =======================================================================

      console.log("a signature cannot be faked, skipped, or edited away");
      {
        // Control: the row is signed and complete (asserted above), and the
        // parent can still SEE it — so a refusal is about the change, not the
        // row being gone.
        const { data: visible } = await parent
          .from("form_submissions")
          .select("id")
          .eq("id", mine.id);
        check(
          "control: the parent can still see their signed form",
          (visible?.length ?? 0) === 1,
          "the row vanished, which would make the next assertions vacuous",
        );

        const mode = await refusalMode(
          parent
            .from("form_submissions")
            .update({ data: { emergency_contact: "Changed After Signing" } })
            .eq("id", mine.id)
            .select(),
        );
        check("parent CANNOT edit a form after signing it", !mode.startsWith("ALLOWED"), mode);

        const { data } = await parent
          .from("form_submissions")
          .select("data")
          .eq("id", mine.id)
          .maybeSingle();
        check(
          "…and the signed answers are unchanged",
          data?.data?.emergency_contact === "A Person",
          JSON.stringify(data?.data),
        );
      }

      {
        // The unsigned rider form is the vehicle for the "complete without a
        // signature" attempt, since the waiver is already signed.
        const riderSubmission = submissions.mainRider;
        if (riderSubmission?.id) {
          const mode = await refusalMode(
            parent
              .from("form_submissions")
              .update({ status: "complete" })
              .eq("id", riderSubmission.id)
              .select(),
          );
          check(
            "parent CANNOT mark a form complete without signing it",
            !mode.startsWith("ALLOWED"),
            mode,
          );

          const { data } = await parent
            .from("form_submissions")
            .select("status")
            .eq("id", riderSubmission.id)
            .maybeSingle();
          check(
            "…and it is still pending",
            data?.status === "pending",
            `status is now ${data?.status}`,
          );

          const blankMode = await refusalMode(
            parent
              .from("form_submissions")
              .update({ status: "complete", signed_name: "   " })
              .eq("id", riderSubmission.id)
              .select(),
          );
          check(
            "parent CANNOT sign with whitespace for a name",
            !blankMode.startsWith("ALLOWED"),
            blankMode,
          );
        }
      }

      console.log("\nand a family cannot reach another family's forms");
      {
        // Control: the other family's form provably exists and its own owner
        // provably reaches it.
        const { data: control } = await parent2
          .from("form_submissions")
          .select("id")
          .eq("id", theirs.id);
        check(
          "control: the other family reaches its own submission",
          (control?.length ?? 0) === 1,
          `saw ${control?.length}`,
        );

        await assertCannotSee(
          "parent CANNOT see another family's submission",
          parent,
          "form_submissions",
          theirs.id,
        );
        await assertCannotSee(
          "the other family CANNOT see this family's submission",
          parent2,
          "form_submissions",
          mine.id,
        );

        const mode = await refusalMode(
          parent
            .from("form_submissions")
            .update({ status: "complete", signed_name: "Not Their Name" })
            .eq("id", theirs.id)
            .select(),
        );
        check("parent CANNOT sign another family's form", !mode.startsWith("ALLOWED"), mode);

        const { data: after } = await admin
          .from("form_submissions")
          .select("status")
          .eq("id", theirs.id)
          .maybeSingle();
        check(
          "…and it is still pending when admin re-reads it",
          after?.status === "pending",
          `status ${after?.status}`,
        );
      }

      {
        // Moving a form to another family would be a way to read it.
        const riderSubmission = submissions.mainRider;
        if (riderSubmission?.id) {
          const mode = await refusalMode(
            parent
              .from("form_submissions")
              .update({ family_id: controlFamilyId })
              .eq("id", riderSubmission.id)
              .select(),
          );
          check(
            "parent CANNOT move their form to another family",
            !mode.startsWith("ALLOWED"),
            mode,
          );
        }
      }

      {
        const mode = await refusalMode(
          parent
            .from("form_submissions")
            .insert({ template_id: templates.waiver.id, family_id: controlFamilyId })
            .select(),
        );
        check("parent CANNOT create a submission for another family", !mode.startsWith("ALLOWED"), mode);
      }

      {
        const mode = await refusalMode(
          parent.from("form_submissions").delete().eq("id", mine.id).select(),
        );
        check("parent CANNOT delete a signed form", !mode.startsWith("ALLOWED"), mode);

        const { data } = await admin.from("form_submissions").select("id").eq("id", mine.id);
        check("…and it survives", (data?.length ?? 0) === 1);
      }

      console.log("\nstaff see nothing here; parents cannot author templates");
      {
        const { ids } = await visibleIds(staff, "form_submissions");
        check("staff sees 0 form submissions", ids.length === 0, `saw ${ids.length}`);
        const { ids: templateIds } = await visibleIds(staff, "form_templates");
        check("staff sees 0 form templates", templateIds.length === 0, `saw ${templateIds.length}`);
      }
      {
        const mode = await refusalMode(
          parent
            .from("form_templates")
            .insert({ name: "Parent-authored template", applies_to: "family" })
            .select(),
        );
        check("parent CANNOT create a template", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const mode = await refusalMode(
          parent
            .from("form_templates")
            .update({ required: false })
            .eq("id", templates.waiver.id)
            .select(),
        );
        check("parent CANNOT make a required form optional", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const { error } = await parent.rpc("ensure_family_onboarding", {
          family: fixtures.familyId,
        });
        check(
          "parent CANNOT run the onboarding materialiser — refused by the function",
          Boolean(error) && !blockedAtTheDoor(error),
          error ? `blocked at the door: ${error.code}` : "it ran for a parent",
        );
      }
      {
        for (const table of ["form_templates", "form_submissions"]) {
          const { ids } = await visibleIds(anon, table);
          check(`anon sees 0 rows in ${table}`, ids.length === 0, `saw ${ids.length}`);
        }
      }

      console.log("\nadmin — the control proving the write rules are not simply broken");
      {
        const { error } = await admin
          .from("form_submissions")
          .update({ data: { emergency_contact: "Corrected By The Barn" } })
          .eq("id", mine.id);
        check("admin CAN correct a signed form", !error, error?.message);
      }

      // --- restore the fixture ------------------------------------------------
      //
      // This section SIGNS a submission, which is a one-way door for the family
      // that owns it — that is the whole point of the table. Without putting it
      // back, the second run of the suite would find an already-complete form
      // and "parent CAN sign their own form" would go red for a reason that has
      // nothing to do with a policy.
      //
      // Admin is the right hand to do it: a signed form being un-signed is
      // exactly the barn-only correction path, so this exercises it rather than
      // working around it. The suite must pass twice with no re-seed, and this
      // is what makes that true here.
      {
        const { error } = await admin
          .from("form_submissions")
          .update({ status: "pending", signed_name: null, signed_at: null, data: {} })
          .eq("id", mine.id);
        check(
          "the signed fixture is reset for the next run — admin can un-sign",
          !error,
          error?.message,
        );

        const { data } = await admin
          .from("form_submissions")
          .select("status, signed_at")
          .eq("id", mine.id)
          .maybeSingle();
        check(
          "…and it really is pending again",
          data?.status === "pending" && data?.signed_at === null,
          `status ${data?.status}, signed_at ${data?.signed_at}`,
        );
      }
    }
  }

  // ===========================================================================
  // events + ical_tokens (Phase 2, slice 5)
  //
  // Two separate properties:
  //
  //   events      — a staff-only entry must never reach a family. Ordinary RLS.
  //   ical_tokens — the token is a BEARER CREDENTIAL. Anyone holding it reads
  //                 that person's calendar with no session, so "only its owner
  //                 can read it" includes the admin. That is the unusual rule
  //                 here and it gets the most assertions.
  // ===========================================================================
  {
    const eventFx = fixtures.events ?? {};
    const haveEvents = Boolean(eventFx.public?.id && eventFx.staffOnly?.id && parent2);

    if (!haveEvents) {
      console.log("\n\n═══ events + iCal — SKIPPED ═══");
      console.log("  Migration 0014 is not applied yet, or seed-output.json predates the event");
      console.log("  fixtures. Apply supabase/migrations/20260729000300_events_ical.sql,");
      console.log("  re-seed, re-run.");
      skipped += 1;
    } else {
      const publicEvent = eventFx.public;
      const staffEvent = eventFx.staffOnly;

      console.log("\n\n═══ events + iCal — ALLOW ═══\n");

      for (const [label, client] of [
        ["admin", admin],
        ["staff", staff],
      ]) {
        const { data, error } = await client
          .from("events")
          .select("id, title, visibility")
          .in("id", [publicEvent.id, staffEvent.id]);
        check(
          `${label} sees both the public and the staff-only event`,
          !error && (data?.length ?? 0) === 2,
          error?.message ?? `saw ${data?.length}`,
        );
      }

      {
        const { data, error } = await parent
          .from("events")
          .select("id, title, description")
          .eq("id", publicEvent.id)
          .maybeSingle();
        check(
          "parent sees the barn-wide event",
          !error && data?.id === publicEvent.id,
          error?.message,
        );
        check(
          "…with its details, which is what makes the calendar worth subscribing to",
          Boolean(data?.title && data?.description),
          JSON.stringify(data ?? null),
        );
      }

      console.log("\ncalendar tokens");
      let parentToken = null;
      {
        // Always attempted, never conditionally: a check that only runs on some
        // runs makes the suite total move between them, which reads like a
        // flake. A second attempt hits the unique constraint on profile_id,
        // which is itself the right answer — one token per person.
        const { error: mintError } = await parent
          .from("ical_tokens")
          .insert({ profile_id: users.parent.profileId })
          .select()
          .single();
        check(
          "parent CAN mint their own calendar token, and only one",
          !mintError || mintError.code === "23505",
          mintError ? `${mintError.code}: ${mintError.message}` : "",
        );

        const { data: row } = await parent
          .from("ical_tokens")
          .select("*")
          .eq("profile_id", users.parent.profileId)
          .maybeSingle();
        parentToken = row;

        check("the token exists", Boolean(parentToken?.token), "no token row");
        check(
          "…and it is a server-generated uuid, not something the client chose",
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            parentToken?.token ?? "",
          ),
          `token is ${parentToken?.token}`,
        );
      }

      {
        // Rotation: ask for a new one, get one, and it is different.
        const before = parentToken.token;
        const { data, error } = await parent
          .from("ical_tokens")
          .update({ token: "00000000-0000-0000-0000-000000000000" })
          .eq("profile_id", users.parent.profileId)
          .select()
          .single();

        check("parent CAN rotate their own token", !error, error?.message);
        check(
          "…the chosen value is IGNORED — the database mints the replacement",
          data?.token !== "00000000-0000-0000-0000-000000000000",
          `token became ${data?.token}`,
        );
        check("…and it really changed", data?.token !== before, "rotation was a no-op");
        check("…and the rotation is timestamped", Boolean(data?.rotated_at));
        parentToken = data;
      }

      // =======================================================================
      console.log("\n\n═══ events + iCal — DENY (adversarial) ═══\n");
      // =======================================================================

      console.log("a staff-only event never reaches a family");
      {
        // Control: it exists and staff really do see it (asserted above).
        await assertCannotSee(
          "parent CANNOT see the staff-only event",
          parent,
          "events",
          staffEvent.id,
        );
        await assertCannotSee(
          "the other family CANNOT see it either",
          parent2,
          "events",
          staffEvent.id,
        );

        const { data } = await parent.from("events").select("id");
        check(
          "the staff-only event is absent from the family's whole event list",
          !(data ?? []).some((e) => e.id === staffEvent.id),
          "it leaked into an unfiltered read",
        );
      }

      console.log("\nfamilies and staff do not author the calendar");
      {
        const mode = await refusalMode(
          parent
            .from("events")
            .insert({ title: "Parent-created event", start_at: new Date().toISOString() })
            .select(),
        );
        check("parent CANNOT create an event", !mode.startsWith("ALLOWED"), mode);
      }
      {
        const mode = await refusalMode(
          parent
            .from("events")
            .update({ title: "Renamed by a parent" })
            .eq("id", publicEvent.id)
            .select(),
        );
        check("parent CANNOT edit an event they can see", !mode.startsWith("ALLOWED"), mode);

        const { data } = await admin
          .from("events")
          .select("title")
          .eq("id", publicEvent.id)
          .maybeSingle();
        check("…and the title is unchanged", data?.title === publicEvent.title, data?.title);
      }
      {
        // Staff hold manage_schedule false by default, so they read the whole
        // calendar and write none of it.
        const mode = await refusalMode(
          staff
            .from("events")
            .update({ title: "Renamed by staff" })
            .eq("id", staffEvent.id)
            .select(),
        );
        check("staff CANNOT edit an event", !mode.startsWith("ALLOWED"), mode);
      }

      console.log("\nthe calendar token is a credential — owner only, admin included");
      {
        // Control: the owner reads their own, and it is really there.
        const { data: own } = await parent
          .from("ical_tokens")
          .select("token")
          .eq("profile_id", users.parent.profileId);
        check(
          "control: the owner reads their own token",
          (own?.length ?? 0) === 1 && Boolean(own[0].token),
          `saw ${own?.length}`,
        );

        // THE UNUSUAL RULE: not even the admin.
        const { data: byAdmin } = await admin.from("ical_tokens").select("token, profile_id");
        check(
          "ADMIN CANNOT read anyone's calendar token",
          (byAdmin ?? []).every((row) => row.profile_id !== users.parent.profileId),
          `admin saw ${byAdmin?.length} token row(s) including the parent's`,
        );

        // "Staff sees zero rows" was the old assertion, and it was wrong: the
        // policy is READ OWN, so a staff member who has ever opened /more has
        // a token of their own and legitimately reads it. That test only
        // passed while the fixture had never used the app, which is an
        // assumption about usage rather than about the policy — it went red
        // the first time anyone browsed as staff.
        //
        // What actually matters is that staff cannot read SOMEONE ELSE'S,
        // which is what the admin assertion above already checks.
        const { data: byStaff } = await staff.from("ical_tokens").select("token, profile_id");
        check(
          "staff CANNOT read anyone ELSE'S calendar token",
          (byStaff ?? []).every((row) => row.profile_id === users.staff.profileId),
          `staff saw ${byStaff?.length} row(s), including one not their own`,
        );
        check(
          "control: staff sees at most their own single row",
          (byStaff ?? []).length <= 1,
          `saw ${byStaff?.length}`,
        );

        const { data: byOther } = await parent2
          .from("ical_tokens")
          .select("token")
          .eq("profile_id", users.parent.profileId);
        check(
          "another family CANNOT read this family's token",
          (byOther?.length ?? 0) === 0,
          `saw ${byOther?.length}`,
        );
      }

      {
        const mode = await refusalMode(
          parent2
            .from("ical_tokens")
            .update({ token: "11111111-1111-1111-1111-111111111111" })
            .eq("profile_id", users.parent.profileId)
            .select(),
        );
        check("another family CANNOT rotate this family's token", !mode.startsWith("ALLOWED"), mode);

        const { data } = await parent
          .from("ical_tokens")
          .select("token")
          .eq("profile_id", users.parent.profileId)
          .maybeSingle();
        check(
          "…and the token is unchanged when its owner re-reads it",
          data?.token === parentToken.token,
          "somebody else's rotation landed",
        );
      }

      {
        const mode = await refusalMode(
          parent2
            .from("ical_tokens")
            .insert({ profile_id: users.parent.profileId })
            .select(),
        );
        check(
          "another family CANNOT mint a token pointed at someone else",
          !mode.startsWith("ALLOWED"),
          mode,
        );
      }

      {
        const { ids } = await visibleIds(anon, "events");
        check("anon sees 0 events", ids.length === 0, `saw ${ids.length}`);
        const { ids: tokenIds } = await visibleIds(anon, "ical_tokens");
        check("anon sees 0 calendar tokens", tokenIds.length === 0, `saw ${tokenIds.length}`);
      }

      console.log("\nadmin — the control proving the write rules are not simply broken");
      {
        const { data, error } = await admin
          .from("events")
          .insert({
            type: "closure",
            title: "Policy Test Closure",
            start_at: new Date().toISOString(),
            visibility: "all",
          })
          .select()
          .single();
        check("admin CAN create an event", !error && Boolean(data), error?.message);

        if (data) {
          const { error: updateError } = await admin
            .from("events")
            .update({ title: "Policy Test Closure (edited)" })
            .eq("id", data.id);
          check("admin CAN edit an event", !updateError, updateError?.message);

          await admin.from("events").delete().eq("id", data.id);
          const { data: gone } = await admin.from("events").select("id").eq("id", data.id);
          check("admin CAN delete an event", (gone?.length ?? 0) === 0);
        }
      }
    }
  }

  // ===========================================================================
  // invites (migration 0017) — the table that can manufacture a login
  //
  // Gated on the TABLE EXISTING rather than on the feature flag, so this runs
  // by itself the moment the migration is applied — no one has to remember to
  // come back and switch a test on.
  //
  // What this section covers is what the DATABASE guarantees: who may read and
  // write the table, that the token is the server's to mint, that the CHECKs
  // refuse an incoherent invite, and that the claim predicate matches exactly
  // one pending row. The claim ROUTE's own logic — never reading the role from
  // the request, refusing an email that already has an account — is not
  // reachable from here; it is exercised end-to-end after the migration is
  // applied, and that is stated in PHASE-2-PROGRESS.md rather than implied.
  // ===========================================================================
  {
    const probe = await admin.from("invites").select("id").limit(1);
    const tableMissing = probe.error?.code === "42P01" || /schema cache/i.test(probe.error?.message ?? "");

    if (tableMissing) {
      console.log("\n\n═══ invites — SKIPPED ═══");
      console.log("  Migration 0017 has not been applied. Apply it and re-run.");
      skipped += 1;
    } else {
      console.log("\n\n═══ invites — ALLOW ═══\n");

      const madeInvites = [];
      // A token the CLIENT chooses. If any of it survives, the guard is broken.
      const CHOSEN = "11111111-1111-1111-1111-111111111111";
      const future = new Date(Date.now() + 7 * 86_400_000).toISOString();

      const { data: created, error: createError } = await admin
        .from("invites")
        .insert({
          role: "staff",
          full_name: "Policy Test Invitee",
          token: CHOSEN,
          expires_at: future,
          manage_horses: true,
        })
        .select()
        .single();

      check("admin CAN create an invite", !createError && Boolean(created), createError?.message);
      if (created) madeInvites.push(created.id);

      check(
        "the token the client chose was NOT stored — the server minted its own",
        created?.token !== CHOSEN,
        `stored ${created?.token}`,
      );
      check(
        "and what it minted is a uuid",
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(created?.token ?? ""),
        `stored ${created?.token}`,
      );
      check(
        "created_by is pinned to the caller, not left to the client",
        created?.created_by === users.admin.profileId,
        `got ${created?.created_by}`,
      );
      check("the invited flags are stored as sent", created?.manage_horses === true);

      // --- regenerate mints again, and still not what was asked for ----------
      const { data: regenerated } = await admin
        .from("invites")
        .update({ token: CHOSEN })
        .eq("id", created?.id ?? "")
        .select()
        .single();

      check(
        "regenerating mints a NEW token, again not the one supplied",
        Boolean(regenerated) &&
          regenerated.token !== CHOSEN &&
          regenerated.token !== created?.token,
        `was ${created?.token}, now ${regenerated?.token}`,
      );

      // --- the claim predicate ------------------------------------------------
      // The exact WHERE the claim route uses. Testing it through the admin
      // session rather than the service role keeps this suite's rule intact:
      // it never uses the service key, because a test that bypasses RLS proves
      // nothing about RLS. The predicate is the same either way.
      const claim = (id) =>
        admin
          .from("invites")
          .update({ accepted_at: new Date().toISOString() })
          .eq("id", id)
          .is("accepted_at", null)
          .is("revoked_at", null)
          .gt("expires_at", new Date().toISOString())
          .select();

      const { data: firstClaim } = await claim(created?.id ?? "");
      check(
        "control: claiming a pending invite matches exactly one row",
        (firstClaim?.length ?? 0) === 1,
        `matched ${firstClaim?.length}`,
      );

      const { data: secondClaim } = await claim(created?.id ?? "");
      check(
        "a SECOND claim on the same invite matches ZERO rows — one token, one account",
        (secondClaim?.length ?? 0) === 0,
        `matched ${secondClaim?.length}`,
      );

      // Revoked and expired are refused by the same predicate.
      //
      // Each is created PENDING and then moved into its state by an UPDATE,
      // not born that way. That is not ceremony: invites_token_guard forces
      // accepted_at and revoked_at to null on INSERT, so an invite cannot be
      // created already-revoked — a fact this test originally got wrong and
      // the suite caught. Revoking is an update, which the guard leaves alone.
      for (const [label, patch] of [
        ["revoked", { revoked_at: new Date().toISOString() }],
        ["expired", { expires_at: new Date(Date.now() - 86_400_000).toISOString() }],
      ]) {
        const { data: made } = await admin
          .from("invites")
          .insert({ role: "staff", full_name: `Policy Test ${label}`, expires_at: future })
          .select()
          .single();
        if (made) madeInvites.push(made.id);

        const { data: moved } = await admin
          .from("invites")
          .update(patch)
          .eq("id", made?.id ?? "")
          .select()
          .single();

        // Prove the setup actually took before trusting the deny below — a
        // deny test whose fixture never reached the state passes for free.
        const field = label === "revoked" ? "revoked_at" : "expires_at";
        check(
          `control: the ${label} fixture really is ${label}`,
          label === "revoked"
            ? Boolean(moved?.revoked_at)
            : new Date(moved?.expires_at ?? 0).getTime() < Date.now(),
          `${field} = ${moved?.[field]}`,
        );

        const { data: attempt } = await claim(made?.id ?? "");
        check(
          `claiming a ${label} invite matches ZERO rows`,
          (attempt?.length ?? 0) === 0,
          `matched ${attempt?.length}`,
        );
      }

      // The guard's own rule, asserted directly rather than left implicit.
      {
        const { data: born } = await admin
          .from("invites")
          .insert({
            role: "staff",
            full_name: "Policy Test Born Pending",
            expires_at: future,
            revoked_at: new Date().toISOString(),
            accepted_at: new Date().toISOString(),
          })
          .select()
          .single();
        if (born) madeInvites.push(born.id);
        check(
          "an invite CANNOT be created already-revoked or already-accepted — it is born pending",
          born?.revoked_at === null && born?.accepted_at === null,
          `revoked_at=${born?.revoked_at}, accepted_at=${born?.accepted_at}`,
        );
      }

      console.log("\n═══ invites — DENY (adversarial) ═══\n");

      // --- the CHECK constraints ---------------------------------------------
      check(
        "an invite CANNOT give a staff member a family — mirrors profiles_family_only_for_parents",
        await writeRefused(
          admin
            .from("invites")
            .insert({
              role: "staff",
              full_name: "Should Not Exist",
              family_id: familyId,
              expires_at: future,
            })
            .select(),
        ),
      );
      check(
        "an invite CANNOT give a parent a manage_* flag — has_permission() would honour it",
        await writeRefused(
          admin
            .from("invites")
            .insert({
              role: "parent",
              full_name: "Should Not Exist",
              family_id: familyId,
              manage_horses: true,
              expires_at: future,
            })
            .select(),
        ),
      );
      check(
        "an invite CANNOT be created with a blank name",
        await writeRefused(
          admin
            .from("invites")
            .insert({ role: "staff", full_name: "   ", expires_at: future })
            .select(),
        ),
      );

      // --- RLS: nobody but an admin -------------------------------------------
      // Reading is the one that matters most: the token is IN the row, so a
      // staff member who could read this table could create an admin account.
      for (const [label, client] of [
        ["staff", staff],
        ["parent", parent],
      ]) {
        const { ids } = await visibleIds(client, "invites");
        check(
          `${label} CANNOT read the invites table — the token is in it`,
          ids.length === 0,
          `saw ${ids.length} invite(s)`,
        );
        check(
          `${label} CANNOT create an invite`,
          await writeRefused(
            client
              .from("invites")
              .insert({ role: "admin", full_name: "Self Promotion", expires_at: future })
              .select(),
          ),
        );
        check(
          `${label} CANNOT revoke an invite`,
          await writeRefused(
            client
              .from("invites")
              .update({ revoked_at: new Date().toISOString() })
              .eq("id", created?.id ?? "")
              .select(),
          ),
        );
        check(
          `${label} CANNOT delete an invite`,
          await writeRefused(client.from("invites").delete().eq("id", created?.id ?? "").select()),
        );
      }

      check(
        "anon CANNOT read the invites table at all",
        (await visibleIds(anon, "invites")).ids.length === 0,
      );

      // --- clean up so the next run starts where this one did ------------------
      //
      // Asserts THIS RUN'S invites are gone, NOT that the table is empty. The
      // empty-table version passed only while the suite was the sole writer;
      // the moment Belle was actually invited through the app it failed, and
      // the only way to make it pass again would have been to delete a real
      // pending invitation. A fixture assertion must never be satisfiable by
      // destroying live data.
      for (const id of madeInvites) {
        await admin.from("invites").delete().eq("id", id);
      }
      const { ids: leftovers } = await visibleIds(admin, "invites");
      const mineLeft = leftovers.filter((id) => madeInvites.includes(id));
      check(
        "the test invites are cleaned up",
        mineLeft.length === 0,
        `${mineLeft.length} of this run's invites left behind`,
      );
    }
  }

  // ===========================================================================
  // training_logs (migration 0020) — the boarder-visible training history
  //
  // Gated on the TABLE EXISTING rather than on a flag, so it runs by itself the
  // moment the migration is applied.
  //
  // The whole point of this section is the OWNS-vs-RIDES line. Training is less
  // sensitive than a medical record, but the visibility question is identical —
  // whose horse is it — and 0020 mirrors care_events verb for verb precisely so
  // that one answer serves both. These assertions are the proof it actually
  // does: a family whose rider merely RIDES a horse must see zero rows.
  // ===========================================================================
  {
    const probe = await admin.from("training_logs").select("id").limit(1);
    const tableMissing =
      probe.error?.code === "42P01" || /schema cache/i.test(probe.error?.message ?? "");

    if (tableMissing) {
      console.log("\n\n═══ training_logs — SKIPPED ═══");
      console.log("  Migration 0020 has not been applied. Apply it and re-run.");
      skipped += 1;
    } else {
      const horseFx = fixtures.horses ?? {};
      const owned = horseFx.owned?.id ?? null;
      const ridden = horseFx.ridden?.id ?? null;

      console.log("\n\n═══ training_logs — ALLOW ═══\n");

      const made = [];
      const mk = async (client, horseId, focus) => {
        const { data, error } = await client
          .from("training_logs")
          .insert({
            horse_id: horseId,
            performed_at: "2026-07-20",
            discipline: "flatwork",
            focus,
            notes: "policy test",
          })
          .select()
          .single();
        if (data) made.push(data.id);
        return { data, error };
      };

      const asAdmin = await mk(admin, owned, "Policy test — admin");
      check("admin CAN log training", !asAdmin.error && Boolean(asAdmin.data), asAdmin.error?.message);

      // The guard trigger: logged_by is pinned to the caller, never sent.
      check(
        "logged_by is pinned to the caller, not left to the client",
        asAdmin.data?.logged_by === users.admin.profileId,
        `got ${asAdmin.data?.logged_by}`,
      );
      check(
        "performed_at is NOT pinned to today — a past training day is the normal case",
        asAdmin.data?.performed_at === "2026-07-20",
        `got ${asAdmin.data?.performed_at}`,
      );

      const asStaff = await mk(staff, owned, "Policy test — staff");
      check("staff CAN log training", !asStaff.error && Boolean(asStaff.data), asStaff.error?.message);
      check(
        "and staff's row is attributed to staff, not to whoever they claimed",
        asStaff.data?.logged_by === users.staff.profileId,
        `got ${asStaff.data?.logged_by}`,
      );

      // A client-chosen logged_by must be overwritten, not obeyed.
      const { data: spoofed } = await staff
        .from("training_logs")
        .insert({
          horse_id: owned,
          performed_at: "2026-07-21",
          discipline: "hacking",
          notes: "policy test spoof",
          logged_by: users.admin.profileId,
        })
        .select()
        .single();
      if (spoofed) made.push(spoofed.id);
      check(
        "a client-supplied logged_by is OVERWRITTEN with the real caller",
        spoofed?.logged_by === users.staff.profileId,
        `stored ${spoofed?.logged_by}`,
      );

      // Control before the deny: the OWNING family can read.
      const { ids: ownerSees } = await visibleIds(parent, "training_logs");
      check(
        "control: the OWNING family CAN read their horse's training",
        ownerSees.length > 0,
        `owner saw ${ownerSees.length}`,
      );

      console.log("\n═══ training_logs — DENY (adversarial) ═══\n");

      // THE LINE THAT MATTERS. Same rule as care_events: owns, never rides.
      const riddenLog = await mk(admin, ridden, "Policy test — ridden horse");
      check("control: a log exists on the RIDDEN horse", Boolean(riddenLog.data));

      const { data: riddenSeen } = await parent
        .from("training_logs")
        .select("id")
        .eq("horse_id", ridden);
      check(
        "a family whose rider merely RIDES a horse sees NONE of its training",
        (riddenSeen?.length ?? 0) === 0,
        `saw ${riddenSeen?.length} — family_owns_horse has become family_rides_horse`,
      );

      if (parent2) {
        // NOT "parent2 sees zero rows". The fixture's `ridden` horse is OWNED
        // BY THE CONTROL FAMILY — that is how it is a horse the test family's
        // rider rides without owning — so parent2 reading a log on it is the
        // policy working, not failing. The real question is whether they can
        // reach the horse that belongs to the OTHER family.
        const { data: otherFamily } = await parent2
          .from("training_logs")
          .select("id")
          .eq("horse_id", owned);
        check(
          "another family sees NONE of this family's OWN horse's training",
          (otherFamily?.length ?? 0) === 0,
          `saw ${otherFamily?.length}`,
        );

        // Control, so the deny above cannot pass by parent2 simply seeing
        // nothing at all: they must still read their own horse's training.
        const { data: ownHorse } = await parent2
          .from("training_logs")
          .select("id")
          .eq("horse_id", ridden);
        check(
          "control: that family DOES read the training on the horse they own",
          (ownHorse?.length ?? 0) > 0,
          `saw ${ownHorse?.length}`,
        );
      }

      check(
        "a parent CANNOT log training",
        await writeRefused(
          parent
            .from("training_logs")
            .insert({ horse_id: owned, performed_at: "2026-07-22", discipline: "jumping" })
            .select(),
        ),
      );

      // Append-only for staff: they log, the barn corrects.
      check(
        "staff CANNOT edit a training log — the barn corrects, not the writer",
        await writeRefused(
          staff
            .from("training_logs")
            .update({ notes: "rewritten" })
            .eq("id", asStaff.data?.id ?? "")
            .select(),
        ),
      );
      check(
        "staff CANNOT delete a training log",
        await writeRefused(
          staff.from("training_logs").delete().eq("id", asStaff.data?.id ?? "").select(),
        ),
      );

      check(
        "anon sees no training at all",
        (await visibleIds(anon, "training_logs")).ids.length === 0,
      );

      // Clean up so the next run starts where this one did.
      //
      // NOT "the table is empty". Demo data lives in this table too, and it is
      // supposed to — the assertion is that none of the rows THIS SECTION made
      // survive, which is the only thing the section is responsible for. The
      // empty-table version passed only until `npm run demo:seed` had ever
      // been run, which is the third time that shape of assumption has bitten
      // in this suite (see also the ical-token and parent2 cases).
      for (const id of made) await admin.from("training_logs").delete().eq("id", id);
      const { ids: remaining } = await visibleIds(admin, "training_logs");
      const survivors = made.filter((id) => remaining.includes(id));
      check(
        "the test training logs are cleaned up",
        survivors.length === 0,
        `${survivors.length} of this section's ${made.length} rows survived`,
      );
    }
  }

  // ===========================================================================
  // STANDING GUARD — a parent row can never carry a permission flag (0018)
  //
  // public.has_permission() short-circuits to true for admin and otherwise
  // reads the flag column WITHOUT checking the role is staff, so a parent
  // carrying manage_horses would genuinely hold barn-wide write access. That
  // was verified live before the constraint existed: with the flag off the
  // parent's insert into `horses` was refused, with it on the insert LANDED.
  // Migration 0018 makes the combination impossible in the data.
  //
  // POSITIVE CONTROL FIRST: a STAFF profile must still be able to hold the
  // flag. A constraint that refused every flag would pass the deny case below
  // and look correct while breaking the feature the flags exist for.
  //
  // Every change is reverted before the section ends.
  // ===========================================================================
  console.log("\n\n═══ STANDING GUARD — a parent row carries no permission flag ═══\n");
  {
    const staffProfileId = users.staff.profileId;
    const parentProfileId = users.parent.profileId;

    const flagsOf = async (id) => {
      const { data } = await admin
        .from("profiles")
        .select("role, manage_shows, manage_schedule, manage_horses")
        .eq("id", id)
        .single();
      return data;
    };

    // --- CONTROL: staff MAY hold a flag -------------------------------------
    const { error: staffGrant } = await admin
      .from("profiles")
      .update({ manage_horses: true })
      .eq("id", staffProfileId);
    check(
      "control: a STAFF profile CAN be given manage_horses — the flags still work",
      !staffGrant,
      staffGrant?.message,
    );
    check("control: and it really stored", (await flagsOf(staffProfileId))?.manage_horses === true);

    // --- DENY: a parent may NOT ---------------------------------------------
    const { error: parentGrant } = await admin
      .from("profiles")
      .update({ manage_horses: true })
      .eq("id", parentProfileId);
    check(
      "an admin CANNOT give a PARENT manage_horses — has_permission() would honour it",
      Boolean(parentGrant),
      parentGrant ? "" : "the update was accepted — a parent now holds barn-wide write access",
    );
    check(
      "the refusal is the 23514 check violation, not an incidental failure",
      parentGrant?.code === "23514",
      `got ${parentGrant?.code}: ${parentGrant?.message}`,
    );
    check(
      "and the parent's flag is still false",
      (await flagsOf(parentProfileId))?.manage_horses === false,
    );

    // --- DENY: nor by demoting a flagged staff member into a parent ---------
    // The lingering-flag path. Changing the role alone leaves the flags behind
    // on a row where they now grant real access, so the database refuses it.
    const { error: demote } = await admin
      .from("profiles")
      .update({ role: "parent" })
      .eq("id", staffProfileId);
    check(
      "demoting a FLAGGED staff member to parent is REFUSED — the flags cannot linger",
      Boolean(demote),
      demote ? "" : "accepted — the flags survived onto a parent row",
    );

    // --- CONTROL: clearing the flags in the same statement IS allowed --------
    // This is exactly what updatePersonRole() does, and the reason it has to.
    const { error: demoteClean } = await admin
      .from("profiles")
      .update({ role: "parent", manage_horses: false, family_id: null })
      .eq("id", staffProfileId);
    check(
      "control: demoting WITH the flags cleared in the same statement succeeds — the hand-over path is open",
      !demoteClean,
      demoteClean?.message,
    );

    // --- Restore --------------------------------------------------------------
    await admin.from("profiles").update({ role: "staff" }).eq("id", staffProfileId);
    const restored = await flagsOf(staffProfileId);
    const parentRestored = await flagsOf(parentProfileId);
    check(
      "the fixtures are restored — staff is staff with no flags, parent is clean",
      restored?.role === "staff" &&
        restored?.manage_horses === false &&
        parentRestored?.role === "parent" &&
        parentRestored?.manage_horses === false,
      `staff=${restored?.role}/${restored?.manage_horses}, parent=${parentRestored?.role}/${parentRestored?.manage_horses}`,
    );
  }

  // ===========================================================================
  // STANDING GUARD — the barn always has at least one admin (migration 0016)
  //
  // The Team panel's server action already refuses to demote the last admin,
  // but that is a read-then-write: two admins demoting each other in the same
  // instant could both pass. Migration 0016 moves the rule into a trigger,
  // which is the one place a race cannot slip through.
  //
  // WHY THIS ONE SECTION USES A DIRECT CONNECTION. Everything else in this file
  // goes through the anon key with a real session, because a test that bypasses
  // RLS proves nothing about RLS. This section is the exception, deliberately:
  // the subject is a TRIGGER, which fires on every write no matter who
  // connects, so the connection is irrelevant to what is being proven. What the
  // trigger DOES need is a state no shared database can be assumed to be in —
  // exactly one admin — and a transaction to undo it.
  //
  // The old version simply asserted the barn had one admin and mutated the
  // fixtures in place. That held only while the seed was the only thing in the
  // database. The moment a real permanent admin existed, "the last admin" was
  // no longer last: the demotion SUCCEEDED, the admin fixture was left demoted,
  // and every admin assertion after this point failed for reasons that had
  // nothing to do with them. So the state is now built here and thrown away.
  //
  // Everything happens inside BEGIN … ROLLBACK. Real accounts — David's
  // permanent admin included — are demoted only inside that transaction and
  // are never actually written. The final assertion re-reads every profile
  // after the rollback and proves the table is byte-for-byte what it was.
  //
  // The assertion COUNT is fixed at ten regardless of how many real admins
  // exist: the stand-down is a single statement, not one assertion per admin,
  // and every check is emitted after the transaction closes so a mid-way
  // failure cannot make the suite's totals drift between runs.
  // ===========================================================================
  console.log("\n\n═══ STANDING GUARD — the barn always has at least one admin ═══\n");
  {
    const adminProfileId = users.admin.profileId;
    const staffProfileId = users.staff.profileId;

    const db = new pg.Client({
      connectionString: DB_URL,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 15000,
    });
    await db.connect();

    /** Every profile's id and role, ordered — the before/after fingerprint. */
    const snapshot = async () =>
      (await db.query("select id, role from public.profiles order by id")).rows;
    const adminIds = async () =>
      (await db.query("select id from public.profiles where role = 'admin' order by id")).rows.map(
        (r) => r.id,
      );

    /** Run a statement expected to FAIL, without poisoning the transaction. */
    const attempt = async (name, sql, params) => {
      await db.query(`savepoint ${name}`);
      try {
        await db.query(sql, params);
        await db.query(`rollback to savepoint ${name}`);
        return null; // no error — the write was accepted
      } catch (error) {
        await db.query(`rollback to savepoint ${name}`);
        return error;
      }
    };

    const before = await snapshot();

    // Defaults chosen so that if anything below throws unexpectedly, each
    // assertion fails rather than silently vanishing from the totals.
    const r = {
      soleAdmin: null,
      promoted: null,
      twoAdmins: null,
      demoteTwoError: "did not run",
      oneLeft: null,
      lastDemote: null,
      lastDelete: null,
      unexpected: null,
    };

    try {
      await db.query("begin");

      // --- build the state this guard needs, transiently -------------------
      // Promote the fixture first so an admin is standing at every instant,
      // THEN stand every other admin down. Done in the other order the last
      // demotion would trip the very trigger under test.
      await db.query("update public.profiles set role = 'admin' where id = $1", [adminProfileId]);
      await db.query(
        "update public.profiles set role = 'staff' where role = 'admin' and id <> $1",
        [adminProfileId],
      );
      const sole = await adminIds();
      r.soleAdmin = sole.length === 1 && sole[0] === adminProfileId ? true : sole;

      // --- CONTROL 1: promoting a second admin is allowed ------------------
      await db.query("update public.profiles set role = 'admin' where id = $1", [staffProfileId]);
      r.promoted = true;
      r.twoAdmins = (await adminIds()).length;

      // --- CONTROL 2: demoting one of TWO admins is allowed ----------------
      // The assertion that proves the trigger discriminates rather than
      // refusing every demotion outright.
      try {
        await db.query("update public.profiles set role = 'staff' where id = $1", [staffProfileId]);
        r.demoteTwoError = null;
      } catch (error) {
        r.demoteTwoError = error.message;
      }
      r.oneLeft = (await adminIds()).length;

      // --- DENY: the last admin cannot be demoted --------------------------
      r.lastDemote = await attempt(
        "s_demote",
        "update public.profiles set role = 'staff' where id = $1",
        [adminProfileId],
      );

      // --- DENY: the last admin cannot be deleted --------------------------
      // A separate branch in the trigger. Deleting the row leaves zero admins
      // just as surely as demoting it.
      r.lastDelete = await attempt("s_delete", "delete from public.profiles where id = $1", [
        adminProfileId,
      ]);
    } catch (error) {
      r.unexpected = error.message;
    } finally {
      // Unconditional. Nothing above is allowed to survive this line.
      await db.query("rollback").catch(() => {});
    }

    const after = await snapshot();
    await db.end();

    const same =
      before.length === after.length &&
      before.every((row, i) => row.id === after[i].id && row.role === after[i].role);

    check(
      "setup: inside the transaction the fixture is the only admin",
      r.soleAdmin === true,
      r.unexpected ?? `admins: ${JSON.stringify(r.soleAdmin)}`,
    );
    check("control: the staff fixture CAN be promoted to admin", r.promoted === true, r.unexpected);
    check("control: there are now two admins", r.twoAdmins === 2, `got ${r.twoAdmins}`);
    check(
      "control: demoting one of two admins SUCCEEDS — the trigger is not a blanket refusal",
      r.demoteTwoError === null,
      r.demoteTwoError ?? undefined,
    );
    check("control: one admin is left", r.oneLeft === 1, `got ${r.oneLeft}`);
    check(
      "demoting the LAST admin is REFUSED",
      Boolean(r.lastDemote),
      r.lastDemote ? "" : "the update was accepted — the barn would have zero admins",
    );
    check(
      "the refusal is the 23514 check violation, not an incidental failure",
      r.lastDemote?.code === "23514",
      `got ${r.lastDemote?.code}: ${r.lastDemote?.message}`,
    );
    check(
      "deleting the LAST admin is REFUSED",
      Boolean(r.lastDelete),
      r.lastDelete ? "" : "the delete was accepted — the barn would have zero admins",
    );
    check(
      "that refusal is 23514 too",
      r.lastDelete?.code === "23514",
      `got ${r.lastDelete?.code}: ${r.lastDelete?.message}`,
    );
    // The one that makes all of the above safe to run against a live barn.
    check(
      "the ROLLBACK left every real account exactly as it was",
      same,
      `${before.filter((x) => x.role === "admin").length} admin(s) before, ` +
        `${after.filter((x) => x.role === "admin").length} after`,
    );
  }

  // ===========================================================================
  // BARN OPS (migration 0022) — supplies, water, blanketing, turnout, maintenance
  //
  // Gated on the TABLES EXISTING rather than on a feature flag, so this runs by
  // itself the moment 0022 is applied and stays quiet before that.
  //
  // EVERY ROW HERE IS THIS SECTION'S OWN, created through the admin/staff
  // client under RLS — no service role, and no rolled-back transaction, because
  // nothing here touches a row anyone else depends on. The cleanup at the end
  // asserts THIS SECTION'S rows are gone, never that a table is empty: the
  // demo seed puts real supplies and troughs in these tables, and an
  // empty-table assertion would only be satisfiable by deleting them.
  //
  // THE OWNS-VS-RIDES LINE IS THE POINT of the blanket/turnout cases. The
  // fixture `owned` horse belongs to PARENT's family; the `ridden` horse is
  // ridden by parent's rider but OWNED BY PARENT2's family. So parent reading
  // `owned` must succeed and parent reading `ridden` must fail — same boundary
  // care_events draws, and the reason those policies use family_owns_horse
  // rather than family_rides_horse.
  // ===========================================================================
  {
    const probe = await admin.from("supply_items").select("id").limit(1);
    const haveBarnOps = !/does not exist|schema cache/i.test(probe.error?.message ?? "");

    if (!haveBarnOps) {
      console.log("\n\n═══ barn ops — SKIPPED ═══");
      console.log("  Migration 0022 is not applied yet. Apply");
      console.log("  supabase/migrations/20260817000100_barn_ops.sql and re-run.");
      skipped += 1;
    } else {
      console.log("\n\n═══ barn ops — supplies, water, plans, maintenance ═══\n");

      const parentFamily = fixtures.users.parent.familyId;
      const parent2Family = fixtures.users.parent2?.familyId ?? null;
      const ownedHorse = fixtures.horses?.owned?.id ?? null;
      const riddenHorse = fixtures.horses?.ridden?.id ?? null;

      const TAG = "[policytest]";
      const mine = { supplies: [], water: [], maintenance: [] };

      /* --- supply_items ---------------------------------------------------- */

      // CONTROL FIRST: the write has to be possible at all, or every deny
      // below passes for the wrong reason.
      const { data: boarderItem, error: boarderErr } = await staff
        .from("supply_items")
        .insert({
          name: `${TAG} boarder feed`,
          scope: "boarder",
          family_id: parentFamily,
          status: "needed",
        })
        .select("id")
        .single();
      check(
        "control: staff CAN add a boarder supply item",
        !boarderErr && Boolean(boarderItem?.id),
        boarderErr?.message,
      );
      if (boarderItem?.id) mine.supplies.push(boarderItem.id);

      const { data: barnItem, error: barnErr } = await staff
        .from("supply_items")
        .insert({ name: `${TAG} barn stock`, scope: "barn", status: "needed" })
        .select("id")
        .single();
      check(
        "control: staff CAN add a barn-scoped supply item",
        !barnErr && Boolean(barnItem?.id),
        barnErr?.message,
      );
      if (barnItem?.id) mine.supplies.push(barnItem.id);

      const parentSupplies = await visibleIds(parent, "supply_items");
      check(
        "control: the addressed family CAN read their own boarder item",
        parentSupplies.ids.includes(boarderItem?.id),
        parentSupplies.error ?? "not visible to the family it is for",
      );
      check(
        "a parent CANNOT read a barn-scoped supply item",
        !parentSupplies.ids.includes(barnItem?.id),
        "Crouse stock was visible to a family",
      );

      if (parent2) {
        const other = await visibleIds(parent2, "supply_items");
        check(
          "a parent CANNOT read another family's boarder item",
          !other.ids.includes(boarderItem?.id),
          "one family saw another family's supply request",
        );
      }

      const adminSupplies = await visibleIds(admin, "supply_items");
      check(
        "control: admin reads both scopes",
        adminSupplies.ids.includes(boarderItem?.id) && adminSupplies.ids.includes(barnItem?.id),
        "admin could not see both items",
      );

      /* --- water_sources --------------------------------------------------- */

      const { data: trough, error: troughErr } = await admin
        .from("water_sources")
        .insert({ name: `${TAG} trough`, location: "Test field", reminder_interval_days: 2 })
        .select("id")
        .single();
      check(
        "control: admin CAN add a water source",
        !troughErr && Boolean(trough?.id),
        troughErr?.message,
      );
      if (trough?.id) mine.water.push(trough.id);

      const staffWater = await visibleIds(staff, "water_sources");
      check(
        "control: staff CAN read water sources",
        staffWater.ids.includes(trough?.id),
        staffWater.error ?? "staff could not see the trough",
      );

      const { error: checkedErr, data: checkedRows } = await staff
        .from("water_sources")
        .update({ last_checked_at: new Date().toISOString() })
        .eq("id", trough?.id ?? "00000000-0000-0000-0000-000000000000")
        .select("id");
      check(
        "control: staff CAN record a check",
        !checkedErr && (checkedRows?.length ?? 0) === 1,
        checkedErr?.message ?? "the update matched no rows",
      );

      const parentWater = await visibleIds(parent, "water_sources");
      check(
        "a parent sees 0 water sources",
        parentWater.ids.length === 0,
        `saw ${parentWater.ids.length}`,
      );

      // The COLUMN guard, not the row policy: staff may touch the row, but
      // only one column of it.
      for (const [label, patch] of [
        ["rename it", { name: `${TAG} renamed` }],
        ["move it", { location: "Somewhere else" }],
        ["widen its interval", { reminder_interval_days: 99 }],
      ]) {
        const { error } = await staff
          .from("water_sources")
          .update(patch)
          .eq("id", trough?.id ?? "00000000-0000-0000-0000-000000000000")
          .select("id");
        check(
          `staff CANNOT ${label} — the column guard refuses it`,
          error?.code === "42501",
          error ? `got ${error.code}: ${error.message}` : "the write was accepted",
        );
      }

      const { error: adminIntervalErr } = await admin
        .from("water_sources")
        .update({ reminder_interval_days: 5 })
        .eq("id", trough?.id ?? "00000000-0000-0000-0000-000000000000")
        .select("id");
      check(
        "control: admin CAN change the interval — the guard is not a blanket refusal",
        !adminIntervalErr,
        adminIntervalErr?.message,
      );

      /* --- blanket_plans and turnout_plans --------------------------------- */

      if (ownedHorse && riddenHorse && parent2Family) {
        // Plans on BOTH horses, so each family has one of their own to read
        // and one they must not.
        const { error: bpErr } = await admin
          .from("blanket_plans")
          .upsert(
            { horse_id: ownedHorse, blanket_rules: [], notes: `${TAG} owned` },
            { onConflict: "horse_id" },
          );
        check("control: admin CAN write a blanket plan", !bpErr, bpErr?.message);

        await admin
          .from("blanket_plans")
          .upsert(
            { horse_id: riddenHorse, blanket_rules: [], notes: `${TAG} ridden` },
            { onConflict: "horse_id" },
          );
        await admin
          .from("turnout_plans")
          .upsert(
            { horse_id: ownedHorse, paddock: `${TAG} owned` },
            { onConflict: "horse_id" },
          );
        await admin
          .from("turnout_plans")
          .upsert(
            { horse_id: riddenHorse, paddock: `${TAG} ridden` },
            { onConflict: "horse_id" },
          );

        const { data: pBlanket } = await parent
          .from("blanket_plans")
          .select("horse_id")
          .eq("horse_id", ownedHorse);
        check(
          "control: the OWNING family CAN read their horse's blanket plan",
          (pBlanket?.length ?? 0) === 1,
          `saw ${pBlanket?.length ?? 0}`,
        );

        const { data: pRidden } = await parent
          .from("blanket_plans")
          .select("horse_id")
          .eq("horse_id", riddenHorse);
        check(
          "a family that only RIDES a horse CANNOT read its blanket plan",
          (pRidden?.length ?? 0) === 0,
          `saw ${pRidden?.length ?? 0} — owns-vs-rides line crossed`,
        );

        const { data: pTurnout } = await parent
          .from("turnout_plans")
          .select("horse_id")
          .eq("horse_id", ownedHorse);
        check(
          "control: the OWNING family CAN read their horse's turnout",
          (pTurnout?.length ?? 0) === 1,
          `saw ${pTurnout?.length ?? 0}`,
        );

        const { data: pTurnoutRidden } = await parent
          .from("turnout_plans")
          .select("horse_id")
          .eq("horse_id", riddenHorse);
        check(
          "a family that only RIDES a horse CANNOT read its turnout",
          (pTurnoutRidden?.length ?? 0) === 0,
          `saw ${pTurnoutRidden?.length ?? 0} — owns-vs-rides line crossed`,
        );

        check(
          "a parent CANNOT write a blanket plan, even for their own horse",
          await writeRefused(
            parent
              .from("blanket_plans")
              .update({ notes: "parent edit" })
              .eq("horse_id", ownedHorse)
              .select("id"),
          ),
        );
        check(
          "a parent CANNOT write a turnout plan, even for their own horse",
          await writeRefused(
            parent
              .from("turnout_plans")
              .update({ paddock: "parent edit" })
              .eq("horse_id", ownedHorse)
              .select("id"),
          ),
        );
      }

      /* --- maintenance_requests -------------------------------------------- */

      const { data: raised, error: raisedErr } = await staff
        .from("maintenance_requests")
        .insert({ title: `${TAG} broken gate`, priority: "normal" })
        .select("id, status")
        .single();
      check(
        "control: staff CAN raise a maintenance request",
        !raisedErr && Boolean(raised?.id),
        raisedErr?.message,
      );
      if (raised?.id) mine.maintenance.push(raised.id);

      // The guard, not the policy: creating one already-resolved would slip
      // past the update gate entirely.
      const { data: sneaky } = await staff
        .from("maintenance_requests")
        .insert({ title: `${TAG} sneaky`, status: "done" })
        .select("id, status")
        .single();
      if (sneaky?.id) mine.maintenance.push(sneaky.id);
      check(
        "a staff insert claiming status=done still lands as open",
        sneaky?.status === "open",
        `landed as ${sneaky?.status}`,
      );

      // Phase 0 Staff carries manage_horses = false, which is what makes this
      // a real deny rather than a tautology.
      check(
        "staff without manage_horses CANNOT resolve a request",
        await writeRefused(
          staff
            .from("maintenance_requests")
            .update({ status: "done" })
            .eq("id", raised?.id ?? "00000000-0000-0000-0000-000000000000")
            .select("id"),
        ),
      );

      const { data: resolved, error: resolveErr } = await admin
        .from("maintenance_requests")
        .update({ status: "done" })
        .eq("id", raised?.id ?? "00000000-0000-0000-0000-000000000000")
        .select("id, status");
      check(
        "control: admin CAN resolve a request",
        !resolveErr && resolved?.[0]?.status === "done",
        resolveErr?.message ?? `status is ${resolved?.[0]?.status}`,
      );

      /* --- enqueue_boarder_supply_notices() -------------------------------- */

      // The first call may also drain notices for demo boarder items, so this
      // asserts "at least one, and MINE is among them" rather than an exact
      // count — a count would be a hostage to whatever else is seeded.
      const { data: firstRun, error: firstErr } = await admin.rpc(
        "enqueue_boarder_supply_notices",
      );
      check(
        "control: the barn CAN send boarder supply notices",
        !firstErr && (firstRun ?? 0) >= 1,
        firstErr?.message ?? `created ${firstRun}`,
      );

      const { data: notices } = await parent
        .from("notifications")
        .select("id, link_path")
        .eq("type", "supply_boarder")
        .like("link_path", `%${boarderItem?.id}%`);
      check(
        "the addressed family actually received the notice",
        (notices?.length ?? 0) === 1,
        `found ${notices?.length ?? 0}`,
      );

      const { data: secondRun } = await admin.rpc("enqueue_boarder_supply_notices");
      check(
        "running it again creates 0 — idempotent per item per profile",
        secondRun === 0,
        `created ${secondRun}`,
      );

      // Everything boarder-scoped is drained by now, so a fresh BARN item is
      // the only thing that could produce a notice. It must not.
      const { data: extraBarn } = await staff
        .from("supply_items")
        .insert({ name: `${TAG} barn stock 2`, scope: "barn", status: "needed" })
        .select("id")
        .single();
      if (extraBarn?.id) mine.supplies.push(extraBarn.id);
      const { data: barnRun } = await admin.rpc("enqueue_boarder_supply_notices");
      check(
        "a barn-scoped item notifies nobody",
        barnRun === 0,
        `created ${barnRun} for barn stock`,
      );

      const { error: parentRpcErr } = await parent.rpc("enqueue_boarder_supply_notices");
      check(
        "a parent CANNOT send supply notices",
        parentRpcErr?.code === "42501",
        parentRpcErr ? `got ${parentRpcErr.code}` : "the call was accepted",
      );

      /* --- clean up THIS SECTION'S rows only -------------------------------- */

      // Keyed to the ids this section created, never "delete everything in the
      // table" — the demo seed's supplies and troughs live here too.
      // NOTIFICATIONS HAVE NO DELETE POLICY — for anyone, by design: the feed
      // is append-only from a client's point of view (migration 0004). So a
      // .delete() through the anon client here is a SILENT NO-OP, and this
      // section would leave one dangling notice on the fixture parent per run.
      // Cleanup therefore goes over the direct connection, the same documented
      // escape the at-least-one-admin section uses. It removes only the notices
      // whose link carries THIS section's item ids — never the type as a whole,
      // which would take the demo seed's notice with it.
      {
        const db = new pg.Client({
          connectionString: DB_URL,
          ssl: { rejectUnauthorized: false },
          connectionTimeoutMillis: 15000,
        });
        await db.connect();
        for (const itemId of mine.supplies) {
          await db.query(
            "delete from public.notifications where type = 'supply_boarder' and link_path like $1",
            [`%${itemId}%`],
          );
        }
        await db.end();
      }
      if (mine.supplies.length) {
        await admin.from("supply_items").delete().in("id", mine.supplies);
      }
      if (mine.water.length) {
        await admin.from("water_sources").delete().in("id", mine.water);
      }
      if (mine.maintenance.length) {
        await admin.from("maintenance_requests").delete().in("id", mine.maintenance);
      }
      if (ownedHorse && riddenHorse) {
        // The plans are upserts on a UNIQUE horse_id, so they are removed by
        // horse rather than by id. Only the two fixture horses are touched.
        await admin.from("blanket_plans").delete().in("horse_id", [ownedHorse, riddenHorse]);
        await admin.from("turnout_plans").delete().in("horse_id", [ownedHorse, riddenHorse]);
      }

      const left = await visibleIds(admin, "supply_items");
      const stillMine = left.ids.filter((id) => mine.supplies.includes(id));
      check(
        "this section's rows are cleaned up",
        stillMine.length === 0,
        `${stillMine.length} of this section's supply rows left behind`,
      );

      // The notice too, because the delete above cannot go through RLS and a
      // no-op there would be invisible without this.
      {
        const db = new pg.Client({
          connectionString: DB_URL,
          ssl: { rejectUnauthorized: false },
          connectionTimeoutMillis: 15000,
        });
        await db.connect();
        const { rows: strays } = await db.query(
          "select count(*)::int as n from public.notifications where type = 'supply_boarder' and body like '[policytest]%'",
        );
        await db.end();
        check(
          "this section's notification is cleaned up too",
          strays[0].n === 0,
          `${strays[0].n} test notice(s) left on a real account`,
        );
      }
    }
  }

  // ===========================================================================
  // LEARNING MODULES (0023) — audience, drafts, writes, ordering, Stream ids
  //
  // Video is in Cloudflare Stream, not Supabase Storage; there is no bucket to
  // test (db-verify asserts there is none). The Stream side of privacy is
  // proven behaviourally against the real videos, not here.
  //
  // Gated on the TABLE existing, like every section after a migration.
  // Fixture fact this leans on: both fixture families have one active rider,
  // both at the same level (seed: trainingLevel). So a module aimed at THAT
  // level must reach both parents, and one aimed at any other level must reach
  // neither — with staff and admin as the controls that it exists at all.
  //
  // Order-independence: every row this section makes carries the TAG and a
  // position far above anything real (900000+), and is deleted at the end. It
  // never calls learning_reorder_modules with a complete list, because that
  // would renumber the barn's real modules; it proves only its refusals.
  // ===========================================================================
  {
    const probe = await admin.from("learning_modules").select("id").limit(1);
    const haveLearning = !/does not exist|schema cache/i.test(probe.error?.message ?? "");

    if (!haveLearning) {
      console.log("\n\n═══ learning modules — SKIPPED ═══");
      console.log("  Migration 0023 is not applied yet.");
      skipped += 1;
    } else {
      console.log("\n\n═══ learning modules — audience, drafts, writes, ordering, Stream ids ═══\n");

      const TAG = "[policytest]";
      const base = 900000 + Math.floor(Math.random() * 10000) * 10;
      const made = [];

      const { data: riderRow } = await admin.from("riders").select("level_id").eq("id", riderId).single();
      const theirLevel = riderRow?.level_id ?? null;
      const { data: levelRows } = await admin.from("levels").select("id");
      const otherLevel = (levelRows ?? []).map((l) => l.id).find((id) => id !== theirLevel) ?? null;

      check(
        "control: the fixture rider has a level, and another level exists",
        Boolean(theirLevel) && Boolean(otherLevel),
        `rider level ${theirLevel}, other ${otherLevel}`,
      );

      const createModule = async (fields) => {
        const { data, error } = await admin
          .from("learning_modules")
          .insert({ title: `${TAG} module`, ...fields })
          .select("id")
          .single();
        if (data?.id) made.push(data.id);
        return { id: data?.id ?? null, error };
      };

      /* --- drafts ---------------------------------------------------------- */

      const draft = await createModule({ position: base, audience: "all", published: false });
      check("control: admin CAN create a draft module", Boolean(draft.id), draft.error?.message);
      check(
        "control: admin CAN read the draft",
        (await visibleIds(admin, "learning_modules")).ids.includes(draft.id),
      );
      check(
        "staff CANNOT read an unpublished module",
        !(await visibleIds(staff, "learning_modules")).ids.includes(draft.id),
        "a draft reached staff",
      );
      check(
        "a parent CANNOT read an unpublished module",
        !(await visibleIds(parent, "learning_modules")).ids.includes(draft.id),
        "a draft reached a family",
      );

      /* --- audience: everyone --------------------------------------------- */

      const everyone = await createModule({ position: base + 1, audience: "all", published: true });
      check("control: admin CAN create a published module", Boolean(everyone.id), everyone.error?.message);
      // 0032: staff have no blanket Academy access. The fixture staff login
      // is linked to no rider and holds no grant, so a published course is
      // as closed to them as a draft. (The control is the parent just below.)
      check(
        "staff with no rider CANNOT read a published module (0032: no blanket access)",
        !(await visibleIds(staff, "learning_modules")).ids.includes(everyone.id),
        "a published course reached staff without Academy access",
      );
      check(
        "a parent CAN read a published 'all' module",
        (await visibleIds(parent, "learning_modules")).ids.includes(everyone.id),
      );

      /* --- audience: a named level ---------------------------------------- */

      const mineLevel = await createModule({
        position: base + 2,
        audience: "level",
        audience_level_id: theirLevel,
        published: true,
      });
      const otherLevelModule = await createModule({
        position: base + 3,
        audience: "level",
        audience_level_id: otherLevel,
        published: true,
      });
      check(
        "control: admin CAN create both level-scoped modules",
        Boolean(mineLevel.id) && Boolean(otherLevelModule.id),
        mineLevel.error?.message ?? otherLevelModule.error?.message,
      );

      const parentSees = (await visibleIds(parent, "learning_modules")).ids;
      check(
        "a parent CAN read a module aimed at their rider's level",
        parentSees.includes(mineLevel.id),
      );
      check(
        "a parent CANNOT read a module aimed at another level",
        !parentSees.includes(otherLevelModule.id),
        "a level-scoped module reached a family with no rider at that level",
      );
      if (parent2) {
        const p2 = (await visibleIds(parent2, "learning_modules")).ids;
        check("the other family reads the same-level module too", p2.includes(mineLevel.id));
        check("…and not the other-level one", !p2.includes(otherLevelModule.id));
      }
      check(
        "control: admin CAN read the other-level module (it exists and is published)",
        (await visibleIds(admin, "learning_modules")).ids.includes(otherLevelModule.id),
      );

      const { error: badAudience } = await admin
        .from("learning_modules")
        .insert({ title: `${TAG} bad`, position: base + 9, audience: "level", published: true });
      check(
        "a 'level' module with no level is refused by the CHECK",
        Boolean(badAudience),
        "audience=level saved with no level",
      );

      /* --- lessons follow the module -------------------------------------- */

      // 0028: every lesson sits in a section of its own course. One section
      // per module here, made on first use (deleted with the module).
      const sectionOf = new Map();
      const sectionFor = async (moduleId) => {
        if (!sectionOf.has(moduleId)) {
          const { data } = await admin
            .from("learning_sections")
            .insert({ module_id: moduleId, title: `${TAG} section`, position: 0 })
            .select("id")
            .single();
          sectionOf.set(moduleId, data?.id ?? null);
        }
        return sectionOf.get(moduleId);
      };
      const addLesson = async (moduleId, position, extra = {}) => {
        const { data, error } = await admin
          .from("learning_lessons")
          .insert({
            module_id: moduleId,
            section_id: await sectionFor(moduleId),
            title: `${TAG} lesson ${position}`,
            position,
            ...extra,
          })
          .select("id")
          .single();
        return { id: data?.id ?? null, error };
      };

      const openLesson = await addLesson(everyone.id, 0);
      const hiddenLesson = await addLesson(otherLevelModule.id, 0);
      const draftLesson = await addLesson(draft.id, 0);
      check(
        "control: admin CAN add lessons to all three modules",
        Boolean(openLesson.id && hiddenLesson.id && draftLesson.id),
        openLesson.error?.message ?? hiddenLesson.error?.message ?? draftLesson.error?.message,
      );

      const parentLessons = (await visibleIds(parent, "learning_lessons")).ids;
      check("a parent CAN read a lesson in a module they can see", parentLessons.includes(openLesson.id));
      check(
        "a parent CANNOT read a lesson in another level's module",
        !parentLessons.includes(hiddenLesson.id),
      );
      check("a parent CANNOT read a lesson in a draft module", !parentLessons.includes(draftLesson.id));
      check(
        "staff CANNOT read a lesson in a draft module",
        !(await visibleIds(staff, "learning_lessons")).ids.includes(draftLesson.id),
      );

      // The provider seam (DESIGN-MASTER §8): a provider and an EXTERNAL id,
      // Cloudflare Stream only. The CHECKs are what stop a storage path, a
      // playback URL or a token being stored where the id belongs.
      const streamRef = await addLesson(everyone.id, 6, {
        video_provider: "cloudflare_stream",
        video_id: "0123456789abcdef0123456789abcdef",
      });
      check(
        "control: a Cloudflare Stream lesson saves with its 32-hex video uid",
        Boolean(streamRef.id),
        streamRef.error?.message,
      );
      for (const [label, extra] of [
        ["a 'supabase' provider is refused (video is never in Supabase Storage)", { video_provider: "supabase", video_id: null }],
        ["a storage path in video_id is refused", { video_id: `${everyone.id}/x/video.mp4` }],
        [
          "a playback URL in video_id is refused",
          { video_id: "https://customer-abc.cloudflarestream.com/0123456789abcdef0123456789abcdef/iframe" },
        ],
        ["an id of the wrong shape is refused", { video_id: "0123456789ABCDEF" }],
      ]) {
        const bad = await addLesson(everyone.id, 7 + Math.floor(Math.random() * 1000), extra);
        check(label, Boolean(bad.error), "it was saved");
      }

      /* --- writes are admin-only ------------------------------------------ */

      check(
        "staff CANNOT create a module",
        await writeRefused(
          staff.from("learning_modules").insert({ title: `${TAG} staff`, position: base + 7 }).select("id"),
        ),
      );
      check(
        "a parent CANNOT create a module",
        await writeRefused(
          parent.from("learning_modules").insert({ title: `${TAG} parent`, position: base + 8 }).select("id"),
        ),
      );
      check(
        "staff CANNOT retitle a published module",
        await writeRefused(
          staff.from("learning_modules").update({ title: `${TAG} hijacked` }).eq("id", everyone.id).select("id"),
        ),
      );
      check(
        "a parent CANNOT add a lesson",
        await writeRefused(
          parent
            .from("learning_lessons")
            // A VALID section, so the refusal is RLS and not a NOT NULL error.
            .insert({
              module_id: everyone.id,
              section_id: await sectionFor(everyone.id),
              title: `${TAG} parent lesson`,
              position: 9,
            })
            .select("id"),
        ),
      );
      {
        const { data } = await admin.from("learning_modules").select("title").eq("id", everyone.id).single();
        check("…and the module is unchanged", data?.title === `${TAG} module`, `title is ${data?.title}`);
      }

      /* --- ordering: whole-list rewrite, never a swap ---------------------- */

      const second = await addLesson(everyone.id, 1);
      // Positions 0 (openLesson), 1 (second), 6 (streamRef). New order: second, stream, open.
      const order = [second.id, streamRef.id, openLesson.id];
      // 0028: positions are per SECTION; the whole-section rewrite replaces
      // the dropped module-level learning_reorder_lessons.
      const everyoneSection = await sectionFor(everyone.id);
      const { error: reorderErr } = await admin.rpc("learning_reorder_section", {
        section: everyoneSection,
        lesson_ids: order,
      });
      check("control: admin CAN reorder a section's lessons", !reorderErr, reorderErr?.message);
      {
        const { data } = await admin
          .from("learning_lessons")
          .select("id, position")
          .eq("section_id", everyoneSection)
          .order("position");
        check(
          "the new order is exactly the list given, positions 0..n-1",
          JSON.stringify((data ?? []).map((r) => r.id)) === JSON.stringify(order) &&
            (data ?? []).every((r, i) => r.position === i),
          JSON.stringify(data),
        );
      }

      const { error: partialErr } = await admin.rpc("learning_reorder_section", {
        section: everyoneSection,
        lesson_ids: [second.id, openLesson.id],
      });
      check("an incomplete lesson order is refused", Boolean(partialErr), "a partial list was accepted");

      const { error: dupErr } = await admin.rpc("learning_reorder_section", {
        section: everyoneSection,
        lesson_ids: [second.id, second.id, openLesson.id],
      });
      check("a lesson order that repeats an id is refused", Boolean(dupErr), "a duplicate was accepted");

      const { error: parentReorder } = await parent.rpc("learning_reorder_section", {
        section: everyoneSection,
        lesson_ids: order,
      });
      check("a parent CANNOT reorder lessons", Boolean(parentReorder), "a parent reordered a module");

      const { error: modulesPartial } = await admin.rpc("learning_reorder_modules", {
        module_ids: [everyone.id],
      });
      check("an incomplete MODULE order is refused", Boolean(modulesPartial), "a partial module list was accepted");

      const { error: staffModules } = await staff.rpc("learning_reorder_modules", { module_ids: [] });
      check("staff CANNOT reorder modules", Boolean(staffModules), "staff reordered modules");

      /* --- the video id is what gates a playback token -------------------- */
      //
      // The app mints a Stream playback token only for a lesson row the viewer
      // could READ under their own session. So "who can read video_id" IS the
      // privacy boundary on the database side; the Stream side (signed URLs
      // required) is proven behaviourally against the real videos, outside
      // this suite. Here: a parent asking for a hidden lesson's id by its
      // exact primary key gets no row — not a null, not an error with it in.
      {
        const { data: hidden } = await parent
          .from("learning_lessons")
          .select("id, video_id")
          .eq("id", hiddenLesson.id);
        check(
          "a parent asking BY ID for another level's lesson gets no row (no id to mint a token for)",
          (hidden ?? []).length === 0,
          `${hidden?.length} row(s)`,
        );
        const { data: open } = await parent
          .from("learning_lessons")
          .select("id, video_id")
          .eq("id", streamRef.id);
        check(
          "control: the same query for a visible lesson returns its video id",
          open?.[0]?.video_id === "0123456789abcdef0123456789abcdef",
          JSON.stringify(open),
        );
      }

      check(
        "anon sees no module and no lesson",
        (await visibleIds(anon, "learning_modules")).ids.length === 0 &&
          (await visibleIds(anon, "learning_lessons")).ids.length === 0,
      );

      /* --- clean up: only this section's rows ------------------------------ */

      if (made.length) await admin.from("learning_modules").delete().in("id", made);

      const left = (await visibleIds(admin, "learning_modules")).ids.filter((id) => made.includes(id));
      check("this section's modules (and their lessons) are cleaned up", left.length === 0, `${left.length} left`);
    }
  }

  // ===========================================================================
  // ACADEMY STRUCTURE (migration 0028) — course > section > lesson,
  // categories, enrolment and progress per LOGIN, private course covers.
  //
  // Every row here is this section's own: courses at positions 950000+, the
  // TAG on every title, all deleted at the end (cascades take sections,
  // lessons, links, enrolments and progress with them).
  // ===========================================================================
  console.log("\n\n═══ academy (0028) — sections, enrolment, progress, covers ═══\n");
  {
    const TAG = "[policytest-0028]";
    const base = 950000 + Math.floor(Math.random() * 10000) * 10;
    const made = { modules: [], covers: [] };
    const PNG = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
      (ch) => ch.charCodeAt(0),
    );
    const canRead = async (client, path) => {
      const { data, error } = await client.storage.from("learning-covers").download(path);
      return !error && Boolean(data) && data.size > 0;
    };
    const course = async (fields) => {
      const { data, error } = await admin
        .from("learning_modules")
        .insert({ title: `${TAG} course`, ...fields })
        .select("id")
        .single();
      if (data?.id) made.modules.push(data.id);
      return { id: data?.id ?? null, error };
    };
    const section = async (moduleId, position, title = `${TAG} section ${position}`) =>
      (await admin.from("learning_sections").insert({ module_id: moduleId, title, position }).select("id").single()).data
        ?.id ?? null;
    const lesson = async (moduleId, sectionId, position) =>
      (
        await admin
          .from("learning_lessons")
          .insert({ module_id: moduleId, section_id: sectionId, title: `${TAG} lesson ${position}`, position })
          .select("id")
          .single()
      ).data?.id ?? null;

    try {
      const { data: riderRow } = await admin.from("riders").select("level_id").eq("id", riderId).single();
      const { data: levelRows } = await admin.from("levels").select("id");
      const otherLevel = (levelRows ?? []).map((l) => l.id).find((id) => id !== riderRow?.level_id) ?? null;

      // --- the migration itself -----------------------------------------------
      {
        const { data: withLessons } = await admin.from("learning_lessons").select("module_id, section_id");
        check("control: there are lessons to check", (withLessons ?? []).length > 0, `${(withLessons ?? []).length}`);
        check(
          "every lesson has a section (0028 backfill + NOT NULL)",
          (withLessons ?? []).every((l) => l.section_id),
        );
        // The real course's migration (Adjusting Stirrups: one section, both
        // lessons, same ids / video ids / notes / order) is proved by a
        // before-and-after snapshot at apply time, not here: an assertion
        // keyed to a real course's title would fail forever once she renames it.
      }

      // --- fixtures -------------------------------------------------------------
      const open = await course({ position: base, audience: "all", published: true });
      const other = await course({ position: base + 1, audience: "all", published: true });
      const draft = await course({ position: base + 2, audience: "all", published: false });
      const elsewhere = otherLevel
        ? await course({ position: base + 3, audience: "level", audience_level_id: otherLevel, published: true })
        : { id: null };
      check(
        "control: admin created an open, a second, a draft and an other-level course",
        Boolean(open.id && other.id && draft.id && elsewhere.id),
        open.error?.message,
      );
      const s1 = await section(open.id, 0);
      const s2 = await section(open.id, 1);
      const sOther = await section(other.id, 0);
      const sDraft = await section(draft.id, 0);
      const sElsewhere = await section(elsewhere.id, 0);
      const l1 = await lesson(open.id, s1, 0);
      const l2 = await lesson(open.id, s1, 1);
      const l3 = await lesson(open.id, s2, 0);
      const lDraft = await lesson(draft.id, sDraft, 0);
      const lElsewhere = await lesson(elsewhere.id, sElsewhere, 0);
      check("control: sections and lessons created", Boolean(s1 && s2 && sOther && l1 && l2 && l3 && lDraft && lElsewhere));

      // --- structure: a lesson's section is its own course's ---------------------
      {
        const { error } = await admin
          .from("learning_lessons")
          .insert({ module_id: open.id, section_id: sOther, title: `${TAG} crossed`, position: 9 })
          .select("id");
        check("a lesson cannot sit in another course's section (23503)", error?.code === "23503", error?.code ?? "accepted");
      }

      // --- draft and audience: sections follow the course ----------------------
      check("control: a client reads the open course's sections", (await visibleIds(parent, "learning_sections")).ids.includes(s1));
      await assertCannotSee("a client cannot read a draft course's section", parent, "learning_sections", sDraft);
      await assertCannotSee("…nor its lesson", parent, "learning_lessons", lDraft);
      await assertCannotSee("a client cannot read another level's section", parent, "learning_sections", sElsewhere);
      check("control: admin reads the draft's section", (await visibleIds(admin, "learning_sections")).ids.includes(sDraft));

      // --- categories ------------------------------------------------------------
      const { data: cats } = await parent.from("learning_categories").select("id, name");
      const names = (cats ?? []).map((c) => c.name);
      check(
        "a client reads the barn's categories, the seven seeded among them",
        ["Veterinary", "Groundwork", "Dressage", "Horse Care", "Horsemanship", "Riding", "Tack"].every((n) => names.includes(n)),
        names.join(", "),
      );
      check(
        "a client CANNOT add a category",
        await writeRefused(parent.from("learning_categories").insert({ name: `${TAG} cat` }).select("id")),
      );
      const cat = cats?.[0]?.id;
      const linkOpen = await admin.from("learning_module_categories").insert({ module_id: open.id, category_id: cat }).select();
      const linkDraft = await admin.from("learning_module_categories").insert({ module_id: draft.id, category_id: cat }).select();
      check("control: admin links categories to courses", !linkOpen.error && !linkDraft.error, linkOpen.error?.message ?? linkDraft.error?.message);
      {
        const { data } = await parent.from("learning_module_categories").select("module_id").in("module_id", [open.id, draft.id]);
        const seen = (data ?? []).map((r) => r.module_id);
        check("a client sees the open course's category link", seen.includes(open.id));
        check("…and NOT the draft course's", !seen.includes(draft.id));
      }
      check(
        "a client CANNOT link a category",
        await writeRefused(parent.from("learning_module_categories").insert({ module_id: other.id, category_id: cat }).select()),
      );

      // --- enrolment: own rows, visible courses only ----------------------------
      const enrol = await parent.from("learning_enrolments").insert({ module_id: open.id }).select("id, profile_id").single();
      check(
        "control: a client enrols themselves in a visible course",
        !enrol.error && enrol.data?.profile_id === users.parent.profileId,
        enrol.error?.message,
      );
      check("…and reads it", (await visibleIds(parent, "learning_enrolments")).ids.includes(enrol.data?.id));
      check(
        "a client CANNOT enrol another login",
        await writeRefused(parent.from("learning_enrolments").insert({ module_id: other.id, profile_id: users.parent2.profileId }).select()),
      );
      check(
        "a client CANNOT enrol in a draft",
        await writeRefused(parent.from("learning_enrolments").insert({ module_id: draft.id }).select()),
      );
      check(
        "a client CANNOT enrol in another level's course",
        await writeRefused(parent.from("learning_enrolments").insert({ module_id: elsewhere.id }).select()),
      );

      // --- progress: own rows, visible lessons only ------------------------------
      const done = await parent.from("learning_progress").insert({ lesson_id: l1 }).select("id, profile_id").single();
      check(
        "control: a client completes a visible lesson",
        !done.error && done.data?.profile_id === users.parent.profileId,
        done.error?.message,
      );
      check(
        "a client CANNOT complete a draft's lesson",
        await writeRefused(parent.from("learning_progress").insert({ lesson_id: lDraft }).select()),
      );
      check(
        "a client CANNOT complete another level's lesson",
        await writeRefused(parent.from("learning_progress").insert({ lesson_id: lElsewhere }).select()),
      );
      check(
        "a client CANNOT write progress for another login",
        await writeRefused(parent.from("learning_progress").insert({ lesson_id: l2, profile_id: users.parent2.profileId }).select()),
      );

      // --- another client sees none of it, and cannot remove it -----------------
      await assertCannotSee("another client CANNOT read the client's enrolment", parent2, "learning_enrolments", enrol.data?.id);
      await assertCannotSee("another client CANNOT read the client's progress", parent2, "learning_progress", done.data?.id);
      await assertCannotSee("staff CANNOT read a client's progress", staff, "learning_progress", done.data?.id);
      check(
        "another client CANNOT delete the client's enrolment",
        await writeRefused(parent2.from("learning_enrolments").delete().eq("id", enrol.data?.id).select()),
      );
      check(
        "another client CANNOT delete the client's progress",
        await writeRefused(parent2.from("learning_progress").delete().eq("id", done.data?.id).select()),
      );
      check("…both rows are unchanged", (await visibleIds(parent, "learning_progress")).ids.includes(done.data?.id) &&
        (await visibleIds(parent, "learning_enrolments")).ids.includes(enrol.data?.id));
      check("admin reads every enrolment", (await visibleIds(admin, "learning_enrolments")).ids.includes(enrol.data?.id));
      check("admin reads every progress row", (await visibleIds(admin, "learning_progress")).ids.includes(done.data?.id));
      {
        const { data } = await parent.from("learning_progress").delete().eq("id", done.data?.id).select("id");
        check("control: a client CAN un-complete their own lesson", (data ?? []).length === 1);
      }

      // --- ordering: whole-list rewrites only -----------------------------------
      {
        const r = await admin.rpc("learning_reorder_sections", { module: open.id, section_ids: [s2, s1] });
        const { data } = await admin.from("learning_sections").select("id, position").eq("module_id", open.id).order("position");
        check(
          "control: admin reorders a course's sections",
          !r.error && JSON.stringify((data ?? []).map((x) => x.id)) === JSON.stringify([s2, s1]),
          r.error?.message,
        );
        check("an incomplete section order is refused", Boolean((await admin.rpc("learning_reorder_sections", { module: open.id, section_ids: [s1] })).error));
        check("a section order with a duplicate is refused", Boolean((await admin.rpc("learning_reorder_sections", { module: open.id, section_ids: [s1, s1] })).error));
        check("a section from another course is refused", Boolean((await admin.rpc("learning_reorder_sections", { module: open.id, section_ids: [s1, sOther] })).error));
        const st = await staff.rpc("learning_reorder_sections", { module: open.id, section_ids: [s1, s2] });
        check("staff CANNOT reorder sections (42501)", st.error?.code === "42501", st.error?.code);
        const pr = await parent.rpc("learning_reorder_section", { section: s1, lesson_ids: [l2, l1] });
        check("a client CANNOT reorder lessons (42501)", pr.error?.code === "42501", pr.error?.code);

        const move = await admin.rpc("learning_reorder_section", { section: s2, lesson_ids: [l1, l3] });
        const { data: moved } = await admin.from("learning_lessons").select("id, section_id, position").in("id", [l1, l3]).order("position");
        check(
          "control: a lesson MOVES into another section of the same course",
          !move.error && (moved ?? []).every((x) => x.section_id === s2) && moved?.[0]?.id === l1,
          move.error?.message ?? JSON.stringify(moved),
        );
        check(
          "a section order missing one of its own lessons is refused",
          Boolean((await admin.rpc("learning_reorder_section", { section: s2, lesson_ids: [l1] })).error),
        );
        check(
          "a lesson from another course is refused",
          Boolean((await admin.rpc("learning_reorder_section", { section: s2, lesson_ids: [l1, l3, lDraft] })).error),
        );
      }

      // --- covers follow the course ---------------------------------------------
      const coverOpen = `${open.id}/policytest.png`;
      const coverDraft = `${draft.id}/policytest.png`;
      const coverElsewhere = `${elsewhere.id}/policytest.png`;
      for (const path of [coverOpen, coverDraft, coverElsewhere]) {
        const { error } = await admin.storage
          .from("learning-covers")
          .upload(path, new Blob([PNG], { type: "image/png" }), { upsert: true, contentType: "image/png" });
        if (!error) made.covers.push(path);
      }
      check("control: admin uploaded three covers", made.covers.length === 3, `${made.covers.length}`);
      check("a client in the audience reads the open course's cover", await canRead(parent, coverOpen));
      check("a client CANNOT read a draft course's cover", !(await canRead(parent, coverDraft)));
      check("a client CANNOT read another level's cover", !(await canRead(parent, coverElsewhere)));
      check("control: admin reads the other-level cover (it exists)", await canRead(admin, coverElsewhere));
      check("staff with no rider CANNOT read the open course's cover (0032)", !(await canRead(staff, coverOpen)));
      check("a client CANNOT upload a cover", Boolean((await parent.storage.from("learning-covers").upload(`${open.id}/client.png`, new Blob([PNG], { type: "image/png" }))).error));
      {
        const { data } = admin.storage.from("learning-covers").getPublicUrl(coverOpen);
        const res = await fetch(data.publicUrl, { redirect: "manual" });
        check("learning-covers is PRIVATE — the public URL serves nothing without a session", !res.ok, `status ${res.status}`);
      }
      check("anon CANNOT read a cover", !(await canRead(anon, coverOpen)));
    } finally {
      if (made.covers.length) await admin.storage.from("learning-covers").remove(made.covers);
      if (made.modules.length) await admin.from("learning_modules").delete().in("id", made.modules);
      const left = (await visibleIds(admin, "learning_modules")).ids.filter((id) => made.modules.includes(id));
      check("cleanup: this section's courses are gone", left.length === 0, `${left.length} left`);
    }
  }

  // ===========================================================================
  // ACCESS TAGS (migration 0029) — admin-managed tags on people, and a course
  // audience "people with tag X". The one audience rule decides it, so the
  // course, its sections, lessons, category links, cover, enrolment and
  // progress all follow the tag.
  //
  // Control first throughout: the TAGGED client sees each thing before the
  // UNTAGGED one is shown not to; removing the tag is checked against a
  // course the client could just see, then re-read.
  // ===========================================================================
  console.log("\n\n═══ access tags (0029) — a course for people with a tag ═══\n");
  if (!parent2) {
    skip("access tags", "seed-output.json has no parent2 fixture — re-run db:seed");
  } else {
    const TAG = "[policytest-0029]";
    const base = 960000 + Math.floor(Math.random() * 10000) * 10;
    const made = { tags: [], modules: [], covers: [] };
    const PNG = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
      (ch) => ch.charCodeAt(0),
    );
    const canRead = async (client, path) => {
      const { data, error } = await client.storage.from("learning-covers").download(path);
      return !error && Boolean(data) && data.size > 0;
    };
    const sees = async (client, table, id) => (await visibleIds(client, table)).ids.includes(id);

    try {
      // --- tags: admin only ------------------------------------------------------
      const tag = await admin.from("tags").insert({ name: `${TAG} members ${base}` }).select("id").single();
      if (tag.data?.id) made.tags.push(tag.data.id);
      const other = await admin.from("tags").insert({ name: `${TAG} other ${base}` }).select("id").single();
      if (other.data?.id) made.tags.push(other.data.id);
      const tagId = tag.data?.id;
      check("control: admin creates two tags", Boolean(tagId && other.data?.id), tag.error?.message ?? other.error?.message);
      check("control: admin reads them", await sees(admin, "tags", tagId));
      await assertCannotSee("a client CANNOT read tags", parent, "tags", tagId);
      await assertCannotSee("staff CANNOT read tags", staff, "tags", tagId);
      check("a client CANNOT create a tag", await writeRefused(parent.from("tags").insert({ name: `${TAG} mine` }).select("id")));
      check(
        "the same name again, in another case, is refused",
        Boolean((await admin.from("tags").insert({ name: `  ${TAG} MEMBERS ${base} ` }).select("id")).error),
      );

      // --- memberships: admin only -----------------------------------------------
      const on = await admin.from("profile_tags").insert({ tag_id: tagId, profile_id: users.parent.profileId }).select("tag_id");
      check("control: admin puts the client on the tag", !on.error && on.data?.length === 1, on.error?.message);
      check(
        "a client CANNOT put themselves on a tag",
        await writeRefused(parent2.from("profile_tags").insert({ tag_id: tagId, profile_id: users.parent2.profileId }).select()),
      );
      {
        const { data } = await parent.from("profile_tags").select("tag_id").eq("tag_id", tagId);
        check("a client CANNOT read memberships, not even their own", (data ?? []).length === 0);
      }
      check(
        "a client CANNOT take a tag off",
        await writeRefused(parent.from("profile_tags").delete().eq("tag_id", tagId).select()),
      );
      {
        const { data } = await admin.from("profile_tags").select("profile_id").eq("tag_id", tagId);
        check("…the membership is unchanged", (data ?? []).length === 1 && data[0].profile_id === users.parent.profileId);
      }

      // --- the course and everything under it --------------------------------------
      const course = await admin
        .from("learning_modules")
        .insert({ title: `${TAG} course`, position: base, audience: "tag", audience_tag_id: tagId, published: true })
        .select("id")
        .single();
      const cid = course.data?.id;
      if (cid) made.modules.push(cid);
      check("control: admin creates a PUBLISHED course for the tag", Boolean(cid), course.error?.message);
      check(
        "a 'tag' course with no tag is refused",
        Boolean((await admin.from("learning_modules").insert({ title: `${TAG} x`, position: base + 1, audience: "tag" }).select("id")).error),
      );
      check(
        "an 'all' course carrying a tag is refused",
        Boolean(
          (await admin.from("learning_modules").insert({ title: `${TAG} y`, position: base + 2, audience: "all", audience_tag_id: tagId }).select("id"))
            .error,
        ),
      );
      const sec = (await admin.from("learning_sections").insert({ module_id: cid, title: `${TAG} section`, position: 0 }).select("id").single()).data?.id;
      const les = (
        await admin.from("learning_lessons").insert({ module_id: cid, section_id: sec, title: `${TAG} lesson`, position: 0 }).select("id").single()
      ).data?.id;
      const cat = (await admin.from("learning_categories").select("id").limit(1)).data?.[0]?.id;
      const link = await admin.from("learning_module_categories").insert({ module_id: cid, category_id: cat }).select();
      const cover = `${cid}/policytest.png`;
      const up = await admin.storage
        .from("learning-covers")
        .upload(cover, new Blob([PNG], { type: "image/png" }), { upsert: true, contentType: "image/png" });
      if (!up.error) made.covers.push(cover);
      check("control: a section, a lesson, a category link and a cover", Boolean(sec && les && !link.error && !up.error), up.error?.message ?? link.error?.message);

      // The TAGGED client — the control.
      check("the TAGGED client sees the course", await sees(parent, "learning_modules", cid));
      check("…its section", await sees(parent, "learning_sections", sec));
      check("…its lesson", await sees(parent, "learning_lessons", les));
      check("…its cover", await canRead(parent, cover));
      {
        const { data } = await parent.from("learning_module_categories").select("module_id").eq("module_id", cid);
        check("…its category link", (data ?? []).length === 1);
      }

      // The UNTAGGED client.
      await assertCannotSee("the UNTAGGED client CANNOT see the course", parent2, "learning_modules", cid);
      await assertCannotSee("…nor its section", parent2, "learning_sections", sec);
      await assertCannotSee("…nor its lesson (so no playback or thumbnail token is ever minted)", parent2, "learning_lessons", les);
      check("…nor read its cover", !(await canRead(parent2, cover)));
      {
        const { data } = await parent2.from("learning_module_categories").select("module_id").eq("module_id", cid);
        check("…nor its category link", (data ?? []).length === 0);
      }
      check("…nor enrol in it", await writeRefused(parent2.from("learning_enrolments").insert({ module_id: cid }).select()));
      check("…nor record progress on its lesson", await writeRefused(parent2.from("learning_progress").insert({ lesson_id: les }).select()));
      check("control: admin sees the tag course (it exists and is published)", await sees(admin, "learning_modules", cid));
      await assertCannotSee("anon sees nothing", anon, "learning_modules", cid);

      // The tagged client makes progress, then loses the tag.
      const enrol = await parent.from("learning_enrolments").insert({ module_id: cid }).select("id").single();
      const prog = await parent.from("learning_progress").insert({ lesson_id: les }).select("id").single();
      check(
        "control: the tagged client enrols and completes the lesson",
        Boolean(enrol.data?.id && prog.data?.id),
        enrol.error?.message ?? prog.error?.message,
      );
      const off = await admin.from("profile_tags").delete().eq("tag_id", tagId).eq("profile_id", users.parent.profileId).select();
      check("control: admin takes the client's tag off", !off.error && off.data?.length === 1, off.error?.message);
      await assertCannotSee("TAG OFF: the client no longer sees the course", parent, "learning_modules", cid);
      await assertCannotSee("…nor its section", parent, "learning_sections", sec);
      await assertCannotSee("…nor its lesson", parent, "learning_lessons", les);
      // The cover the way the APP serves it: a fresh signed link per page load
      // (lib/media.ts signPhotos). Not a second download() — Supabase's CDN
      // keeps serving an object this same session already fetched, for its
      // cache lifetime, whatever RLS now says. A client who never had access
      // is refused outright (above); a link already handed out lives out its
      // 1 h signature. Removal stops every NEW link at once.
      {
        const signed = await parent.storage.from("learning-covers").createSignedUrl(cover, 60);
        check("…nor get a link to its cover", Boolean(signed.error) && !signed.data?.signedUrl, signed.error ? "" : "a link was signed");
        const { data: readable } = await parent.rpc("learning_cover_is_readable", { object_name: cover });
        check("…and the storage rule says the cover is not theirs", readable === false, `returned ${readable}`);
      }
      check("…but their progress is KEPT", await sees(admin, "learning_progress", prog.data?.id));
      check("…and their enrolment", await sees(admin, "learning_enrolments", enrol.data?.id));

      // Back on: the course and the progress return.
      const back = await admin.from("profile_tags").insert({ tag_id: tagId, profile_id: users.parent.profileId }).select();
      check("control: admin puts the tag back", !back.error, back.error?.message);
      check("TAG BACK: the course is visible again", await sees(parent, "learning_modules", cid));
      check("…with their progress still there", await sees(parent, "learning_progress", prog.data?.id));

      // A different tag does not open it.
      const wrong = await admin.from("profile_tags").insert({ tag_id: other.data?.id, profile_id: users.parent2.profileId }).select();
      check("control: the other client gets a DIFFERENT tag", !wrong.error, wrong.error?.message);
      await assertCannotSee("a different tag does not open the course", parent2, "learning_modules", cid);

      // A tag a course uses cannot be deleted out from under it.
      const del = await admin.from("tags").delete().eq("id", tagId).select();
      check("a tag a course uses CANNOT be deleted (23503)", del.error?.code === "23503", del.error?.code ?? "it was deleted");
      check("…and it is still there", await sees(admin, "tags", tagId));
    } finally {
      if (made.covers.length) await admin.storage.from("learning-covers").remove(made.covers);
      if (made.modules.length) await admin.from("learning_modules").delete().in("id", made.modules);
      if (made.tags.length) await admin.from("tags").delete().in("id", made.tags);
      const leftTags = (await visibleIds(admin, "tags")).ids.filter((id) => made.tags.includes(id));
      const leftCourses = (await visibleIds(admin, "learning_modules")).ids.filter((id) => made.modules.includes(id));
      check("cleanup: this section's tags and courses are gone", leftTags.length === 0 && leftCourses.length === 0);
    }
  }

  // ===========================================================================
  // ACADEMY ACCESS (migration 0032) — the Academy is for current lesson
  // students (by rider), plus manual grants; admin always. ONE function,
  // academy_access(), and the course rule requires it, so courses, sections,
  // lessons (and so video ids, i.e. playback and thumbnail tokens), category
  // links, covers, enrolment and progress writes all follow it.
  //
  // Fixture facts this leans on: each fixture family has ONE active rider with
  // no login of their own, and the fixture staff login is linked to no rider.
  // So both clients have access through their family, and staff has none.
  //
  // Every state change here is to a fixture rider or client and is restored in
  // `finally` from a snapshot taken first; every course and grant is this
  // section's own and is deleted at the end.
  // ===========================================================================
  console.log("\n\n═══ academy access (0032) — lesson students, notice date, grants ═══\n");
  if (!parent2) {
    skip("academy access", "seed-output.json has no parent2 fixture — re-run db:seed");
  } else {
    const TAG = "[policytest-0032]";
    const base = 970000 + Math.floor(Math.random() * 10000) * 10;
    const made = { modules: [], covers: [], grants: [] };
    const VIDEO = "fedcba9876543210fedcba9876543210";
    const PNG = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
      (ch) => ch.charCodeAt(0),
    );
    const sees = async (client, table, id) => (await visibleIds(client, table)).ids.includes(id);
    const access = async (client) => {
      const { data, error } = await client.rpc("academy_access");
      return error ? `error: ${error.message}` : data;
    };
    const minutes = (n) => new Date(Date.now() + n * 60_000).toISOString();
    const riderState = async (id) =>
      (await admin.from("riders").select("active, profile_id, lessons_end_at").eq("id", id).single()).data;
    const familyStatus = async (id) => (await admin.from("families").select("status").eq("id", id).single()).data?.status;
    const setRider = (id, fields) => admin.from("riders").update(fields).eq("id", id).select("id");
    const setFamily = (id, status) => admin.from("families").update({ status }).eq("id", id).select("id");

    const snapshot = {
      rider: await riderState(riderId),
      controlRider: await riderState(controlRiderId),
      family: await familyStatus(familyId),
      controlFamily: await familyStatus(controlFamilyId),
    };

    try {
      check(
        "control: both fixture riders are active with no login and no lessons-end; both clients not inactive",
        snapshot.rider?.active === true &&
          snapshot.controlRider?.active === true &&
          !snapshot.rider?.profile_id &&
          !snapshot.controlRider?.profile_id &&
          !snapshot.rider?.lessons_end_at &&
          !snapshot.controlRider?.lessons_end_at &&
          snapshot.family !== "inactive" &&
          snapshot.controlFamily !== "inactive",
        JSON.stringify(snapshot),
      );

      // --- the rule, per login --------------------------------------------------
      check("admin has Academy access", (await access(admin)) === true, String(await access(admin)));
      check("control: a client whose family has a current student has access", (await access(parent)) === true, String(await access(parent)));
      check("control: the other client too", (await access(parent2)) === true);
      check("staff with no rider and no grant has NO access", (await access(staff)) === false, String(await access(staff)));

      // --- a published course with everything under it -------------------------
      const course = await admin
        .from("learning_modules")
        .insert({ title: `${TAG} course`, position: base, audience: "all", published: true })
        .select("id")
        .single();
      const cid = course.data?.id;
      if (cid) made.modules.push(cid);
      const sec = (await admin.from("learning_sections").insert({ module_id: cid, title: `${TAG} section`, position: 0 }).select("id").single()).data?.id;
      const lessonRow = async (position, extra = {}) =>
        (
          await admin
            .from("learning_lessons")
            .insert({ module_id: cid, section_id: sec, title: `${TAG} lesson ${position}`, position, ...extra })
            .select("id")
            .single()
        ).data?.id;
      const les = await lessonRow(0, { video_provider: "cloudflare_stream", video_id: VIDEO });
      const les2 = await lessonRow(1);
      const cat = (await admin.from("learning_categories").select("id").limit(1)).data?.[0]?.id;
      const link = await admin.from("learning_module_categories").insert({ module_id: cid, category_id: cat }).select();
      const cover = `${cid}/policytest.png`;
      const up = await admin.storage
        .from("learning-covers")
        .upload(cover, new Blob([PNG], { type: "image/png" }), { upsert: true, contentType: "image/png" });
      if (!up.error) made.covers.push(cover);
      check(
        "control: admin makes a published course, section, two lessons, a category link and a cover",
        Boolean(cid && sec && les && les2 && !link.error && !up.error),
        course.error?.message ?? link.error?.message ?? up.error?.message,
      );

      const videoIdFor = async (client) =>
        ((await client.from("learning_lessons").select("id, video_id").eq("id", les)).data ?? [])[0]?.video_id ?? null;
      const categoryLinks = async (client) =>
        ((await client.from("learning_module_categories").select("module_id").eq("module_id", cid)).data ?? []).length;
      // The cover the way the app serves it: a fresh signed link per page load.
      const coverLink = async (client) => {
        const signed = await client.storage.from("learning-covers").createSignedUrl(cover, 60);
        return !signed.error && Boolean(signed.data?.signedUrl);
      };
      const coverRule = async (client) => (await client.rpc("learning_cover_is_readable", { object_name: cover })).data;

      check("WITH ACCESS: the client sees the course", await sees(parent, "learning_modules", cid));
      check("…its section", await sees(parent, "learning_sections", sec));
      check(
        "…its lesson and the lesson's video id (what a playback or thumbnail token is minted from)",
        (await videoIdFor(parent)) === VIDEO,
      );
      check("…its category link", (await categoryLinks(parent)) === 1);
      check("…a link to its cover", await coverLink(parent));

      await assertCannotSee("staff with no access CANNOT see the course", staff, "learning_modules", cid);
      await assertCannotSee("…nor its section", staff, "learning_sections", sec);
      check("…nor the lesson's video id", (await videoIdFor(staff)) === null);
      check("…nor a link to its cover", !(await coverLink(staff)));
      check("admin sees the course", await sees(admin, "learning_modules", cid));

      const enrol = await parent.from("learning_enrolments").insert({ module_id: cid }).select("id").single();
      const prog = await parent.from("learning_progress").insert({ lesson_id: les }).select("id").single();
      check(
        "control: with access the client enrols and completes a lesson",
        Boolean(enrol.data?.id && prog.data?.id),
        enrol.error?.message ?? prog.error?.message,
      );

      // --- the lessons-end date passes -----------------------------------------
      const ended = await setRider(riderId, { lessons_end_at: minutes(-1) });
      check("control: admin sets the student's lessons-end a minute ago", !ended.error && ended.data?.length === 1, ended.error?.message);
      check("LESSONS ENDED: the family login has NO access", (await access(parent)) === false, String(await access(parent)));
      await assertCannotSee("…cannot see the course", parent, "learning_modules", cid);
      await assertCannotSee("…nor its section", parent, "learning_sections", sec);
      check("…nor the lesson's video id (asked for by its id)", (await videoIdFor(parent)) === null);
      check("…nor the category link", (await categoryLinks(parent)) === 0);
      check("…nor get a link to its cover", !(await coverLink(parent)));
      check("…and the storage rule says the cover is not theirs", (await coverRule(parent)) === false);
      check(
        "…nor record progress on another lesson",
        await writeRefused(parent.from("learning_progress").insert({ lesson_id: les2 }).select()),
      );
      check("…but their progress row is KEPT", await sees(admin, "learning_progress", prog.data?.id));
      check("…and their enrolment", await sees(admin, "learning_enrolments", enrol.data?.id));
      check(
        "control: the other family is unaffected",
        (await access(parent2)) === true && (await sees(parent2, "learning_modules", cid)),
      );

      const moved = await setRider(riderId, { lessons_end_at: minutes(60 * 24 * 30) });
      check("control: admin moves the lessons-end 30 days ahead", !moved.error && moved.data?.length === 1, moved.error?.message);
      check("DATE IN THE FUTURE: access is back", (await access(parent)) === true);
      check("…the course is visible again", await sees(parent, "learning_modules", cid));
      check("…with their progress intact", await sees(parent, "learning_progress", prog.data?.id));
      check("…and their enrolment", await sees(parent, "learning_enrolments", enrol.data?.id));
      await setRider(riderId, { lessons_end_at: snapshot.rider.lessons_end_at });

      // --- a client marked inactive, a rider not riding -------------------------
      const inactive = await setFamily(controlFamilyId, "inactive");
      check("control: admin marks the other client inactive", !inactive.error && inactive.data?.length === 1, inactive.error?.message);
      check("CLIENT INACTIVE: no access, though no lessons-end is set", (await access(parent2)) === false);
      await assertCannotSee("…cannot see the course", parent2, "learning_modules", cid);
      check("…cannot enrol", await writeRefused(parent2.from("learning_enrolments").insert({ module_id: cid }).select()));
      check("…cannot record progress", await writeRefused(parent2.from("learning_progress").insert({ lesson_id: les }).select()));
      {
        const { data } = await admin
          .from("learning_enrolments")
          .select("id")
          .eq("module_id", cid)
          .eq("profile_id", users.parent2.profileId);
        check("…and no enrolment was written", (data ?? []).length === 0, `${data?.length} row(s)`);
      }
      await setFamily(controlFamilyId, snapshot.controlFamily);
      check("control: status restored, access back", (await access(parent2)) === true);

      const stopped = await setRider(controlRiderId, { active: false });
      check("control: admin marks the other rider not riding", !stopped.error && stopped.data?.length === 1, stopped.error?.message);
      check("RIDER NOT RIDING: the family has no access", (await access(parent2)) === false);
      await assertCannotSee("…cannot see the course", parent2, "learning_modules", cid);
      await setRider(controlRiderId, { active: true });
      check("control: rider back, access back", (await access(parent2)) === true);

      // --- a rider with their own login ----------------------------------------
      // Adult student: the rider linked to a client login gets it on THAT login.
      const own = await setRider(controlRiderId, { profile_id: users.parent2.profileId });
      check("control: admin links the other rider to the other client's login", !own.error && own.data?.length === 1, own.error?.message);
      check("ADULT STUDENT: the rider's own login has access", (await access(parent2)) === true);
      check("…and sees the course", await sees(parent2, "learning_modules", cid));

      // Working student: the same rider linked to a STAFF login instead.
      const working = await setRider(controlRiderId, { profile_id: users.staff.profileId });
      check(
        "control: admin links that rider to the staff login instead",
        !working.error && working.data?.length === 1,
        working.error?.message,
      );
      check("WORKING STUDENT: staff linked as a rider has access", (await access(staff)) === true);
      check("…and sees the course", await sees(staff, "learning_modules", cid));
      check("…and the lesson's video id", (await videoIdFor(staff)) === VIDEO);
      check(
        "a family whose only rider has their own login gets NO access through that rider",
        (await access(parent2)) === false,
      );
      await assertCannotSee("…and cannot see the course", parent2, "learning_modules", cid);
      await setRider(controlRiderId, { profile_id: snapshot.controlRider.profile_id });
      check(
        "control: link removed — staff loses access, the family gets it back",
        (await access(staff)) === false && (await access(parent2)) === true,
      );

      // --- grants by hand -------------------------------------------------------
      const grant = await admin
        .from("academy_grants")
        .insert({ profile_id: users.staff.profileId, note: `${TAG} grant` })
        .select("id, granted_by")
        .single();
      if (grant.data?.id) made.grants.push(grant.data.id);
      check("control: admin grants staff access with no end", Boolean(grant.data?.id), grant.error?.message);
      check(
        "…and the grant records who granted it",
        grant.data?.granted_by === users.admin.profileId,
        String(grant.data?.granted_by),
      );
      check("GRANT: staff now has access", (await access(staff)) === true);
      check("…and sees the course", await sees(staff, "learning_modules", cid));
      check("a login reads its own grant", await sees(staff, "academy_grants", grant.data?.id));
      await assertCannotSee("a client CANNOT read someone else's grant", parent, "academy_grants", grant.data?.id);
      check(
        "a client CANNOT grant themselves access",
        await writeRefused(parent.from("academy_grants").insert({ profile_id: users.parent.profileId }).select()),
      );
      check(
        "staff CANNOT change their own grant",
        await writeRefused(staff.from("academy_grants").update({ ends_at: minutes(-1) }).eq("id", grant.data?.id).select()),
      );
      check(
        "staff CANNOT delete their own grant",
        await writeRefused(staff.from("academy_grants").delete().eq("id", grant.data?.id).select()),
      );
      {
        const { data } = await admin.from("academy_grants").select("ends_at").eq("id", grant.data?.id).single();
        check("…the grant is unchanged", data?.ends_at === null, String(data?.ends_at));
      }

      const ahead = await admin.from("academy_grants").update({ ends_at: minutes(60) }).eq("id", grant.data?.id).select("id");
      check("control: admin gives the grant an end an hour ahead", !ahead.error && ahead.data?.length === 1, ahead.error?.message);
      check("…staff still has access before it", (await access(staff)) === true);
      const over = await admin.from("academy_grants").update({ ends_at: minutes(-1) }).eq("id", grant.data?.id).select("id");
      check("control: admin moves the grant's end to a minute ago", !over.error && over.data?.length === 1, over.error?.message);
      check("GRANT ENDED: staff has no access", (await access(staff)) === false);
      await assertCannotSee("…and cannot see the course", staff, "learning_modules", cid);
      check("…the ended grant is still on record", await sees(admin, "academy_grants", grant.data?.id));

      // --- guards on the lessons-end date ---------------------------------------
      check(
        "a client CANNOT set lessons-end on their own rider",
        await writeRefused(
          parent.from("riders").update({ lessons_end_at: minutes(60 * 24 * 365) }).eq("id", riderId).select(),
        ),
      );
      check(
        "staff CANNOT set a rider's lessons-end",
        await writeRefused(staff.from("riders").update({ lessons_end_at: minutes(-1) }).eq("id", riderId).select()),
      );
      check(
        "…the rider's lessons-end is unchanged",
        (await riderState(riderId))?.lessons_end_at === snapshot.rider.lessons_end_at,
      );

      // --- drafts stay admin-only, access or not --------------------------------
      const draft = await admin
        .from("learning_modules")
        .insert({ title: `${TAG} draft`, position: base + 1, audience: "all", published: false })
        .select("id")
        .single();
      if (draft.data?.id) made.modules.push(draft.data.id);
      check("control: admin creates and reads a draft", await sees(admin, "learning_modules", draft.data?.id));
      await assertCannotSee("a client WITH access CANNOT see a draft", parent, "learning_modules", draft.data?.id);
    } finally {
      for (const [id, s] of [
        [riderId, snapshot.rider],
        [controlRiderId, snapshot.controlRider],
      ]) {
        if (s) await setRider(id, { active: s.active, profile_id: s.profile_id, lessons_end_at: s.lessons_end_at });
      }
      if (snapshot.family) await setFamily(familyId, snapshot.family);
      if (snapshot.controlFamily) await setFamily(controlFamilyId, snapshot.controlFamily);
      if (made.grants.length) await admin.from("academy_grants").delete().in("id", made.grants);
      if (made.covers.length) await admin.storage.from("learning-covers").remove(made.covers);
      if (made.modules.length) await admin.from("learning_modules").delete().in("id", made.modules);
      const restored =
        JSON.stringify(await riderState(riderId)) === JSON.stringify(snapshot.rider) &&
        JSON.stringify(await riderState(controlRiderId)) === JSON.stringify(snapshot.controlRider) &&
        (await familyStatus(familyId)) === snapshot.family &&
        (await familyStatus(controlFamilyId)) === snapshot.controlFamily;
      check("cleanup: fixture riders and clients restored exactly", restored);
      const leftCourses = (await visibleIds(admin, "learning_modules")).ids.filter((id) => made.modules.includes(id));
      const leftGrants = (await visibleIds(admin, "academy_grants")).ids.filter((id) => made.grants.includes(id));
      check("cleanup: this section's courses and grants are gone", leftCourses.length === 0 && leftGrants.length === 0);
    }
  }

  // ===========================================================================
  // INVITE TAGS (migration 0031) — the tags an invite carries, copied onto the
  // new profile at claim. Admin only. (The claim itself runs server-side with
  // the service role; its rule — tags from this table, for this invite, never
  // from the claimant — is in app/invite/[token]/actions.ts and is exercised
  // on a production build, not here.)
  // ===========================================================================
  console.log("\n\n═══ invite tags (0031) — tags an invite carries ═══\n");
  {
    const TAG = "[policytest-0031]";
    const made = { tags: [], invites: [] };
    try {
      const tag = await admin.from("tags").insert({ name: `${TAG} ${Date.now()}` }).select("id").single();
      if (tag.data?.id) made.tags.push(tag.data.id);
      const tag2 = await admin.from("tags").insert({ name: `${TAG} second ${Date.now()}` }).select("id").single();
      if (tag2.data?.id) made.tags.push(tag2.data.id);
      const invite = await admin
        .from("invites")
        .insert({ role: "parent", full_name: `${TAG} invitee`, expires_at: new Date(Date.now() + 86_400_000).toISOString() })
        .select("id")
        .single();
      if (invite.data?.id) made.invites.push(invite.data.id);
      const inviteId = invite.data?.id;
      check("control: admin makes two tags and an invite", Boolean(tag.data?.id && tag2.data?.id && inviteId), tag.error?.message ?? invite.error?.message);

      const link = await admin.from("invite_tags").insert({ invite_id: inviteId, tag_id: tag.data?.id }).select("invite_id, tag_id");
      check("control: admin puts a tag on the invite", !link.error && link.data?.length === 1, link.error?.message);
      const linked = async (client) => (await client.from("invite_tags").select("tag_id").eq("invite_id", inviteId)).data ?? [];
      check("control: admin reads it back", (await linked(admin)).length === 1);

      check("a client CANNOT read an invite's tags", (await linked(parent)).length === 0);
      check("staff CANNOT read an invite's tags", (await linked(staff)).length === 0);
      check("anon CANNOT read an invite's tags", (await linked(anon)).length === 0);
      check(
        "a client CANNOT put a tag on an invite",
        await writeRefused(parent.from("invite_tags").insert({ invite_id: inviteId, tag_id: tag2.data?.id }).select()),
      );
      check(
        "a client CANNOT take a tag off an invite",
        await writeRefused(parent.from("invite_tags").delete().eq("invite_id", inviteId).select()),
      );
      check("…the invite's tags are unchanged", (await linked(admin)).map((r) => r.tag_id).join() === tag.data?.id);

      // Cascades: deleting the tag drops the link; deleting the invite drops its links.
      await admin.from("invite_tags").insert({ invite_id: inviteId, tag_id: tag2.data?.id });
      check("control: the invite now carries two tags", (await linked(admin)).length === 2);
      await admin.from("tags").delete().eq("id", tag2.data?.id);
      check("deleting a tag removes it from the invite", (await linked(admin)).map((r) => r.tag_id).join() === tag.data?.id);
      await admin.from("invites").delete().eq("id", inviteId);
      const { data: orphan } = await admin.from("invite_tags").select("tag_id").eq("invite_id", inviteId);
      check("deleting the invite removes its tags", (orphan ?? []).length === 0);
    } finally {
      if (made.invites.length) await admin.from("invites").delete().in("id", made.invites);
      if (made.tags.length) await admin.from("tags").delete().in("id", made.tags);
      const left = (await visibleIds(admin, "tags")).ids.filter((id) => made.tags.includes(id));
      check("cleanup: this section's tags and invites are gone", left.length === 0);
    }
  }

  // ===========================================================================
  // INVITE HORSES (migration 0034) — the horses a boarder's invite carries; the
  // claim sets their owner to the invite's family. Admin only, like invite
  // tags. (The claim's rule — horses from this table, for this invite, given
  // only to its own family — is in app/invite/[token]/actions.ts and is
  // exercised end to end in a browser, not here.)
  // ===========================================================================
  console.log("\n\n═══ invite horses (0034) — horses a boarder's invite carries ═══\n");
  {
    const TAG = "[policytest-0034]";
    const made = { horses: [], invites: [] };
    try {
      const horse = await admin.from("horses").insert({ name: `${TAG} horse ${Date.now()}` }).select("id, owner_family_id").single();
      if (horse.data?.id) made.horses.push(horse.data.id);
      const horse2 = await admin.from("horses").insert({ name: `${TAG} second ${Date.now()}` }).select("id").single();
      if (horse2.data?.id) made.horses.push(horse2.data.id);
      const invite = await admin
        .from("invites")
        .insert({ role: "parent", family_id: familyId, full_name: `${TAG} boarder`, expires_at: new Date(Date.now() + 86_400_000).toISOString() })
        .select("id")
        .single();
      if (invite.data?.id) made.invites.push(invite.data.id);
      const inviteId = invite.data?.id;
      check(
        "control: admin makes two horses and a client invite",
        Boolean(horse.data?.id && horse2.data?.id && inviteId),
        horse.error?.message ?? horse2.error?.message ?? invite.error?.message,
      );

      const link = await admin.from("invite_horses").insert({ invite_id: inviteId, horse_id: horse.data?.id }).select("invite_id, horse_id");
      check("control: admin puts a horse on the invite", !link.error && link.data?.length === 1, link.error?.message);
      const linked = async (client) => (await client.from("invite_horses").select("horse_id").eq("invite_id", inviteId)).data ?? [];
      check("control: admin reads it back", (await linked(admin)).length === 1);

      check("a client CANNOT read an invite's horses", (await linked(parent)).length === 0);
      check("staff CANNOT read an invite's horses", (await linked(staff)).length === 0);
      check("anon CANNOT read an invite's horses", (await linked(anon)).length === 0);
      check(
        "a client CANNOT put a horse on an invite (even one to their own family)",
        await writeRefused(parent.from("invite_horses").insert({ invite_id: inviteId, horse_id: horse2.data?.id }).select()),
      );
      check(
        "staff CANNOT put a horse on an invite",
        await writeRefused(staff.from("invite_horses").insert({ invite_id: inviteId, horse_id: horse2.data?.id }).select()),
      );
      check(
        "a client CANNOT take a horse off an invite",
        await writeRefused(parent.from("invite_horses").delete().eq("invite_id", inviteId).select()),
      );
      check("…the invite's horses are unchanged", (await linked(admin)).map((r) => r.horse_id).join() === horse.data?.id);
      const { data: still } = await admin.from("horses").select("owner_family_id").eq("id", horse.data?.id).single();
      check("…and carrying a horse on an invite does not change its owner", still?.owner_family_id === null);

      // Cascades: deleting the horse drops the link; deleting the invite drops its links.
      await admin.from("invite_horses").insert({ invite_id: inviteId, horse_id: horse2.data?.id });
      check("control: the invite now carries two horses", (await linked(admin)).length === 2);
      await admin.from("horses").delete().eq("id", horse2.data?.id);
      check("deleting a horse removes it from the invite", (await linked(admin)).map((r) => r.horse_id).join() === horse.data?.id);
      await admin.from("invites").delete().eq("id", inviteId);
      const { data: orphan } = await admin.from("invite_horses").select("horse_id").eq("invite_id", inviteId);
      check("deleting the invite removes its horses", (orphan ?? []).length === 0);
    } finally {
      if (made.invites.length) await admin.from("invites").delete().in("id", made.invites);
      if (made.horses.length) await admin.from("horses").delete().in("id", made.horses);
      const left = (await visibleIds(admin, "horses")).ids.filter((id) => made.horses.includes(id));
      check("cleanup: this section's horses and invites are gone", left.length === 0);
    }
  }

  // ===========================================================================
  // STANDING GUARD — function exposure
  //
  // Data-driven from the migrations, so it covers functions added later without
  // anyone remembering to write a test. Replaces the hand-written per-primitive
  // assertions that only existed for the three helpers someone thought of.
  // ===========================================================================
  console.log("\n\n═══ STANDING GUARD — no internal function is reachable over RPC ═══\n");
  {
    const inventory = parseMigrationFunctions();
    const exposable = inventory.filter((fn) => !fn.returnsTrigger);

    check(
      "the migrations were parsed and functions were found",
      exposable.length >= 10,
      `found ${exposable.length}`,
    );

    const internal = exposable.filter(
      (fn) => fn.revokedFrom.has("anon") && fn.revokedFrom.has("authenticated") && !fn.grantedTo.has("authenticated"),
    );
    const entryPoints = exposable.filter((fn) => fn.grantedTo.has("authenticated"));
    const unclassified = exposable.filter(
      (fn) =>
        !internal.includes(fn) && !entryPoints.includes(fn) && !EXPOSED_BY_DESIGN.has(fn.name),
    );

    console.log(
      `  inventory: ${internal.length} internal, ${entryPoints.length} entry point(s), ` +
        `${exposable.length - internal.length - entryPoints.length} exposed-by-design, ` +
        `${inventory.length - exposable.length} trigger function(s) skipped`,
    );

    // A new function that is neither locked down nor consciously allowlisted is
    // a decision nobody made. Fail rather than default to exposed.
    check(
      "every public function is classified — no new one silently defaults to exposed",
      unclassified.length === 0,
      unclassified.length > 0
        ? `unclassified: ${unclassified.map((f) => f.name).join(", ")} — revoke it, grant it, or add it to EXPOSED_BY_DESIGN`
        : "",
    );

    check(
      "the known internal primitives are all classified as internal",
      ["backfill_book_rider", "notify_rider_family", "notify_admins"].every((name) =>
        internal.some((fn) => fn.name === name),
      ),
      `internal: ${internal.map((f) => f.name).join(", ")}`,
    );

    // --- internal primitives must bounce off the privilege, for both roles ---
    for (const fn of internal) {
      const args = Object.fromEntries(fn.args.map((name) => [name, null]));

      for (const [label, client] of [
        ["parent", parent],
        ["anon", anon],
      ]) {
        const { error } = await client.rpc(fn.name, args);
        check(
          `${label} CANNOT execute ${fn.name}() — internal`,
          blockedAtTheDoor(error),
          error
            ? `it ran and returned ${error.code}: ${error.message}`
            : "no error at all — the function executed",
        );
      }
    }

    // --- entry points must remain reachable for an authorised caller --------
    //
    // POSITIVE CONTROL for the block above: if a revoke were somehow applied to
    // everything, every "cannot execute" assertion would pass while the app was
    // completely broken. These prove the check discriminates.
    for (const fn of entryPoints) {
      const args = Object.fromEntries(fn.args.map((name) => [name, null]));
      const { error } = await admin.rpc(fn.name, args);
      check(
        `admin CAN reach ${fn.name}() — entry point`,
        !blockedAtTheDoor(error),
        error ? `blocked: ${error.code} ${error.message}` : "",
      );
    }

    // --- NOTHING is executable signed-out -----------------------------------
    //
    // Every SECURITY DEFINER function in `public` runs with its owner's
    // privileges and therefore bypasses RLS on everything it touches. Postgres
    // grants EXECUTE to PUBLIC by default, and Supabase ships a SEPARATE
    // default grant to anon and authenticated — so for three phases every
    // function nobody had explicitly closed was callable by a signed-out
    // caller. `db:advisor` found 26 of them (splinter lint 0028); migration
    // 0015 closed the default and re-granted only what a signed-in session
    // calls.
    //
    // This is the assertion that stops it drifting back. It is behavioural and
    // data-driven for the same reason as the classification guard above: a
    // function added in a later phase is covered without anyone remembering to
    // write a test for it.
    //
    // Trigger functions are included deliberately. PostgREST will not route to
    // them today, which is a property of PostgREST rather than of our grants —
    // so "blocked" is asserted, not assumed.
    for (const fn of inventory) {
      const args = Object.fromEntries(fn.args.map((name) => [name, null]));
      const { error } = await anon.rpc(fn.name, args);
      check(
        `anon CANNOT execute ${fn.name}() — no definer function is reachable signed-out`,
        blockedAtTheDoor(error),
        error
          ? `it ran and returned ${error.code}: ${error.message}`
          : "no error at all — the function executed for a signed-out caller",
      );
    }

    // --- and the policy helpers must stay callable, or RLS denies everything -
    for (const name of ["current_role", "current_family", "current_profile"]) {
      const { error } = await parent.rpc(name);
      check(
        `parent CAN reach ${name}() — required by RLS policies`,
        !blockedAtTheDoor(error),
        error ? `blocked: ${error.code} ${error.message}` : "",
      );
    }
  }

  // ===========================================================================
  // OPS DELETE GATE (migration 0024). Delete on supplies, troughs, blanket and
  // turnout plans is admin or the manage_horses flag — no longer any staff.
  // Each table: control (the row exists), deny (unflagged staff, client),
  // re-read unchanged, then the flagged staff member and admin CAN delete.
  // The flag is granted to the fixture staff profile and ALWAYS revoked.
  // ===========================================================================
  console.log("\n\n═══ ops delete gate (0024) — admin or manage_horses only ═══\n");
  {
    const staffProfileId = users.staff.profileId;
    const ownedHorse = fixtures.horses?.owned?.id ?? null;
    const TAG = "[policytest-0024]";
    const setFlag = (on) =>
      admin.from("profiles").update({ manage_horses: on }).eq("id", staffProfileId);
    const exists = async (table, id) =>
      ((await admin.from(table).select("id").eq("id", id)).data ?? []).length === 1;

    // Each maker returns a fresh row id, created by admin under RLS.
    const makers = {
      supply_items: async () =>
        (await admin.from("supply_items")
          .insert({ name: `${TAG} item`, scope: "boarder", family_id: users.parent.familyId, status: "needed" })
          .select("id").single()).data?.id,
      water_sources: async () =>
        (await admin.from("water_sources").insert({ name: `${TAG} trough` }).select("id").single()).data?.id,
      blanket_plans: async () =>
        (await admin.from("blanket_plans")
          .upsert({ horse_id: ownedHorse, notes: TAG }, { onConflict: "horse_id" })
          .select("id").single()).data?.id,
      turnout_plans: async () =>
        (await admin.from("turnout_plans")
          .upsert({ horse_id: ownedHorse, notes: TAG }, { onConflict: "horse_id" })
          .select("id").single()).data?.id,
    };

    try {
      await setFlag(false);
      for (const [table, make] of Object.entries(makers)) {
        const id = await make();
        check(`control: admin created a ${table} row`, Boolean(id));
        if (!id) continue;

        check(
          `unflagged staff CANNOT delete ${table}`,
          await writeRefused(staff.from(table).delete().eq("id", id).select()),
        );
        check(
          `client CANNOT delete ${table} (their own boarder item / horse plan)`,
          await writeRefused(parent.from(table).delete().eq("id", id).select()),
        );
        check(`…the ${table} row is unchanged`, await exists(table, id));

        await setFlag(true);
        check(
          `staff WITH manage_horses CAN delete ${table}`,
          !(await writeRefused(staff.from(table).delete().eq("id", id).select())),
        );
        check(`…and it is gone`, !(await exists(table, id)));
        await setFlag(false);

        const second = await make();
        check(
          `admin CAN delete ${table}`,
          Boolean(second) && !(await writeRefused(admin.from(table).delete().eq("id", second).select())),
        );
      }
    } finally {
      await setFlag(false);
      await admin.from("supply_items").delete().like("name", `${TAG}%`);
      await admin.from("water_sources").delete().like("name", `${TAG}%`);
      if (ownedHorse) {
        await admin.from("blanket_plans").delete().eq("horse_id", ownedHorse).eq("notes", TAG);
        await admin.from("turnout_plans").delete().eq("horse_id", ownedHorse).eq("notes", TAG);
      }
    }
  }

  // ===========================================================================
  // LESSON SERIES (migration 0025) — a horse per occurrence, and recurring
  // enrolment. Everything lives in 2099 on an INACTIVE template of this
  // section's own, with instances inserted by hand: generate_lesson_instances
  // is never called here, because it would materialise the barn's REAL
  // templates. book_enrolments only books enrolments into instances of their
  // own template, so it touches nothing but these rows.
  // Cancellation is done AS ADMIN: a client cancelling notifies every admin,
  // the barn owner included, and "does a cancelled week detach" does not
  // depend on who cancelled it.
  // ===========================================================================
  console.log("\n\n═══ lesson series (0025) — enrolment, cadence, horse per occurrence ═══\n");
  {
    const TAG = "[policytest-0025]";
    const ownedHorse = fixtures.horses?.owned?.id ?? null;
    const riderA = riderId; // the parent family's rider
    const riderB = controlRiderId; // the control family's rider
    const made = { template: null, instances: [], riderC: null };

    // Six consecutive Mondays in 2099 (isodow 1).
    const weeks = ["2099-01-05", "2099-01-12", "2099-01-19", "2099-01-26", "2099-02-02", "2099-02-09"];
    const rowsFor = async (rider) =>
      (
        await admin
          .from("lesson_riders")
          .select("id, instance_id, status, horse_id, enrolment_id")
          .eq("rider_id", rider)
          .in("instance_id", made.instances)
      ).data ?? [];
    const weekOf = (row) => weeks[made.instances.indexOf(row.instance_id)];
    const book = () => admin.rpc("book_enrolments", { from_date: "2099-01-01", through_date: "2099-03-31" });
    const enrolRow = (rider, interval, extra = {}) => ({
      template_id: made.template,
      rider_id: rider,
      interval_weeks: interval,
      anchor_date: weeks[0],
      ...extra,
    });

    try {
      const tpl = await admin
        .from("lesson_templates")
        .insert({ weekday: 1, start_time: "05:15", duration_min: 45, type: "group", max_riders: 2, active: false })
        .select("id")
        .single();
      made.template = tpl.data?.id ?? null;
      check("control: admin created this section's (inactive) slot", Boolean(made.template), tpl.error?.message);

      for (const date of weeks) {
        const ins = await admin
          .from("lesson_instances")
          .insert({
            template_id: made.template,
            date,
            start_time: "05:15",
            duration_min: 45,
            type: "group",
            max_riders: 2,
            notes: TAG,
          })
          .select("id")
          .single();
        if (ins.data?.id) made.instances.push(ins.data.id);
      }
      check("control: six weekly instances exist", made.instances.length === 6, `made ${made.instances.length}`);

      // --- writes are admin-only ---------------------------------------------
      for (const [label, client] of [["staff", staff], ["client", parent]]) {
        check(
          `${label} CANNOT create an enrolment`,
          await writeRefused(client.from("lesson_enrolments").insert(enrolRow(riderA, 1)).select()),
        );
      }
      const wrongDay = await admin
        .from("lesson_enrolments")
        .insert(enrolRow(riderA, 1, { anchor_date: "2099-01-06" }))
        .select();
      check(
        "an anchor off the slot's weekday is refused (23514)",
        wrongDay.error?.code === "23514",
        wrongDay.error?.code ?? "accepted",
      );

      const e1 = (await admin.from("lesson_enrolments").insert(enrolRow(riderA, 1)).select("id").single()).data?.id;
      const e2 = (
        await admin
          .from("lesson_enrolments")
          .insert(enrolRow(riderB, 2, { horse_id: ownedHorse }))
          .select("id")
          .single()
      ).data?.id;
      check("control: admin enrolled A weekly and B every two weeks", Boolean(e1 && e2));

      for (const [label, client] of [["staff", staff], ["client", parent]]) {
        check(
          `${label} CANNOT update an enrolment`,
          await writeRefused(client.from("lesson_enrolments").update({ interval_weeks: 3 }).eq("id", e1).select()),
        );
        check(
          `${label} CANNOT delete an enrolment`,
          await writeRefused(client.from("lesson_enrolments").delete().eq("id", e1).select()),
        );
      }
      {
        const { data } = await admin.from("lesson_enrolments").select("interval_weeks").eq("id", e1).single();
        check("…the enrolment is unchanged", data?.interval_weeks === 1);
      }
      {
        const { error } = await parent.rpc("book_enrolments", { from_date: "2099-01-01", through_date: "2099-03-31" });
        check("client CANNOT call book_enrolments", Boolean(error), "no error raised");
      }

      // --- cadence ------------------------------------------------------------
      const booked = await book();
      check(
        "control: admin CAN book enrolments (6 weekly + 3 fortnightly)",
        !booked.error && booked.data === 9,
        `booked ${booked.data} ${booked.error?.message ?? ""}`,
      );
      const a = await rowsFor(riderA);
      const b = await rowsFor(riderB);
      check("weekly: A is in all six weeks", a.length === 6, `A in ${a.length}`);
      check(
        "every two weeks: B is in weeks 1, 3 and 5 only",
        JSON.stringify(b.map(weekOf).sort()) === JSON.stringify([weeks[0], weeks[2], weeks[4]]),
        b.map(weekOf).sort().join(","),
      );
      check("B's rows carry the series' usual horse", b.length > 0 && b.every((r) => r.horse_id === ownedHorse));
      check("every series row names its enrolment", [...a, ...b].every((r) => r.enrolment_id));
      check("booking again books nothing", (await book()).data === 0);

      // --- visibility -----------------------------------------------------------
      check(
        "control: client reads their own rider's enrolment",
        (await visibleIds(parent, "lesson_enrolments")).ids.includes(e1),
      );
      await assertCannotSee("client CANNOT read the control family's enrolment", parent, "lesson_enrolments", e2);

      // --- horse per occurrence ------------------------------------------------
      const aWeek2 = a.find((r) => weekOf(r) === weeks[1]);
      const aWeek3 = a.find((r) => weekOf(r) === weeks[2]);
      const setHorse = await admin
        .from("lesson_riders")
        .update({ horse_id: ownedHorse })
        .eq("id", aWeek2.id)
        .select("id");
      check(
        "control: admin sets a horse on ONE occurrence",
        !setHorse.error && setHorse.data?.length === 1,
        setHorse.error?.message,
      );
      {
        const after = await rowsFor(riderA);
        const withHorse = after.filter((r) => r.horse_id === ownedHorse).map((r) => r.id);
        check("…only that row has it", withHorse.length === 1 && withHorse[0] === aWeek2.id, withHorse.join(","));
        const { data } = await admin.from("lesson_enrolments").select("horse_id").eq("id", e1).single();
        check("…the series' usual horse is untouched", data?.horse_id === null);
      }
      {
        const attempt = await parent.from("lesson_riders").update({ horse_id: null }).eq("id", aWeek2.id).select();
        check(
          "client CANNOT change the horse on their own rider's booking (42501)",
          attempt.error?.code === "42501",
          attempt.error?.code ?? "accepted",
        );
        const { data } = await admin.from("lesson_riders").select("horse_id").eq("id", aWeek2.id).single();
        check("…the horse is unchanged", data?.horse_id === ownedHorse);
      }

      // --- a cancelled week stays cancelled and stays in the series -------------
      await admin
        .from("lesson_riders")
        .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
        .eq("id", aWeek3.id);
      await book();
      {
        const { data } = await admin.from("lesson_riders").select("status, enrolment_id").eq("id", aWeek3.id).single();
        check("a cancelled week is NOT re-booked by the series", data?.status === "cancelled");
        check("…and keeps its enrolment (it does not detach)", data?.enrolment_id === e1);
        const week4 = (await rowsFor(riderA)).find((r) => weekOf(r) === weeks[3]);
        check("…the next week is still booked", week4?.status === "booked");
      }

      // --- capacity: a third rider into a two-seat slot -------------------------
      const c = await admin
        .from("riders")
        .insert({ family_id: users.parent.familyId, name: `${TAG} rider C` })
        .select("id")
        .single();
      made.riderC = c.data?.id ?? null;
      await admin.from("lesson_enrolments").insert(enrolRow(made.riderC, 1));
      await book();
      {
        const cWeeks = (await rowsFor(made.riderC)).map(weekOf);
        check("capacity: C is NOT forced into week 1 (A and B fill it)", !cWeeks.includes(weeks[0]), cWeeks.join(","));
        check("capacity: C IS booked into week 2 (one seat free)", cWeeks.includes(weeks[1]), cWeeks.join(","));
        check("capacity: C takes week 3, the seat A cancelled", cWeeks.includes(weeks[2]), cWeeks.join(","));
      }

      // --- ending a series clears its later bookings only -----------------------
      const end = await admin.from("lesson_enrolments").update({ ends_on: weeks[3] }).eq("id", e1).select("id");
      check("control: admin ends A's series after week 4", !end.error && end.data?.length === 1, end.error?.message);
      {
        const left = await rowsFor(riderA);
        check(
          "weeks 5 and 6 are gone",
          !left.some((r) => [weeks[4], weeks[5]].includes(weekOf(r))),
          left.map(weekOf).join(","),
        );
        check("weeks 1, 2 and 4 stay", [weeks[0], weeks[1], weeks[3]].every((w) => left.some((r) => weekOf(r) === w)));
        check("the cancelled week stays as history", left.some((r) => weekOf(r) === weeks[2] && r.status === "cancelled"));
      }

      // --- a rider going inactive clears future SERIES rows, not hand bookings --
      const hand = await admin
        .from("lesson_riders")
        .insert({ instance_id: made.instances[1], rider_id: riderB, status: "booked" })
        .select("id")
        .single();
      check("control: admin hand-books B into week 2", Boolean(hand.data?.id), hand.error?.message);
      await admin.from("riders").update({ active: false }).eq("id", riderB);
      {
        const left = await rowsFor(riderB);
        check("inactive: B's series rows are gone", !left.some((r) => r.enrolment_id), `${left.length} left`);
        check("inactive: the hand-added booking stays", left.some((r) => r.id === hand.data?.id));
      }
    } finally {
      await admin.from("riders").update({ active: true }).eq("id", riderB);
      if (made.instances.length) await admin.from("lesson_instances").delete().in("id", made.instances);
      if (made.template) {
        await admin.from("lesson_enrolments").delete().eq("template_id", made.template);
        await admin.from("lesson_templates").delete().eq("id", made.template);
      }
      if (made.riderC) await admin.from("riders").delete().eq("id", made.riderC);
      const { data: active } = await admin.from("riders").select("active").eq("id", riderB).single();
      check("cleanup: the control rider is active again", active?.active === true);
    }
  }

  // ===========================================================================
  // PEOPLE MODEL (migration 0026) — client status, and a rider linked to a
  // login. The link is ADMIN-SET ONLY (riders UPDATE is admin-only, plus the
  // riders_guard_profile_link trigger), and a linked login reads its own rider
  // row and nothing else. The family path must be exactly as before.
  // Every change here is reverted in the finally block.
  // ===========================================================================
  console.log("\n\n═══ people model (0026) — client status, rider linked to a login ═══\n");
  {
    const TAG = "[policytest-0026]";
    const parentFamily = users.parent.familyId;
    const made = { rider: null, rider2: null, template: null, instance: null };

    try {
      // --- the family path is unchanged ---------------------------------------
      const expected = ((await admin.from("riders").select("id").eq("family_id", parentFamily)).data ?? [])
        .map((r) => r.id)
        .sort();
      const seen = (await visibleIds(parent, "riders")).ids.sort();
      check("control: the client fixture has riders", expected.length > 0, `${expected.length}`);
      check(
        "the family path is unchanged: a client sees exactly their own riders",
        JSON.stringify(seen) === JSON.stringify(expected),
        `saw ${seen.length}, expected ${expected.length}`,
      );

      // --- a rider in the PARENT family, linked to the PARENT2 login ----------
      const r = await admin
        .from("riders")
        .insert({ family_id: parentFamily, name: `${TAG} adult rider` })
        .select("id")
        .single();
      made.rider = r.data?.id ?? null;
      check("control: admin created an unlinked rider", Boolean(made.rider), r.error?.message);
      await assertCannotSee("before linking, parent2 cannot see it", parent2, "riders", made.rider);

      const link = await admin
        .from("riders")
        .update({ profile_id: users.parent2.profileId })
        .eq("id", made.rider)
        .select("id");
      check("control: admin CAN link a rider to a login", !link.error && link.data?.length === 1, link.error?.message);
      check(
        "the linked login reads its own rider row",
        (await visibleIds(parent2, "riders")).ids.includes(made.rider),
      );
      await assertCannotSee("…and NOT the other riders in that family", parent2, "riders", riderId);
      await assertCannotSee("…and NOT that family's row", parent2, "families", parentFamily);

      const r2 = await admin
        .from("riders")
        .insert({ family_id: parentFamily, name: `${TAG} second`, profile_id: users.parent2.profileId })
        .select("id");
      check("one login links to at most one rider (23505)", r2.error?.code === "23505", r2.error?.code ?? "accepted");
      if (r2.data?.[0]?.id) made.rider2 = r2.data[0].id;

      // --- nobody but admin may set the link ---------------------------------
      const linkOf = async (id) => (await admin.from("riders").select("profile_id").eq("id", id).single()).data?.profile_id ?? null;
      const before = await linkOf(riderId);
      check(
        "client CANNOT link their own rider to their login",
        await writeRefused(parent.from("riders").update({ profile_id: users.parent.profileId }).eq("id", riderId).select()),
      );
      check(
        "client CANNOT link another family's rider",
        await writeRefused(parent.from("riders").update({ profile_id: users.parent.profileId }).eq("id", controlRiderId).select()),
      );
      check(
        "staff CANNOT set a rider's link",
        await writeRefused(staff.from("riders").update({ profile_id: users.staff.profileId }).eq("id", riderId).select()),
      );
      check("…the links are unchanged", (await linkOf(riderId)) === before && (await linkOf(made.rider)) === users.parent2.profileId);

      // --- client status ------------------------------------------------------
      const statusOf = async () => (await admin.from("families").select("status").eq("id", parentFamily).single()).data?.status;
      check("control: a client is active by default", (await statusOf()) === "active");
      check(
        "client CANNOT change their own status",
        await writeRefused(parent.from("families").update({ status: "inactive" }).eq("id", parentFamily).select()),
      );
      check("…the status is unchanged", (await statusOf()) === "active");
      const bad = await admin.from("families").update({ status: "paused" }).eq("id", parentFamily).select();
      check("a status outside the three is refused (23514)", bad.error?.code === "23514", bad.error?.code ?? "accepted");

      // On a break: book_enrolments skips that client's rider. 2099, inactive slot.
      const tpl = await admin
        .from("lesson_templates")
        .insert({ weekday: 1, start_time: "05:30", duration_min: 45, type: "group", max_riders: 4, active: false })
        .select("id")
        .single();
      made.template = tpl.data?.id ?? null;
      const ins = await admin
        .from("lesson_instances")
        .insert({ template_id: made.template, date: "2099-03-02", start_time: "05:30", duration_min: 45, type: "group", max_riders: 4, notes: TAG })
        .select("id")
        .single();
      made.instance = ins.data?.id ?? null;
      await admin
        .from("lesson_enrolments")
        .insert({ template_id: made.template, rider_id: riderId, interval_weeks: 1, anchor_date: "2099-03-02" });

      const onBreak = await admin.from("families").update({ status: "on_break" }).eq("id", parentFamily).select("id");
      check("control: admin CAN set a client on a break", !onBreak.error && onBreak.data?.length === 1, onBreak.error?.message);
      const skipped = await admin.rpc("book_enrolments", { from_date: "2099-03-01", through_date: "2099-03-08" });
      check("on a break: the series books nothing", !skipped.error && skipped.data === 0, `${skipped.data} ${skipped.error?.message ?? ""}`);
      await admin.from("families").update({ status: "active" }).eq("id", parentFamily);
      const resumed = await admin.rpc("book_enrolments", { from_date: "2099-03-01", through_date: "2099-03-08" });
      check("control: back to active, the same series books its lesson", resumed.data === 1, `${resumed.data}`);
    } finally {
      await admin.from("families").update({ status: "active" }).eq("id", parentFamily);
      if (made.instance) await admin.from("lesson_instances").delete().eq("id", made.instance);
      if (made.template) {
        await admin.from("lesson_enrolments").delete().eq("template_id", made.template);
        await admin.from("lesson_templates").delete().eq("id", made.template);
      }
      for (const id of [made.rider, made.rider2].filter(Boolean)) await admin.from("riders").delete().eq("id", id);
    }
  }

  // ===========================================================================
  // MEDIA (migration 0027) — horse photos, rider photos (CHILDREN), and
  // announcement images. Private buckets, signed URLs, object names
  // '<owner id>/<file>'. A tiny PNG is uploaded per case and removed after.
  // Privacy is proved BEHAVIOURALLY: a real object's public URL, fetched with
  // no session, must not serve — after a control proving it exists and a
  // permitted viewer can read it.
  // ===========================================================================
  console.log("\n\n═══ media (0027) — private photo buckets ═══\n");
  {
    // 1x1 transparent PNG.
    const PNG = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
      (ch) => ch.charCodeAt(0),
    );
    const png = () => new Blob([PNG], { type: "image/png" });
    const put = (client, bucket, path) =>
      client.storage.from(bucket).upload(path, png(), { upsert: true, contentType: "image/png" });
    const canRead = async (client, bucket, path) => {
      const { data, error } = await client.storage.from(bucket).download(path);
      return !error && Boolean(data) && data.size > 0;
    };
    const sizeOf = async (bucket, path) => (await admin.storage.from(bucket).download(path)).data?.size ?? null;
    const cleanup = [];
    const made = { announcement: null };

    try {
      // --- rider photos: the child's own family, the barn, nobody else -------
      const mine = `${riderId}/policytest.png`;
      const theirs = `${controlRiderId}/policytest.png`;
      {
        const { error } = await put(parent, "rider-photos", mine);
        check("control: a client CAN upload their own rider's photo", !error, error?.message);
        if (!error) cleanup.push(["rider-photos", mine]);
      }
      check("control: the client reads it back", await canRead(parent, "rider-photos", mine));
      {
        const { data } = await parent.storage.from("rider-photos").createSignedUrl(mine, 60);
        const res = data?.signedUrl ? await fetch(data.signedUrl) : null;
        check("control: their signed URL serves the photo", res?.ok === true, `status ${res?.status}`);
      }
      check("admin CAN read it", await canRead(admin, "rider-photos", mine));
      check("staff CAN read it", await canRead(staff, "rider-photos", mine));
      {
        const { data } = admin.storage.from("rider-photos").getPublicUrl(mine);
        const res = await fetch(data.publicUrl, { redirect: "manual" });
        check("rider-photos is PRIVATE — the public URL serves nothing without a session", !res.ok, `status ${res.status}`);
      }
      check("another client CANNOT download it", !(await canRead(parent2, "rider-photos", mine)));
      {
        const { data, error } = await parent2.storage.from("rider-photos").createSignedUrl(mine, 60);
        check("another client CANNOT mint a signed URL for it", Boolean(error) || !data?.signedUrl, "a URL was minted");
      }
      {
        const { data } = await parent2.storage.from("rider-photos").list(riderId);
        check("another client CANNOT list that rider's folder", (data ?? []).length === 0, `${(data ?? []).length} listed`);
      }
      {
        const { error } = await put(parent2, "rider-photos", mine);
        check("another client CANNOT overwrite it", Boolean(error), "the upload was accepted");
      }
      {
        const { error } = await put(parent2, "rider-photos", `${riderId}/planted.png`);
        check("another client CANNOT upload into that rider's folder", Boolean(error), "the upload was accepted");
      }
      {
        const { data } = await parent2.storage.from("rider-photos").remove([mine]);
        check("another client CANNOT delete it", (data ?? []).length === 0, "a removal was reported");
      }
      check("staff CANNOT upload a rider photo", Boolean((await put(staff, "rider-photos", `${riderId}/staff.png`)).error));
      check("anon CANNOT read it", !(await canRead(anon, "rider-photos", mine)));
      check("…the photo is unchanged", (await sizeOf("rider-photos", mine)) === PNG.length);

      {
        const { error } = await put(admin, "rider-photos", theirs);
        check("control: admin uploads the control family's rider photo", !error, error?.message);
        if (!error) cleanup.push(["rider-photos", theirs]);
      }
      check("…and that family CAN read it", await canRead(parent2, "rider-photos", theirs));
      check("a client CANNOT read another family's rider photo (symmetry)", !(await canRead(parent, "rider-photos", theirs)));
      check(
        "a malformed object name answers no, even for admin",
        Boolean((await put(admin, "rider-photos", "not-a-uuid/x.png")).error),
      );

      // set_rider_photo: the only way a client records the path.
      {
        const ok = await parent.rpc("set_rider_photo", { rider: riderId, path: mine });
        check("control: a client CAN record their own rider's photo path", !ok.error, ok.error?.message);
        const wrong = await parent.rpc("set_rider_photo", { rider: riderId, path: theirs });
        check("a client CANNOT point their rider at another child's photo (22023)", wrong.error?.code === "22023", wrong.error?.code ?? "accepted");
        const other = await parent2.rpc("set_rider_photo", { rider: riderId, path: null });
        check("another client CANNOT set this rider's photo (42501)", other.error?.code === "42501", other.error?.code ?? "accepted");
        const { data } = await admin.from("riders").select("photo_path").eq("id", riderId).single();
        check("…the path is the client's own", data?.photo_path === mine);
        check(
          "a client CANNOT write photo_path directly",
          await writeRefused(parent.from("riders").update({ photo_path: theirs }).eq("id", riderId).select()),
        );
        await admin.rpc("set_rider_photo", { rider: riderId, path: null });
      }

      // --- horse photos -------------------------------------------------------
      const owned = fixtures.horses.owned.id;
      const ridden = fixtures.horses.ridden.id;
      const unrelated = fixtures.horses.unrelated.id;
      for (const id of [owned, ridden, unrelated]) {
        const path = `${id}/policytest.png`;
        const { error } = await put(admin, "horse-photos", path);
        if (!error) cleanup.push(["horse-photos", path]);
      }
      check("control: admin uploaded three horse photos", cleanup.filter(([b]) => b === "horse-photos").length === 3);
      check("unflagged staff CANNOT upload a horse photo", Boolean((await put(staff, "horse-photos", `${owned}/staff.png`)).error));
      check("staff CAN read every horse photo", await canRead(staff, "horse-photos", `${unrelated}/policytest.png`));
      check("the owning client CAN read their horse's photo", await canRead(parent, "horse-photos", `${owned}/policytest.png`));
      check("a client whose rider rides the horse CAN read its photo", await canRead(parent, "horse-photos", `${ridden}/policytest.png`));
      check("a client CANNOT read an unrelated horse's photo", !(await canRead(parent, "horse-photos", `${unrelated}/policytest.png`)));
      check("a client CANNOT upload a horse photo", Boolean((await put(parent, "horse-photos", `${owned}/client.png`)).error));
      {
        const { data } = admin.storage.from("horse-photos").getPublicUrl(`${owned}/policytest.png`);
        const res = await fetch(data.publicUrl, { redirect: "manual" });
        check("horse-photos is PRIVATE — the public URL serves nothing", !res.ok, `status ${res.status}`);
      }

      // --- announcement images follow their announcement's audience -----------
      const ann = await admin
        .from("announcements")
        .insert({ title: "[policytest-0027] staff only", body_md: "x", audience: "staff" })
        .select("id")
        .single();
      made.announcement = ann.data?.id ?? null;
      const annPath = `${made.announcement}/policytest.png`;
      {
        const { error } = await put(admin, "announcement-images", annPath);
        check("control: admin uploads an image for a staff-only post", !error, error?.message);
        if (!error) cleanup.push(["announcement-images", annPath]);
      }
      check("staff CAN read the staff-only post's image", await canRead(staff, "announcement-images", annPath));
      check("a client CANNOT read the staff-only post's image", !(await canRead(parent, "announcement-images", annPath)));
      check("staff CANNOT upload an announcement image", Boolean((await put(staff, "announcement-images", `${made.announcement}/s.png`)).error));
      {
        const { data } = admin.storage.from("announcement-images").getPublicUrl(annPath);
        const res = await fetch(data.publicUrl, { redirect: "manual" });
        check("announcement-images is PRIVATE — the public URL serves nothing", !res.ok, `status ${res.status}`);
      }
    } finally {
      for (const [bucket, path] of cleanup) await admin.storage.from(bucket).remove([path]);
      if (made.announcement) await admin.from("announcements").delete().eq("id", made.announcement);
    }
  }

  // ===========================================================================
  // THE STAFF BOUNDARY (2026-10-20). The barn owner is explicit: anything
  // gated to staff must be invisible to clients and boarders. Each table gets
  // a positive control first — the row exists and the barn CAN read it — then
  // the client's read, by list and by id. A client login is role 'parent' in
  // the database; a boarder is the same login with horses and no riders, so
  // the same assertions cover both.
  console.log("\n\nthe staff boundary — a client reads none of it\n");
  {
    const made = { announcement: null, task: null, period: null, approval: null };
    try {
      // --- staff-only announcement ------------------------------------------
      const ann = await admin
        .from("announcements")
        .insert({ title: "Boundary check: staff only", body_md: "internal", audience: "staff" })
        .select("id")
        .single();
      made.announcement = ann.data?.id ?? null;
      check("control: admin created a staff-only announcement", Boolean(made.announcement), ann.error?.message);
      check(
        "control: staff CAN read it",
        (await visibleIds(staff, "announcements")).ids.includes(made.announcement),
      );
      await assertCannotSee("client CANNOT read the staff-only announcement by id", parent, "announcements", made.announcement);
      {
        const { data } = await parent.from("announcements").select("id").eq("audience", "staff");
        check("client sees NO staff-only announcement at all", (data ?? []).length === 0, `saw ${(data ?? []).length}`);
      }

      // --- the task list ------------------------------------------------------
      const task = await admin
        .from("tasks")
        .insert({ title: "Boundary check task", assignee: users.staff.profileId })
        .select("id")
        .single();
      made.task = task.data?.id ?? null;
      check("control: admin created a task", Boolean(made.task), task.error?.message);
      check("control: the assigned staff member CAN read it", (await visibleIds(staff, "tasks")).ids.includes(made.task));
      await assertCannotSee("client CANNOT read the task by id", parent, "tasks", made.task);
      check("client sees 0 tasks", (await visibleIds(parent, "tasks")).ids.length === 0);

      // --- timesheets: pay periods and approvals -----------------------------
      const period = await admin
        .from("pay_periods")
        .insert({ start_date: "2099-01-01", end_date: "2099-01-14" })
        .select("id")
        .single();
      made.period = period.data?.id ?? null;
      check("control: admin created a pay period", Boolean(made.period), period.error?.message);
      check("control: staff CAN read pay periods", (await visibleIds(staff, "pay_periods")).ids.includes(made.period));
      await assertCannotSee("client CANNOT read the pay period", parent, "pay_periods", made.period);
      check("client sees 0 pay periods", (await visibleIds(parent, "pay_periods")).ids.length === 0);

      const approval = made.period
        ? await admin
            .from("timesheet_approvals")
            .insert({ period_id: made.period, profile_id: users.staff.profileId, total_minutes: 60 })
            .select("id")
            .single()
        : { data: null, error: { message: "no period" } };
      made.approval = approval.data?.id ?? null;
      check("control: admin created a timesheet approval", Boolean(made.approval), approval.error?.message);
      check(
        "control: staff CAN read their own approval",
        (await visibleIds(staff, "timesheet_approvals")).ids.includes(made.approval),
      );
      await assertCannotSee("client CANNOT read the timesheet approval", parent, "timesheet_approvals", made.approval);
      check("client sees 0 timesheet approvals", (await visibleIds(parent, "timesheet_approvals")).ids.length === 0);

      // --- punches (append-only: read what the earlier section wrote) --------
      const punches = await visibleIds(admin, "punches");
      check("control: admin CAN read punches, and there are some", punches.ids.length > 0, `saw ${punches.ids.length}`);
      if (punches.ids[0]) {
        await assertCannotSee("client CANNOT read a punch by id", parent, "punches", punches.ids[0]);
      }
      check("client sees 0 punches", (await visibleIds(parent, "punches")).ids.length === 0);
    } finally {
      if (made.approval) await admin.from("timesheet_approvals").delete().eq("id", made.approval);
      if (made.period) await admin.from("pay_periods").delete().eq("id", made.period);
      if (made.task) await admin.from("tasks").delete().eq("id", made.task);
      if (made.announcement) await admin.from("announcements").delete().eq("id", made.announcement);
    }
  }

  // ---------------------------------------------------------------------------
  console.log(`\n\n${passed} passed, ${failures.length} failed${skipped ? `, ${skipped} section(s) skipped` : ""}`);
  if (failures.length > 0) {
    console.error("\nFailures:");
    for (const f of failures) console.error(`  - ${f.name}${f.detail ? ` (${f.detail})` : ""}`);
    process.exit(1);
  }
  console.log(
    skipped > 0
      ? "All runnable policy assertions passed — but a section was SKIPPED, so this is not a full pass."
      : "All policy assertions passed.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
