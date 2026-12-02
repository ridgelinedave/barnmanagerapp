#!/usr/bin/env node
/**
 * `npm run dev:test` — the app on :3230 against the TEST project (monarch-test).
 *
 * Not `node --env-file=.env.test.local next dev`: Next re-launches itself with
 * the parent's flags in NODE_OPTIONS, where Node refuses --env-file. So this
 * puts the test project's values into the environment and starts Next as a
 * child. Next never overrides a variable that is already set, so these win
 * over .env.local (production) for every key the test file defines.
 *
 * Refuses if the test file is missing or points at production.
 * NOTHING HERE PRINTS A VALUE.
 */
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile, projectRef, productionRefs } from "./lib/db-target.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

let testEnv;
try {
  testEnv = readEnvFile(".env.test.local");
} catch {
  console.error("✗ .env.test.local is missing — dev:test runs only against the test project.");
  process.exit(1);
}
const prod = productionRefs();
const refs = [projectRef(testEnv.NEXT_PUBLIC_SUPABASE_URL), projectRef(testEnv.SUPABASE_DB_URL)].filter(Boolean);
if (!prod || refs.length === 0 || refs.some((r) => prod.has(r))) {
  console.error("✗ REFUSED: .env.test.local is not clearly a project other than production.");
  process.exit(1);
}

const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const port = arg("--port") ?? process.env.PORT ?? "3230";
// `--flags a,b` switches feature flags on for THIS dev server only (see
// featureEnabled in config/barn.ts — honoured by `next dev`, never by a build).
const flags = arg("--flags") ?? "";
if (flags) console.log(`dev:test — flags on for this server only: ${flags}`);
const child = spawn(process.execPath, [join(root, "node_modules", "next", "dist", "bin", "next"), "dev", "--port", port], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, ...testEnv, NEXT_PUBLIC_DEV_FLAGS_ON: flags },
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
