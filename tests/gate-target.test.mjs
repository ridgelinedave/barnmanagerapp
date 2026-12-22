/**
 * The scheduled gate refuses production, and anything it can't tell apart from
 * production. Made-up projects only; nothing connects to anything.
 */
import { partsToMask, targetProblems } from "../scripts/gate-target.mjs";

let passed = 0;
const failures = [];
const check = (name, ok, detail = "") => {
  if (ok) passed += 1;
  else failures.push(`${name}${detail ? ` (${detail})` : ""}`);
};

const TEST = "testtesttesttesttest";
const PROD = "prodprodprodprodprod";
const pooler = (ref, password = "s3cret") => `postgresql://postgres.${ref}:${password}@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
const good = {
  NEXT_PUBLIC_SUPABASE_URL: `https://${TEST}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-value",
  SUPABASE_SERVICE_ROLE_KEY: "service-value",
  SUPABASE_DB_URL: pooler(TEST),
  SEED_TEST_PASSWORD: "fixture-value",
  PRODUCTION_SUPABASE_URL: `https://${PROD}.supabase.co`,
};
const refused = (name, change, reason) => {
  const problems = targetProblems({ ...good, ...change });
  check(name, problems.some((p) => reason.test(p)), problems.join(" | ") || "accepted");
};

// The positive control: without it, "refused" could just mean "always refuses".
check("a test project is accepted", targetProblems(good).length === 0, targetProblems(good).join(" | "));

refused("the API URL is production", { NEXT_PUBLIC_SUPABASE_URL: good.PRODUCTION_SUPABASE_URL }, /NEXT_PUBLIC_SUPABASE_URL is the PRODUCTION/);
refused("the API URL is production, with a trailing slash", { NEXT_PUBLIC_SUPABASE_URL: `${good.PRODUCTION_SUPABASE_URL}/` }, /is the PRODUCTION/);
refused("only the database URL is production (pooler)", { SUPABASE_DB_URL: pooler(PROD) }, /SUPABASE_DB_URL is the PRODUCTION/);
refused("only the database URL is production (direct)", { SUPABASE_DB_URL: `postgresql://postgres:x@db.${PROD}.supabase.co:5432/postgres` }, /SUPABASE_DB_URL is the PRODUCTION/);
refused("the two URLs name different projects", { SUPABASE_DB_URL: pooler("otherotherotherother") }, /two different projects/);
refused("a database URL that names no project", { SUPABASE_DB_URL: "postgresql://postgres:x@example.com/postgres" }, /SUPABASE_DB_URL does not name/);
refused("production's address is unreadable", { PRODUCTION_SUPABASE_URL: "https://example.com" }, /can't be recognised/);
for (const name of Object.keys(good)) {
  refused(`${name} missing`, { [name]: undefined }, new RegExp(`^${name} is not set`));
  refused(`${name} empty, as GitHub passes an unset secret`, { [name]: "" }, new RegExp(`^${name} is not set`));
}

const everyProblem = [
  ...targetProblems({ ...good, SUPABASE_DB_URL: pooler(PROD) }),
  ...targetProblems({ ...good, NEXT_PUBLIC_SUPABASE_URL: good.PRODUCTION_SUPABASE_URL }),
  ...targetProblems({ ...good, SUPABASE_DB_URL: "postgresql://postgres:x@example.com/postgres" }),
].join(" ");
check("a refusal never quotes a value", ![TEST, PROD, "s3cret", "anon-value", "service-value", "fixture-value"].some((v) => everyProblem.includes(v)), everyProblem);

const parts = partsToMask({ ...good, SUPABASE_DB_URL: pooler(TEST, "p%40ss") });
check("the project ref is masked", parts.includes(TEST));
check("the database password is masked, encoded and decoded", parts.includes("p%40ss") && parts.includes("p@ss"), parts.join(","));

console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
