-- =============================================================================
-- 0035 — set_feed_plan(): change one meal on the feed chart, atomically
--
-- feed_plans keeps ONE ACTIVE row per horse per meal and supersedes rather than
-- edits, so an old feed chart stays legible. The app did that in two requests
-- (retire, then insert): between them the horse had NO plan for that meal, and
-- if the second request failed it stayed that way. A function body is one
-- transaction, so a reader sees the old plan or the new one, never neither.
--
-- `p_replaces` is the plan the person was looking at; null means "this meal has
-- no plan yet". If that is no longer true (someone else changed the meal while
-- the form was open) nothing is written and the caller is told, rather than one
-- person's change silently burying another's.
--
-- SECURITY INVOKER, deliberately: the existing feed_plans and horses policies
-- (manage_horses) still apply to every statement, underneath the explicit gate.
-- No table, column or policy changes.
--
-- Idempotent, safe to re-run.
-- =============================================================================

begin;

create or replace function public.set_feed_plan(
  p_horse uuid,
  p_meal text,
  p_description text,
  p_supplements text,
  p_special_instructions text,
  p_replaces uuid default null
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_description  text := btrim(coalesce(p_description, ''));
  v_supplements  text := btrim(coalesce(p_supplements, ''));
  v_instructions text := btrim(coalesce(p_special_instructions, ''));
  v_current      public.feed_plans%rowtype;
  v_retired      integer;
  v_new          uuid;
begin
  if not coalesce((select public.has_permission('manage_horses')), false) then
    raise exception 'Only someone who manages horses may change the feed chart.' using errcode = '42501';
  end if;

  if v_description = '' then
    raise exception 'Say what the horse is fed.' using errcode = '22023';
  end if;

  -- One change at a time per horse. The second of two simultaneous saves waits
  -- here, then sees the first one's plan below.
  perform 1 from public.horses h where h.id = p_horse for no key update;
  if not found then
    raise exception 'That horse could not be found.' using errcode = 'P0002';
  end if;

  select * into v_current
    from public.feed_plans f
   where f.horse_id = p_horse and f.meal = p_meal and f.active;

  if v_current.id is distinct from p_replaces then
    raise exception 'This meal was changed while the form was open. Close it and look again before saving.'
      using errcode = 'P0001';
  end if;

  -- Saved with nothing changed: not a feed change, so no history row for it.
  if v_current.id is not null
     and v_current.description = v_description
     and v_current.supplements = v_supplements
     and v_current.special_instructions = v_instructions then
    return v_current.id;
  end if;

  if v_current.id is not null then
    update public.feed_plans f set active = false where f.id = v_current.id;
    get diagnostics v_retired = row_count;
    if v_retired <> 1 then
      raise exception 'The current plan could not be replaced.' using errcode = '42501';
    end if;
  end if;

  insert into public.feed_plans (horse_id, meal, description, supplements, special_instructions, active)
  values (p_horse, p_meal, v_description, v_supplements, v_instructions, true)
  returning id into v_new;

  return v_new;
end;
$$;

comment on function public.set_feed_plan(uuid, text, text, text, text, uuid) is
  'manage_horses only. Supersedes one meal''s active feed plan and creates the new one in one transaction. p_replaces is the plan being replaced, null when the meal has none.';

revoke all on function public.set_feed_plan(uuid, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.set_feed_plan(uuid, text, text, text, text, uuid) to authenticated;

commit;
