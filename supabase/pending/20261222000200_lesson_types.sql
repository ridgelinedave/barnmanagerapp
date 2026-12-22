-- =============================================================================
-- 0036 — the pony lesson, and lesson lengths as a range
--
-- Both lesson tables allowed only 45 or 60 minutes and only 'private' or
-- 'group'. This adds the type 'pony' and replaces the list of lengths with a
-- range (15 to 120 minutes, in steps of 5), so the next length is a change to
-- config/barn.ts and not a migration. Which types and lengths are OFFERED is a
-- barn fact and stays in config; the database only refuses nonsense.
--
-- Every existing row passes both new checks: they allow everything the old ones
-- did. No row is written.
--
-- Nothing else in the database reads either value: generate_lesson_instances()
-- copies both from the weekly slot to the lesson and names neither.
--
-- Idempotent, safe to re-run.
-- =============================================================================

begin;

alter table public.lesson_templates drop constraint if exists lesson_templates_duration_min_check;
alter table public.lesson_templates add constraint lesson_templates_duration_min_check
  check (duration_min between 15 and 120 and duration_min % 5 = 0);

alter table public.lesson_templates drop constraint if exists lesson_templates_type_check;
alter table public.lesson_templates add constraint lesson_templates_type_check
  check (type in ('private', 'group', 'pony'));

alter table public.lesson_instances drop constraint if exists lesson_instances_duration_min_check;
alter table public.lesson_instances add constraint lesson_instances_duration_min_check
  check (duration_min between 15 and 120 and duration_min % 5 = 0);

alter table public.lesson_instances drop constraint if exists lesson_instances_type_check;
alter table public.lesson_instances add constraint lesson_instances_type_check
  check (type in ('private', 'group', 'pony'));

commit;
