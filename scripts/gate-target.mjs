#!/usr/bin/env node
/**
 * The scheduled gate's first step (.github/workflows/gate.yml): prove the
 * target is a test project before anything connects to it.
 *
 * The npm scripts already call `refuseProduction()`, which reads production's
 * address from `.env.local`. A CI runner has no such file, so this writes one
 * holding ONLY production's public URL (from the PRODUCTION_SUPABASE_URL
 * variable; no production key ever reaches GitHub), and an empty
 * `.env.test.local`, because the scripts load that file by name. The real
 * values stay in the environment: `--env-file` never overrides what is set.
 *
 * It is stricter than `refuseProduction()`: every value must be present, both
 * the API URL and the database URL must name a project, and it must be the
 * SAME project. A database URL nobody can read is refused, not ignored.
 *
 * THE REPO'S LOGS ARE READABLE BY OTHERS. GitHub masks a secret only where the
 * whole value appears, so the parts an error message could quote (the project
 * ref, the database password) are masked here too. Problems name the variable,
 * never its value.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { projectRef } from "./lib/db-target.mjs";

const REQUIRED = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_DB_URL",
  "SEED_TEST_PASSWORD",
  "PRODUCTION_SUPABASE_URL",
];

/** The reasons this target must be refused. Empty means it is safe. Pure. */
export function targetProblems(env) {
  const missing = REQUIRED.filter((name) => !String(env[name] ?? "").trim());
  if (missing.length > 0) return missing.map((name) => `${name} is not set.`);

  const production = projectRef(env.PRODUCTION_SUPABASE_URL);
  const api = projectRef(env.NEXT_PUBLIC_SUPABASE_URL);
  const db = projectRef(env.SUPABASE_DB_URL);
  const problems = [];
  if (!production) problems.push("PRODUCTION_SUPABASE_URL does not name a Supabase project, so production can't be recognised.");
  if (!api) problems.push("NEXT_PUBLIC_SUPABASE_URL does not name a Supabase project.");
  if (!db) problems.push("SUPABASE_DB_URL does not name a Supabase project.");
  if (production && api === production) problems.push("NEXT_PUBLIC_SUPABASE_URL is the PRODUCTION project.");
  if (production && db === production) problems.push("SUPABASE_DB_URL is the PRODUCTION project.");
  if (api && db && api !== db) problems.push("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_DB_URL name two different projects.");
  return problems;
}

/** What an error message could quote, beyond the whole secrets GitHub masks. */
export function partsToMask(env) {
  const url = String(env.SUPABASE_DB_URL ?? "");
  const password = url.match(/:\/\/[^:/]+:(.+)@/)?.[1];
  let decoded = null;
  try {
    decoded = password ? decodeURIComponent(password) : null;
  } catch {
    // Not percent-encoded: the raw form below is the only form.
  }
  return [...new Set([projectRef(env.NEXT_PUBLIC_SUPABASE_URL), projectRef(url), password, decoded].filter(Boolean))];
}

function main() {
  if (!process.env.GITHUB_ACTIONS) {
    console.error("This prepares a GitHub Actions runner. Locally, run `npm run db:gate`.");
    process.exit(1);
  }

  for (const part of partsToMask(process.env)) console.log(`::add-mask::${part}`);

  const problems = targetProblems(process.env);
  if (problems.length > 0) {
    console.error("✗ REFUSED: the gate will not run against this target.");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  for (const name of [".env.local", ".env.test.local"]) {
    if (existsSync(join(root, name))) {
      console.error(`✗ REFUSED: ${name} already exists here, and this would overwrite it.`);
      process.exit(1);
    }
  }
  writeFileSync(join(root, ".env.local"), `NEXT_PUBLIC_SUPABASE_URL=${process.env.PRODUCTION_SUPABASE_URL.trim()}\n`);
  writeFileSync(join(root, ".env.test.local"), "# The values are in the environment.\n");
  console.log("✓ The target is a test project, and it is not production.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
