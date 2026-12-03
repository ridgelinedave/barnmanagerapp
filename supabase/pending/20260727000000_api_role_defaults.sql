-- =============================================================================
-- BASELINE — default privileges for the API roles in `public`
--
-- AUDITED AND APPROVED AS PRINTED by David, 2026-12-02. NOT APPLIED ANYWHERE.
-- It stays in supabase/pending/ and is NOT to be applied to production or to
-- monarch-test (both already hold these defaults: production natively,
-- monarch-test through db:grants). It is applied FIRST when the Demo Barn
-- Supabase project is created, and that setup is its rehearsal (the steps
-- under REHEARSAL below, on the Demo Barn project instead of a throwaway
-- one). Any change to its STATEMENTS after 2026-12-02 voids the approval:
-- print it for audit again.
--
-- WHY. Every migration in this repo was written against an older Supabase
-- project, where Postgres default privileges grant each NEW table, sequence
-- and function in `public` to anon, authenticated and service_role. The
-- migrations rely on that: none of them grants a table to the API roles; each
-- revokes what must not be reachable (the three-role revoke rule, 0015) and
-- leaves the rest to RLS. A newer Supabase project no longer sets those
-- defaults, so the same migrations on a fresh project leave every table
-- unreachable even by the service role ("permission denied" in db:seed).
-- monarch-test needed `npm run db:grants -- --apply` (1301 grants copied
-- from production) for exactly this reason.
--
-- WHAT. The default privileges production has today, written down, so the
-- migration history alone builds a database with production's privileges.
-- Read from production's pg_default_acl on 2026-12-02 (role postgres, schema
-- public):
--   tables     arwdDxtm  (ALL)  to anon, authenticated, service_role
--   sequences  rwU       (ALL)  to anon, authenticated, service_role
--   functions  X         (ALL)  to anon, authenticated, service_role
--   schema public: USAGE to anon, authenticated, service_role
-- These are GRANTS of the defaults the migrations already assume. Nothing is
-- widened: RLS on every table and the explicit revokes in later migrations
-- still decide what each role can reach.
--
-- ORDER. The timestamp sorts it BEFORE 20260727000100_core_identity.sql, the
-- first migration. Default privileges apply only to objects created AFTER
-- them, so on a fresh project this must run first. It deliberately does not
-- touch any existing object.
--
-- ON PRODUCTION: a no-op. Every statement grants what production's
-- pg_default_acl already holds (`alter default privileges ... grant` of an
-- existing privilege changes nothing), and no existing object's ACL is
-- touched. Idempotent: safe to run any number of times.
--
-- WHO RUNS IT. As `postgres` (the session pooler user, as db:apply uses):
-- `for role postgres` sets the defaults for objects postgres creates, which is
-- every object in supabase/migrations/.
--
-- REHEARSAL (the Demo Barn project's setup — never monarch-test, never
-- production):
--   1. Create the new, empty Supabase project. It is the newer kind, so it has
--      none of these defaults — the case this file exists for.
--   2. Point its own env file at it (SUPABASE_DB_URL = its session pooler,
--      plus its API URL and keys); never print it.
--   3. Apply THIS FILE FIRST, then every file in supabase/migrations/ in
--      order. Do not move this file into supabase/migrations/ for that: it
--      stays pending until David says otherwise.
--   4. db:verify against the Demo Barn env: the "Default privileges in
--      public" block must show [x] for tables, sequences and functions.
--   5. The full gate there — seed, the policy suite twice, the Advisor —
--      WITHOUT running db:grants at any point. Green is the proof that the
--      migrations alone build a working database.
--   6. Optional: db:grants with the Demo Barn env in place of
--      .env.test.local should report no difference from production.
--   Creating the project needs David's Supabase account.
--
-- PRODUCTION AND MONARCH-TEST: not applied, by decision (2026-12-02). Both
-- already hold these defaults, and db:verify / db:verify:prod check them.
-- No suite changes: the RLS suite's function-exposure inventory reads only
-- `create function` statements, and this file has none.
-- =============================================================================

begin;

grant usage on schema public to anon, authenticated, service_role;

alter default privileges for role postgres in schema public
  grant all on tables to anon, authenticated, service_role;

alter default privileges for role postgres in schema public
  grant all on sequences to anon, authenticated, service_role;

alter default privileges for role postgres in schema public
  grant all on functions to anon, authenticated, service_role;

commit;
