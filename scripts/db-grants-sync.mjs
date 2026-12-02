#!/usr/bin/env node
/**
 * Make the TEST project's privileges match PRODUCTION's — and prove they do.
 *
 *   npm run db:grants            report differences (reads both, changes nothing)
 *   npm run db:grants -- --apply make monarch-test match, then re-check
 *
 * WHY (2026-12-02). Production is an older Supabase project: Postgres default
 * privileges there grant every new table, sequence and function in `public` to
 * anon, authenticated and service_role, and the migrations then REVOKE what
 * must not be reachable (0015, the three-role revoke rule) — RLS does the rest.
 * monarch-test is a newer project, where Supabase no longer auto-grants: the
 * same migrations leave tables unreadable even by the service role, and the
 * seed fails with "permission denied". A test database that grants LESS than
 * production would also make every deny test pass for the wrong reason.
 *
 * So the test project copies production's privileges exactly:
 *   1. the default privileges in `public` (so the NEXT migration lands the same
 *      way on both — applied first, before any object);
 *   2. the ACL of every table, sequence and function in `public`, by name and
 *      signature, as production has it now.
 *
 * Production is only READ (its URL from .env.local). Every write goes to the
 * test project, and the script refuses if the two are the same project.
 * NOTHING HERE PRINTS A VALUE FROM AN ENV FILE.
 */
import pg from "pg";
import { readEnvFile, projectRef } from "./lib/db-target.mjs";

const apply = process.argv.includes("--apply");
const ROLES = ["anon", "authenticated", "service_role"];

let prodUrl, testUrl;
try {
  prodUrl = readEnvFile(".env.local").SUPABASE_DB_URL;
  testUrl = readEnvFile(".env.test.local").SUPABASE_DB_URL;
} catch {
  console.error("✗ Needs both .env.local (production, read only) and .env.test.local (the test project).");
  process.exit(1);
}
if (!prodUrl || !testUrl || !projectRef(prodUrl) || !projectRef(testUrl)) {
  console.error("✗ SUPABASE_DB_URL is missing or unrecognised in .env.local or .env.test.local.");
  process.exit(1);
}
if (projectRef(prodUrl) === projectRef(testUrl)) {
  console.error("✗ REFUSED: .env.test.local points at the production project. Nothing was changed.");
  process.exit(1);
}

const connect = async (url) => {
  const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect();
  return c;
};
const prod = await connect(prodUrl);
const test = await connect(testUrl);

/** Every table, sequence and function in `public`, as "kind\tname" — whether
 *  or not it has any grant (an object with none must still be fixed). */
async function objectsOf(c) {
  const lines = (await snapshot(c, { objectsOnly: true })).values();
  return new Set(lines);
}

