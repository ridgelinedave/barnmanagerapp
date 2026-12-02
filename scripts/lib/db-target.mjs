/**
 * Which Supabase project a script is about to write to — and a hard stop if it
 * is PRODUCTION (David, 2026-12-02).
 *
 * Production (the barn's live database, `.env.local`) is never seeded, never
 * gated and never used for fixtures again: the seed creates logins (one of them
 * an admin) and the policy suite writes and deletes rows. Those runs belong to
 * the test project, `.env.test.local` ("monarch-test").
 *
 * `refuseProduction(what)` compares the project this process is pointed at
 * (NEXT_PUBLIC_SUPABASE_URL and SUPABASE_DB_URL) with the production project
 * named in `.env.local`, by project ref, and exits if either matches. If
 * `.env.local` cannot be read it also refuses: a guard that cannot tell
 * production apart must not wave the run through.
 *
 * NOTHING HERE PRINTS A VALUE — not a URL, not a ref, not a key.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The project ref in a Supabase API URL or a Postgres URL (pooler or direct). */
export function projectRef(value) {
  const v = String(value ?? "");
  return (
    v.match(/https:\/\/([a-z0-9]+)\.supabase\.(?:co|in)/)?.[1] ??
    v.match(/\/\/postgres\.([a-z0-9]+)[:@]/)?.[1] ??
    v.match(/@db\.([a-z0-9]+)\.supabase\.co/)?.[1] ??
    null
  );
}

export function readEnvFile(name) {
  const text = readFileSync(join(root, name), "utf8");
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

/** The production project's refs, from `.env.local`; null if it can't be read. */
export function productionRefs() {
  try {
    const prod = readEnvFile(".env.local");
    return new Set([projectRef(prod.NEXT_PUBLIC_SUPABASE_URL), projectRef(prod.SUPABASE_DB_URL)].filter(Boolean));
  } catch {
    return null;
  }
}

/** True when this process's target is the production project. */
export function isProduction(env = process.env) {
  const prod = productionRefs();
  if (!prod || prod.size === 0) return null;
  const here = [projectRef(env.NEXT_PUBLIC_SUPABASE_URL), projectRef(env.SUPABASE_DB_URL)].filter(Boolean);
  return here.some((ref) => prod.has(ref));
}

export function refuseProduction(what) {
  const verdict = isProduction();
  if (verdict === false) return;
  console.error("");
  if (verdict === null) {
    console.error(`✗ REFUSED: ${what} can't tell whether its target is production (.env.local is missing or unreadable).`);
  } else {
    console.error(`✗ REFUSED: ${what} is pointed at the PRODUCTION project — the barn's live database.`);
  }
  console.error("  Seeding, the policy suite and the gate run only against the test project (monarch-test).");
  console.error("  Use the npm scripts, which load .env.test.local: npm run db:seed · npm run db:gate · npm run test:policies");
  console.error("");
  process.exit(1);
}