/** Every grant in `public`, as comparable lines: "kind name role privilege". */
async function snapshot(c, { objectsOnly = false } = {}) {
  const lines = new Set();
  const objects = await c.query(`
    select 'table' kind, format('%I.%I', n.nspname, c.relname) name, c.relacl::text[] acl, c.relkind
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    union all
    select 'function', format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), p.proacl::text[], null
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
    union all
    -- Column grants ("a client may update only read_at") live on the column,
    -- and a table-level REVOKE ALL clears them too — so they are synced too.
    select 'column', format('%I.%I|%I', n.nspname, c.relname, a.attname), a.attacl::text[], null
      from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f') and a.attnum > 0 and not a.attisdropped`);
  for (const o of objects.rows) {
    const kind = o.relkind === "S" ? "sequence" : o.kind;
    if (objectsOnly) {
      lines.add(`${kind}\t${o.name}`);
      continue;
    }
    // A NULL acl means "the owner's defaults": PUBLIC may EXECUTE a function.
    const acl = o.acl ?? (kind === "function" ? ["=X/postgres"] : []);
    for (const item of acl) {
      const m = String(item).match(/^([^=]*)=([^/]*)\//);
      if (!m) continue;
      const grantee = m[1] === "" ? "PUBLIC" : m[1].replace(/^"|"$/g, "");
      if (![...ROLES, "PUBLIC"].includes(grantee)) continue;
      for (const ch of m[2].replace(/\*/g, "")) lines.add(`${kind}\t${o.name}\t${grantee}\t${ch}`);
    }
  }
  if (objectsOnly) return lines;
  const defaults = await c.query(`
    select pg_get_userbyid(defaclrole) owner, defaclobjtype t, defaclacl::text[] acl
      from pg_default_acl where defaclnamespace = 'public'::regnamespace and pg_get_userbyid(defaclrole) = 'postgres'`);
  for (const d of defaults.rows) {
    for (const item of d.acl) {
      const m = String(item).match(/^([^=]*)=([^/]*)\//);
      if (!m) continue;
      const grantee = m[1] === "" ? "PUBLIC" : m[1];
      if (![...ROLES, "PUBLIC"].includes(grantee)) continue;
      for (const ch of m[2].replace(/\*/g, "")) lines.add(`default:${d.t}\tpublic\t${grantee}\t${ch}`);
    }
  }
  return lines;
}

const diff = (a, b) => [...a].filter((x) => !b.has(x)).sort();

async function compare() {
  const p = await snapshot(prod);
  const t = await snapshot(test);
  return { missing: diff(p, t), extra: diff(t, p), prodCount: p.size };
}

let { missing, extra, prodCount } = await compare();
const show = (label, list) => {
  if (!list.length) return;
  console.log(`\n${label} (${list.length})`);
  for (const l of list.slice(0, 25)) console.log(`  ${l.replace(/\t/g, "  ")}`);
  if (list.length > 25) console.log(`  … and ${list.length - 25} more`);
};
if (prodCount === 0) {
  console.error("✗ Read 0 grants from production — the snapshot is broken, not empty. Nothing was changed.");
  process.exit(1);
}
console.log(`Privileges in public: production has ${prodCount} grants to anon / authenticated / service_role / PUBLIC.`);
show("Production has, the test project lacks", missing);
show("The test project has, production lacks", extra);

if (!missing.length && !extra.length) {
  console.log("\n✓ The test project's privileges match production's exactly.");
  await prod.end();
  await test.end();
  process.exit(0);
}
if (!apply) {
  console.log("\nRun `npm run db:grants -- --apply` to make the test project match.");
  await prod.end();
  await test.end();
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Apply: rebuild the test project's ACLs from production's, in one transaction.
// ---------------------------------------------------------------------------
const PRIV = {
  table: { a: "INSERT", r: "SELECT", w: "UPDATE", d: "DELETE", D: "TRUNCATE", x: "REFERENCES", t: "TRIGGER", m: "MAINTAIN" },
  sequence: { r: "SELECT", w: "UPDATE", U: "USAGE" },
  function: { X: "EXECUTE" },
  column: { a: "INSERT", r: "SELECT", w: "UPDATE", x: "REFERENCES" },
};
const DEFAULT_KIND = { r: "TABLES", S: "SEQUENCES", f: "FUNCTIONS" };
const who = (g) => (g === "PUBLIC" ? "public" : g);

const prodLines = await snapshot(prod);
const testObjects = await objectsOf(test);
const statements = [];

// 1. Default privileges first, so they are in place for the next migration.
for (const [t, kind] of Object.entries(DEFAULT_KIND)) {
  statements.push(`alter default privileges for role postgres in schema public revoke all on ${kind} from public, ${ROLES.join(", ")}`);
}
const defaultGrants = new Map();
for (const l of prodLines) {
  const [k, , grantee, ch] = l.split("\t");
  if (!k.startsWith("default:")) continue;
  const t = k.slice(8);
  const kindKey = t === "S" ? "sequence" : t === "f" ? "function" : "table";
  const priv = PRIV[kindKey][ch];
  if (!priv) continue;
  const key = `${t}\t${grantee}`;
  defaultGrants.set(key, [...(defaultGrants.get(key) ?? []), priv]);
}
for (const [key, privs] of defaultGrants) {
  const [t, grantee] = key.split("\t");
  if (!DEFAULT_KIND[t]) continue;
  statements.push(`alter default privileges for role postgres in schema public grant ${privs.join(", ")} on ${DEFAULT_KIND[t]} to ${who(grantee)}`);
}

// 2. Every existing object: revoke from the four grantees, re-grant as production.
const objects = new Map(); // "kind\tname" -> Map(grantee -> [privs])
for (const l of prodLines) {
  const [kind, name, grantee, ch] = l.split("\t");
  if (kind.startsWith("default:")) continue;
  const key = `${kind}\t${name}`;
  if (!objects.has(key)) objects.set(key, new Map());
  const priv = PRIV[kind]?.[ch];
  if (priv) objects.get(key).set(grantee, [...(objects.get(key).get(grantee) ?? []), priv]);
}
// Objects production has with NO grants to these roles still need the revoke.
for (const key of testObjects) if (!objects.has(key) && !key.startsWith("default:")) objects.set(key, new Map());
let skipped = 0;
const columnStatements = []; // after every table's REVOKE ALL, which clears column grants too
for (const [key, grants] of objects) {
  const [kind, name] = key.split("\t");
  if (!testObjects.has(key)) {
    skipped++; // production has an object the test project lacks — a schema drift, reported below
    continue;
  }
  if (kind === "column") {
    const [table, column] = name.split("|");
    for (const [grantee, privs] of grants) {
      columnStatements.push(`grant ${privs.join(", ")} (${column}) on table ${table} to ${who(grantee)}`);
    }
    continue;
  }
  const on = kind === "function" ? `function ${name}` : kind === "sequence" ? `sequence ${name}` : `table ${name}`;
  statements.push(`revoke all on ${on} from public, ${ROLES.join(", ")}`);
  for (const [grantee, privs] of grants) statements.push(`grant ${privs.join(", ")} on ${on} to ${who(grantee)}`);
}
statements.push(...columnStatements);

try {
  await test.query("begin");
  for (const s of statements) await test.query(s);
  await test.query("commit");
} catch (e) {
  await test.query("rollback").catch(() => {});
  console.error(`\n✗ Rolled back — the test project is unchanged. ${e.message}`);
  await prod.end();
  await test.end();
  process.exit(1);
}
console.log(`\nApplied ${statements.length} statements to the test project.`);
if (skipped) console.log(`(${skipped} objects exist in production but not in the test project — schema drift, not a grant.)`);

({ missing, extra } = await compare());
show("Still missing", missing);
show("Still extra", extra);
await prod.end();
await test.end();
if (missing.length || extra.length) {
  console.error("\n✗ The privileges still differ.");
  process.exit(1);
}
console.log("\n✓ The test project's privileges now match production's exactly.");
