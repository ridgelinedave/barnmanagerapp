-- 0033 — New student paperwork: an externally signed waiver, a native intake
-- form that fills the rider and client records, the barn handbook with its
-- acknowledgement, and the waiver flag on lesson rows.
--
-- PRINTED FOR AUDIT, NOT APPLIED, AND NEVER RUN AGAINST A DATABASE: it was
-- written where no database is reachable. Its SYNTAX was checked with
-- Postgres's own parser (libpg_query: 90 statements, 4 PL/pgSQL bodies), which
-- proves it parses and nothing more — no table, policy or function here has
-- ever executed. After approval it moves to supabase/migrations/, is applied with
-- `npm run db:apply -- <file>`, then `npm run db:gate`, with the assertions at
-- the foot of this file added to tests/policies.test.mjs in the same commit.
-- The app side is behind the `studentPaperwork` flag (config/barn.ts), OFF.
--
-- WHAT IT ADDS, AND WHO MAY DO WHAT
--
-- 1. FORM KINDS. form_templates.kind: 'native' (every template today),
--    'external_signature', 'intake', 'acknowledgement'. An external-signature
--    template carries an https URL and NO legal text: the waiver stays with the
--    e-signature provider. `new_student_packet` marks the templates that
--    "Issue new student paperwork" hands out. The existing template policies
--    are unchanged (admin writes; a client reads active templates, which is
--    how they get the URL).
--
-- 2. MARKED SIGNED BY THE BARN. form_submissions.signed_externally_on (the
--    date on the signed copy), marked_signed_by (who recorded it, set by the
--    database). The guard trigger is REPLACED (same body plus the new rules):
--      - a client can never complete, edit or un-sign an external-signature
--        submission, and can never set the three new columns. This matters:
--        under the old guard a client could "sign" ANY of their own pending
--        submissions by typing a name, which for a waiver would be a client
--        marking their own waiver signed;
--      - a client can only START a submission for their own family AND, on a
--        per-rider form, one of their own riders (rider_id is a bare foreign
--        key; before this a client could name another family's rider);
--      - an admin may set signed_externally_on only on an external-signature
--        template, so a native form cannot be waved through with no signature.
--        signed_note is the admin's optional note beside that date (used by
--        the bulk "Mark waiver signed" for students who signed before the app).
--    THE GUARD DOES NOT BIND THE SERVICE ROLE (it returns early on a null
--    caller, for db:seed, as before). Any server-side path writing these
--    columns with the service key is unguarded and must validate its caller;
--    the app's mark-signed action runs on the admin's own session instead.
--
-- 3. SIGNED COPIES. A private bucket, signed-forms, PDF only, object name
--    <family_id>/<submission_id>.pdf. Read: admin, and the client whose family
--    the first folder names. STAFF READ NOTHING HERE — which is why this is
--    not the existing `documents` vault, whose read policy admits staff.
--    Admin-only writes. No helper function: the policies compare the folder
--    to current_family() directly.
--
-- 4. WHAT THE INTAKE FILLS. New columns on riders (pronouns, stated_level,
--    guardian_name, media_release, media_release_at) and families (phone,
--    email, address), and a new table, emergency_contacts (two per rider).
--    AUDIT POINT: riders and families are already readable by staff under
--    their existing policies, so staff will read these new columns too, and
--    emergency_contacts is readable by staff on purpose (it is who they call).
--    Say so if a client's phone, email or address should be admin-only: that
--    needs a separate table, not a column.
--    `stated_level` is what the client says; the barn's own level_id is not
--    touched. There is no age column: age is derived from dob (CLAUDE.md), so
--    the intake asks for a date of birth.
--
-- 5. apply_intake(submission, accept). The one path from a signed intake form
--    to the records. Fills a field ONLY when the record is empty. Where a
--    value already exists it is left alone unless the admin names that field
--    in `accept` — that is Belle accepting the diff. A client may call it for
--    their own family's signed intake with an EMPTY accept list (so answers
--    land on submit); only an admin may pass a non-empty one. It refuses, for
--    the admin too, any submission whose rider is not in the submission's own
--    family. Media release is the one exception to "never overwrite": it is
--    the client's own consent, so it follows the most recently SIGNED answer
--    (signed_at newer than riders.media_release_at), including a No, and an
--    older intake applied later does not move it back.
--
-- 6. THE HANDBOOK. handbook_sections: five fixed sections, bodies EMPTY. The
--    wording is Belle's and is typed in the app, never here. Everyone signed
--    in reads; only an admin edits a body. No insert or delete policy for
--    anyone: the five sections are the structure.
--
-- 7. THE WAIVER FLAG AND THE BOOKING SWITCH. riders_without_waiver() returns
--    the active riders with no signed waiver, scoped to the caller (admin and
--    staff: all; a client: their own; anyone else: none) — staff cannot read
--    form_submissions, so the lesson row asks this instead. barn_settings is
--    one row with one switch, require_waiver_to_book, default FALSE. While it
--    is false nothing is blocked. When an admin turns it on, a CLIENT taking a
--    seat (accepting an offered lesson) for a rider with no signed waiver is
--    refused by a trigger on lesson_riders; the admin booking a rider is never
--    refused, so the barn can always override. AUDIT POINT: that trigger also
--    skips a null caller (series generation, db:seed), same caveat as above.
--
-- Idempotent: safe to re-run.

begin;

-- =============================================================================
-- 1. Form kinds
-- =============================================================================
alter table public.form_templates
  add column if not exists kind text not null default 'native',
  add column if not exists external_url text,
  add column if not exists new_student_packet boolean not null default false;

alter table public.form_templates drop constraint if exists form_templates_kind_check;
alter table public.form_templates add constraint form_templates_kind_check
  check (kind in ('native', 'external_signature', 'intake', 'acknowledgement'));

-- An external-signature template has an https link; nothing else may carry one.
alter table public.form_templates drop constraint if exists form_templates_external_url_check;
alter table public.form_templates add constraint form_templates_external_url_check
  check (
    (kind = 'external_signature' and external_url is not null and external_url ~ '^https://[^[:space:]]+$')
    or (kind <> 'external_signature' and external_url is null)
  );

-- The intake fills ONE rider's record, so it is always issued per rider.
alter table public.form_templates drop constraint if exists form_templates_intake_per_rider;
alter table public.form_templates add constraint form_templates_intake_per_rider
  check (kind <> 'intake' or applies_to = 'rider');

comment on column public.form_templates.kind is
  'native: filled and signed in the app. external_signature: signed with an outside provider at external_url, marked signed by an admin. intake: native, and its answers fill the rider and client records (apply_intake). acknowledgement: native "I have read and agree".';
comment on column public.form_templates.external_url is
  'Where an external-signature form is signed. The legal text lives there, never in this database.';
comment on column public.form_templates.new_student_packet is
  'Issued by "Issue new student paperwork".';

-- =============================================================================
-- 2. Marked signed by the barn
-- =============================================================================
alter table public.form_submissions
  add column if not exists signed_externally_on date,
  add column if not exists marked_signed_by uuid references public.profiles (id) on delete set null,
  add column if not exists signed_note text,
  add column if not exists intake_dismissed text[] not null default '{}';

comment on column public.form_submissions.signed_externally_on is
  'The date on the externally signed copy, recorded by an admin. Only for external_signature templates.';
comment on column public.form_submissions.marked_signed_by is
  'profiles.id of the admin who recorded signed_externally_on. Set by the guard trigger, never by the client.';
comment on column public.form_submissions.signed_note is
  'An admin''s note beside signed_externally_on, e.g. where the signed copy is. Only with an external signing date.';
comment on column public.form_submissions.intake_dismissed is
  'Intake field keys where the admin chose to keep the value already on file. Admin-set.';
comment on column public.form_submissions.document_path is
  'The signed PDF. Native forms: a path in the private `documents` bucket, written server-side on completion. External-signature forms: <family_id>/<submission_id>.pdf in the private `signed-forms` bucket, uploaded by an admin.';

-- Complete means signed: in the app (name + timestamp), or externally (a date).
alter table public.form_submissions drop constraint if exists form_submissions_complete_is_signed;
alter table public.form_submissions add constraint form_submissions_complete_is_signed
  check (
    status = 'pending'
    or (signed_at is not null and signed_name is not null and length(btrim(signed_name)) > 0)
    or signed_externally_on is not null
  );

-- An external signing date cannot sit on a form still marked pending.
alter table public.form_submissions drop constraint if exists form_submissions_external_date_is_complete;
alter table public.form_submissions add constraint form_submissions_external_date_is_complete
  check (signed_externally_on is null or status = 'complete');

create or replace function public.form_submissions_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role   text;
  v_family  uuid;
  v_kind    text;
  v_applies text;
begin
  -- No caller identity: db:seed writes submissions this way. This trigger
  -- does NOT bind the service role; a server-side path that writes these
  -- columns with the service key must validate its own caller.
  if auth.uid() is null then
    return new;
  end if;

  select p.role, p.family_id into v_role, v_family
    from public.profiles p where p.user_id = auth.uid();

  select t.kind, t.applies_to into v_kind, v_applies
    from public.form_templates t where t.id = new.template_id;

  if v_role = 'admin' then
    -- A signing date belongs only to an external-signature form.
    if new.signed_externally_on is not null and v_kind is distinct from 'external_signature' then
      raise exception 'Only a form signed outside the app can be marked signed by the barn.'
        using errcode = '42501';
    end if;
    -- Who recorded it is the database's to say.
    if new.signed_externally_on is null then
      new.marked_signed_by := null;
      new.signed_note := null;
    elsif tg_op = 'INSERT' or new.signed_externally_on is distinct from old.signed_externally_on then
      new.marked_signed_by := (select public.current_profile());
    else
      new.marked_signed_by := old.marked_signed_by;
    end if;
    return new;
  end if;

  if v_role is distinct from 'parent' then
    raise exception 'Only the family may complete their own forms.' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if new.family_id is distinct from v_family then
      raise exception 'You can only start a form for your own family.' using errcode = '42501';
    end if;
    -- rider_id is only a foreign key, so without this a client could start a
    -- form for their own family naming ANOTHER family's rider — and a signed
    -- intake would then write onto that rider (audit, 0033). A per-rider form
    -- must name one of the caller's own riders; a per-client form names none.
    if v_applies = 'rider' then
      if new.rider_id is null or not exists (
        select 1 from public.riders r where r.id = new.rider_id and r.family_id = v_family
      ) then
        raise exception 'A form for a rider must name one of your own riders.' using errcode = '42501';
      end if;
    elsif new.rider_id is not null then
      raise exception 'This form is for the client, not for a rider.' using errcode = '42501';
    end if;
    new.status := 'pending';
    new.signed_at := null;
    new.signed_name := null;
    new.document_path := null;
    new.signed_externally_on := null;
    new.marked_signed_by := null;
    new.signed_note := null;
    new.intake_dismissed := '{}';
    return new;
  end if;

  if old.family_id is distinct from v_family then
    raise exception 'That form belongs to another family.' using errcode = '42501';
  end if;

  if new.family_id is distinct from old.family_id
     or new.template_id is distinct from old.template_id
     or new.rider_id is distinct from old.rider_id then
    raise exception 'A form cannot be moved to another family, rider or template.'
      using errcode = '42501';
  end if;

  -- Signed outside the app: the client changes nothing on it, ever. Without
  -- this a client could type a name and mark their own waiver signed.
  if v_kind = 'external_signature' then
    raise exception 'This form is signed outside the app. The barn marks it once it is signed.'
      using errcode = '42501';
  end if;

  if old.status = 'complete' then
    raise exception 'That form is already signed. Ask the barn if it needs changing.'
      using errcode = '42501';
  end if;

  if new.status = 'complete' then
    if new.signed_name is null or length(btrim(new.signed_name)) = 0 then
      raise exception 'Type your name to sign the form.' using errcode = '42501';
    end if;
    new.signed_at := now();
  else
    new.signed_at := null;
    new.signed_name := null;
  end if;

  new.document_path := old.document_path;
  new.signed_externally_on := old.signed_externally_on;
  new.marked_signed_by := old.marked_signed_by;
  new.signed_note := old.signed_note;
  new.intake_dismissed := old.intake_dismissed;
  return new;
end;
$$;

comment on function public.form_submissions_guard() is
  'Decides which CHANGES may be made to a submission. A client: a new submission must be for their own family and, for a per-rider form, one of their own riders; identity columns are immutable, completion requires a typed name, signed_at is set by the database, a signed form cannot be edited, and an external-signature form cannot be changed at all. An admin: may record an external signing date only on an external-signature form; marked_signed_by is set here.';

revoke all on function public.form_submissions_guard() from public, anon, authenticated;

drop trigger if exists form_submissions_guard on public.form_submissions;
create trigger form_submissions_guard
  before insert or update on public.form_submissions
  for each row
  execute function public.form_submissions_guard();

-- =============================================================================
-- 3. Signed copies: a private bucket staff cannot read
-- =============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('signed-forms', 'signed-forms', false, 10485760, array['application/pdf'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Every policy names its bucket_id: one that forgot it would widen every
-- other bucket in the project.
drop policy if exists "signed-forms: read (admin, owning family)" on storage.objects;
create policy "signed-forms: read (admin, owning family)"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'signed-forms'
    and (
      (select public."current_role"()) = 'admin'
      or (
        (select public."current_role"()) = 'parent'
        and (select public.current_family()) is not null
        and (storage.foldername(name))[1] = (select public.current_family())::text
      )
    )
  );

drop policy if exists "signed-forms: admin insert" on storage.objects;
create policy "signed-forms: admin insert"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'signed-forms' and (select public."current_role"()) = 'admin');

drop policy if exists "signed-forms: admin update" on storage.objects;
create policy "signed-forms: admin update"
  on storage.objects for update to authenticated
  using (bucket_id = 'signed-forms' and (select public."current_role"()) = 'admin')
  with check (bucket_id = 'signed-forms' and (select public."current_role"()) = 'admin');

drop policy if exists "signed-forms: admin delete" on storage.objects;
create policy "signed-forms: admin delete"
  on storage.objects for delete to authenticated
  using (bucket_id = 'signed-forms' and (select public."current_role"()) = 'admin');

-- =============================================================================
-- 4. What the intake fills
-- =============================================================================
alter table public.riders
  add column if not exists pronouns text,
  add column if not exists stated_level text,
  add column if not exists guardian_name text,
  add column if not exists media_release boolean,
  add column if not exists media_release_at timestamptz;

comment on column public.riders.stated_level is
  'Riding level as the client described it on the intake form. The barn''s own assessment is level_id.';
comment on column public.riders.guardian_name is 'Parent or guardian, for a minor.';
comment on column public.riders.media_release is
  'May photos and video of this rider be used. NULL = never answered, which is not a yes. Written only by apply_intake() or an admin.';
comment on column public.riders.media_release_at is 'When the answer in media_release was signed.';

alter table public.families
  add column if not exists phone text,
  add column if not exists email text,
  add column if not exists address text;

create table if not exists public.emergency_contacts (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  rider_id     uuid not null references public.riders (id) on delete cascade,
  position     smallint not null check (position in (1, 2)),
  name         text not null check (length(btrim(name)) > 0),
  phone        text not null default '',
  relationship text not null default '',
  constraint emergency_contacts_one_per_position unique (rider_id, position)
);

alter table public.emergency_contacts enable row level security;

comment on table public.emergency_contacts is
  'Up to two emergency contacts per rider. Filled from the signed intake form (apply_intake) or by an admin. Readable by the barn (admin and staff) and by the rider''s own family.';

drop policy if exists "emergency_contacts: read (barn all, family own riders)" on public.emergency_contacts;
create policy "emergency_contacts: read (barn all, family own riders)"
  on public.emergency_contacts for select to authenticated
  using (
    (select public."current_role"()) in ('admin', 'staff')
    or (
      (select public."current_role"()) = 'parent'
      and public.family_owns_rider(rider_id)
    )
  );

drop policy if exists "emergency_contacts: admin insert" on public.emergency_contacts;
create policy "emergency_contacts: admin insert"
  on public.emergency_contacts for insert to authenticated
  with check ((select public."current_role"()) = 'admin');

drop policy if exists "emergency_contacts: admin update" on public.emergency_contacts;
create policy "emergency_contacts: admin update"
  on public.emergency_contacts for update to authenticated
  using ((select public."current_role"()) = 'admin')
  with check ((select public."current_role"()) = 'admin');

drop policy if exists "emergency_contacts: admin delete" on public.emergency_contacts;
create policy "emergency_contacts: admin delete"
  on public.emergency_contacts for delete to authenticated
  using ((select public."current_role"()) = 'admin');

-- =============================================================================
-- 5. apply_intake
-- =============================================================================

-- The one rule, in one place: an answer fills an EMPTY field; it replaces a
-- value already on file only when the admin took it (p_take).
create or replace function public.intake_pick(p_current text, p_new text, p_take boolean)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when nullif(btrim(coalesce(p_new, '')), '') is null then p_current
    when nullif(btrim(coalesce(p_current, '')), '') is null or p_take then btrim(p_new)
    else p_current
  end;
$$;

revoke all on function public.intake_pick(text, text, boolean) from public, anon, authenticated;

create or replace function public.apply_intake(p_submission uuid, p_accept text[] default '{}')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role    text := (select public."current_role"());
  v_accept  text[] := coalesce(p_accept, '{}');
  s         public.form_submissions%rowtype;
  v_kind    text;
  d         jsonb;
  v_dob     date;
  v_media   boolean;
  v_name    text;
  v_phone   text;
  v_rel     text;
  i         integer;
begin
  select * into s from public.form_submissions fs where fs.id = p_submission;
  if not found then
    raise exception 'That form is not available.' using errcode = '42501';
  end if;

  if v_role = 'admin' then
    null;
  elsif v_role = 'parent'
        and (select public.current_family()) is not null
        and s.family_id = (select public.current_family()) then
    -- A client's own answers may fill blanks. Replacing what the barn has on
    -- file is the barn's decision.
    if cardinality(v_accept) > 0 then
      raise exception 'Only the barn can replace a value already on file.' using errcode = '42501';
    end if;
  else
    raise exception 'That form is not available.' using errcode = '42501';
  end if;

  select t.kind into v_kind from public.form_templates t where t.id = s.template_id;
  if v_kind is distinct from 'intake' or s.rider_id is null or s.status <> 'complete' then
    raise exception 'Only a signed intake form can be applied.' using errcode = '42501';
  end if;

  -- The rider must belong to the SAME family as the submission. Refused for
  -- the admin too: a mismatched row (planted with the service key, or left by
  -- an older bug) must never write one family's answers onto another's rider.
  if not exists (
    select 1 from public.riders r where r.id = s.rider_id and r.family_id = s.family_id
  ) then
    raise exception 'That form does not belong to this rider''s family.' using errcode = '42501';
  end if;

  d := coalesce(s.data, '{}'::jsonb);

  -- A date of birth that is not a real date is ignored, never guessed at.
  if (d ->> 'dob') ~ '^\d{4}-\d{2}-\d{2}$' then
    begin
      v_dob := (d ->> 'dob')::date;
    exception when others then
      v_dob := null;
    end;
  end if;

  v_media := case d ->> 'media_release' when 'yes' then true when 'no' then false else null end;

  update public.riders r
     set name          = public.intake_pick(r.name, d ->> 'student_name', 'student_name' = any (v_accept)),
         pronouns      = public.intake_pick(r.pronouns, d ->> 'pronouns', 'pronouns' = any (v_accept)),
         stated_level  = public.intake_pick(r.stated_level, d ->> 'riding_level', 'riding_level' = any (v_accept)),
         guardian_name = public.intake_pick(r.guardian_name, d ->> 'guardian_name', 'guardian_name' = any (v_accept)),
         dob           = case
                           when v_dob is null then r.dob
                           when r.dob is null or 'dob' = any (v_accept) then v_dob
                           else r.dob
                         end,
         -- Consent is the client's, so it needs no accept — but it follows the
         -- LATEST SIGNED answer, not the last one applied: an older intake
         -- re-applied later must not move it back.
         media_release    = case
                              when v_media is not null and s.signed_at is not null
                                   and (r.media_release_at is null or s.signed_at > r.media_release_at)
                                then v_media
                              else r.media_release
                            end,
         media_release_at = case
                              when v_media is not null and s.signed_at is not null
                                   and (r.media_release_at is null or s.signed_at > r.media_release_at)
                                then s.signed_at
                              else r.media_release_at
                            end
   where r.id = s.rider_id;

  update public.families f
     set phone   = public.intake_pick(f.phone, d ->> 'phone', 'phone' = any (v_accept)),
         email   = public.intake_pick(f.email, d ->> 'email', 'email' = any (v_accept)),
         address = public.intake_pick(f.address, d ->> 'address', 'address' = any (v_accept))
   where f.id = s.family_id;

  -- Emergency contacts: each is taken or kept as a whole (key ec1 / ec2).
  for i in 1..2 loop
    v_name  := nullif(btrim(coalesce(d ->> format('ec%s_name', i), '')), '');
    v_phone := btrim(coalesce(d ->> format('ec%s_phone', i), ''));
    v_rel   := btrim(coalesce(d ->> format('ec%s_relationship', i), ''));
    continue when v_name is null;

    if not exists (
      select 1 from public.emergency_contacts c where c.rider_id = s.rider_id and c.position = i
    ) then
      insert into public.emergency_contacts (rider_id, position, name, phone, relationship)
      values (s.rider_id, i, v_name, v_phone, v_rel);
    elsif format('ec%s', i) = any (v_accept) then
      update public.emergency_contacts c
         set name = v_name, phone = v_phone, relationship = v_rel
       where c.rider_id = s.rider_id and c.position = i;
    end if;
  end loop;
end;
$$;

comment on function public.apply_intake(uuid, text[]) is
  'Copies a SIGNED intake form''s answers onto the rider, the client and the emergency contacts. Fills empty fields; replaces an existing value only for the field keys in p_accept, which only an admin may pass. A client may call it for their own family with an empty list. Media release follows the most recently SIGNED answer (by signed_at), whatever order forms are applied in. Refuses any submission whose rider is not in the submission''s family.';

revoke all on function public.apply_intake(uuid, text[]) from public, anon, authenticated;
grant execute on function public.apply_intake(uuid, text[]) to authenticated;

-- =============================================================================
-- 6. The handbook
-- =============================================================================
create table if not exists public.handbook_sections (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  slug       text not null unique,
  title      text not null,
  position   integer not null,
  body_md    text not null default '',
  updated_at timestamptz,
  updated_by uuid references public.profiles (id) on delete set null
);

alter table public.handbook_sections enable row level security;

comment on table public.handbook_sections is
  'The barn handbook, in fixed sections. Bodies are written by the barn in the app; this migration seeds the section headings with EMPTY bodies and no wording of its own.';

drop policy if exists "handbook_sections: read (signed in)" on public.handbook_sections;
create policy "handbook_sections: read (signed in)"
  on public.handbook_sections for select to authenticated
  using ((select public."current_role"()) in ('admin', 'staff', 'parent'));

-- Update only. No insert and no delete policy for anyone: the sections are
-- the structure, seeded below.
drop policy if exists "handbook_sections: admin update" on public.handbook_sections;
create policy "handbook_sections: admin update"
  on public.handbook_sections for update to authenticated
  using ((select public."current_role"()) = 'admin')
  with check ((select public."current_role"()) = 'admin');

-- Row policy + guard trigger: the admin may change the BODY. The slug, the
-- heading and the order are structure; and who edited it, and when, is the
-- database's to say.
create or replace function public.handbook_sections_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- No caller identity (a migration): this trigger does not bind the service
  -- role. Nothing server-side writes this table with the service key.
  if auth.uid() is null then
    return new;
  end if;

  if new.slug is distinct from old.slug
     or new.title is distinct from old.title
     or new.position is distinct from old.position then
    raise exception 'A handbook section''s heading and order cannot be changed.' using errcode = '42501';
  end if;

  new.created_at := old.created_at;
  new.updated_at := now();
  new.updated_by := (select public.current_profile());
  return new;
end;
$$;

revoke all on function public.handbook_sections_guard() from public, anon, authenticated;

drop trigger if exists handbook_sections_guard on public.handbook_sections;
create trigger handbook_sections_guard
  before update on public.handbook_sections
  for each row
  execute function public.handbook_sections_guard();

insert into public.handbook_sections (slug, title, position)
values
  ('lessons-and-pricing',        'Lessons and pricing',        1),
  ('cancellations-and-makeups',  'Cancellations and makeups',  2),
  ('barn-rules',                 'Barn rules',                 3),
  ('what-to-wear',               'What to wear',               4),
  ('shows',                      'Shows',                      5)
on conflict (slug) do nothing;

-- =============================================================================
-- 7. The waiver flag and the booking switch
-- =============================================================================
create table if not exists public.barn_settings (
  -- One row, ever: the primary key can only be TRUE.
  id                     boolean primary key default true check (id),
  require_waiver_to_book boolean not null default false,
  updated_at             timestamptz,
  updated_by             uuid references public.profiles (id) on delete set null
);

alter table public.barn_settings enable row level security;

comment on table public.barn_settings is
  'One row of switches an admin sets in the app. Not for barn facts that belong in config/barn.ts.';
comment on column public.barn_settings.require_waiver_to_book is
  'When true, a client cannot take a seat for a rider with no signed waiver (lesson_riders_require_waiver). The admin can always book. Default false: the missing waiver is only flagged.';

insert into public.barn_settings (id) values (true) on conflict (id) do nothing;

drop policy if exists "barn_settings: read (signed in)" on public.barn_settings;
create policy "barn_settings: read (signed in)"
  on public.barn_settings for select to authenticated
  using ((select public."current_role"()) in ('admin', 'staff', 'parent'));

-- Update only; the single row is seeded above and cannot be removed.
drop policy if exists "barn_settings: admin update" on public.barn_settings;
create policy "barn_settings: admin update"
  on public.barn_settings for update to authenticated
  using ((select public."current_role"()) = 'admin')
  with check ((select public."current_role"()) = 'admin');

-- Does this rider have every waiver signed? "The waiver" is any ACTIVE
-- external-signature template in the new student packet. With no such
-- template there is nothing to sign and the answer is yes.
create or replace function public.rider_has_signed_waiver(p_rider uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (
    select 1
      from public.form_templates t
      join public.riders r on r.id = p_rider
     where t.active
       and t.new_student_packet
       and t.kind = 'external_signature'
       and not exists (
         select 1
           from public.form_submissions fs
          where fs.template_id = t.id
            and fs.status = 'complete'
            and fs.family_id = r.family_id
            and (
              (t.applies_to = 'rider' and fs.rider_id = r.id)
              or (t.applies_to = 'family' and fs.rider_id is null)
            )
       )
  );
$$;

-- Internal: it answers about ANY rider, so it is not an endpoint.
revoke all on function public.rider_has_signed_waiver(uuid) from public, anon, authenticated;

-- The lesson row's flag. Scoped to the caller; staff cannot read
-- form_submissions, so they ask this instead of the table.
create or replace function public.riders_without_waiver()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select r.id
    from public.riders r
   where r.active
     and not public.rider_has_signed_waiver(r.id)
     and (
       public."current_role"() in ('admin', 'staff')
       or (
         public."current_role"() = 'parent'
         and public.current_family() is not null
         and r.family_id = public.current_family()
       )
     );
$$;

comment on function public.riders_without_waiver() is
  'Active riders with no signed waiver, limited to riders the caller may already see: all for admin and staff, their own family''s for a client, none otherwise.';

revoke all on function public.riders_without_waiver() from public, anon, authenticated;
grant execute on function public.riders_without_waiver() to authenticated;

create or replace function public.lesson_riders_require_waiver()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- No caller identity: series generation and db:seed book riders this way.
  -- This trigger does NOT bind the service role, on purpose.
  if auth.uid() is null then
    return new;
  end if;

  -- Only a client taking a seat is ever refused. The barn can always book.
  if (select public."current_role"()) is distinct from 'parent' then
    return new;
  end if;

  if not exists (select 1 from public.barn_settings bs where bs.require_waiver_to_book) then
    return new;
  end if;

  if not public.rider_has_signed_waiver(new.rider_id) then
    raise exception 'This rider needs a signed waiver before booking. Ask the barn.'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke all on function public.lesson_riders_require_waiver() from public, anon, authenticated;

drop trigger if exists lesson_riders_require_waiver on public.lesson_riders;
create trigger lesson_riders_require_waiver
  before insert on public.lesson_riders
  for each row
  execute function public.lesson_riders_require_waiver();

commit;

-- =============================================================================
-- ASSERTIONS to add with it (tests/policies.test.mjs, a "Student paperwork"
-- section) — each deny preceded by its positive control, each followed by a
-- re-read; measure deltas, never absolute counts.
--
-- Function exposure (the standing guard will fail until these are classified):
--   internal (three-role revoke, must bounce for parent AND anon):
--     intake_pick, rider_has_signed_waiver
--   entry points (granted to authenticated, gate internally):
--     apply_intake, riders_without_waiver
--   trigger functions (skipped by the inventory; assert they are not callable):
--     form_submissions_guard, handbook_sections_guard, lesson_riders_require_waiver
--   signed out: apply_intake and riders_without_waiver are refused for anon.
--
-- Templates:
--   control: admin creates an external_signature template with an https URL.
--   an external_signature template with no URL, or an http URL, is refused;
--   a native template WITH a URL is refused; an intake template scoped to
--   'family' is refused. A client reads the active template and its URL;
--   staff read no template.
--
-- External signature (the important ones):
--   control: the admin issues the waiver to family A's rider; family A reads
--     the pending submission.
--   family A CANNOT complete it by typing a name (the old guard allowed this);
--     re-read: still pending, signed_name null.
--   family A CANNOT set signed_externally_on, marked_signed_by or
--     intake_dismissed on any of their submissions (re-read unchanged), and
--     an insert by family A arrives with all three cleared.
--   control: the admin sets status complete + signed_externally_on; re-read:
--     complete, marked_signed_by = the admin's profile id even when the admin
--     sent a different value.
--   the admin CANNOT set signed_externally_on on a NATIVE template's submission.
--   a row with signed_externally_on and status pending is refused (CHECK).
--   family B and staff cannot read family A's submission (existing rule, re-run
--     against the new kinds).
--
-- Bulk mark (the app's "Mark several waivers signed", admin session, no PDF):
--   control: two riders with no waiver submission. As the admin, insert the
--     pending waiver rows then update them to complete with one
--     signed_externally_on and a signed_note; re-read: both complete, both
--     marked_signed_by = the admin, note stored, document_path null.
--   the same two statements as staff and as a client are refused (re-read:
--     no rows, nothing complete); riders_without_waiver() no longer returns
--     the two riders.
--
-- signed-forms bucket:
--   control: the admin uploads <familyA>/<submission>.pdf and reads it.
--   family A reads it; family B, staff and anon CANNOT; the public URL serves
--   nothing. Family A, staff and anon CANNOT upload, overwrite or delete
--   (re-read: object unchanged). A non-PDF upload by the admin is refused.
--
-- Cross-family write (AUDIT BLOCKER — these must exist before the flag moves):
--   control: family A inserts a pending intake for THEIR OWN rider (accepted).
--   family A inserting a submission with family_id = A and rider_id = family
--     B's rider is REFUSED; so is a per-rider template with rider_id null,
--     and a per-client template with a rider_id (re-read: no new row).
--   plant, with the service role, a COMPLETE intake with family_id = A and
--     rider_id = family B's rider, answers filled, media_release "no";
--     control: the row exists and family A can read it.
--   apply_intake on it is REFUSED for family A and REFUSED for the admin
--     (with and without an accept list); re-read family B's rider (name, dob,
--     pronouns, stated_level, guardian_name, media_release, media_release_at),
--     family B's phone/email/address and family B's emergency contacts: all
--     unchanged, no contact row added. Delete the planted row.
--
-- Intake:
--   control: family A signs an intake for their rider with every field; before
--     applying, the rider's new columns are null.
--   apply_intake as family A with an empty list fills the empty fields
--     (re-read rider, family, both emergency contacts) and sets media_release.
--   apply_intake as family A does NOT overwrite a field that already has a
--     value (seed a different phone first; re-read: unchanged).
--   family A CANNOT pass a non-empty accept list (re-read: unchanged).
--   family A CANNOT apply family B's intake; staff and anon cannot apply any.
--   apply_intake on a PENDING intake, and on a non-intake submission, is
--     refused for the admin too.
--   control: the admin applies with accept = ['phone','ec1']; re-read: those
--     two replaced, every other existing value untouched.
--   media release: a later signed "no" replaces an earlier "yes" without being
--     in the accept list, and media_release_at becomes that form's signed_at.
--   then RE-APPLY THE OLDER "yes" intake (as the admin): media_release stays
--     "no" and media_release_at does not move (re-read both).
--   signed_note: a client CANNOT set it (re-read null); the admin setting it
--     with no signed_externally_on has it cleared by the guard.
--   a malformed dob is ignored (re-read: dob unchanged), not an error.
--   family A CANNOT update riders.media_release, pronouns, stated_level or
--     guardian_name directly, nor families.phone/email/address (existing
--     admin-only write policies; assert against the new columns by name).
--
-- emergency_contacts:
--   control: the admin inserts one for family A's rider.
--   family A reads it; staff read it; family B and anon CANNOT.
--   family A and staff CANNOT insert, update or delete (re-read unchanged).
--   a third contact (position 3) is refused for the admin and the service role.
--
-- handbook_sections:
--   control: five sections exist with empty bodies; admin, staff and a client
--     all read five; anon reads none.
--   control: the admin updates a body; re-read: body changed, updated_by = the
--     admin's profile, updated_at set.
--   the admin CANNOT change slug, title or position (re-read unchanged), and
--     cannot insert or delete a section.
--   staff and a client CANNOT update a body (re-read unchanged).
--
-- Reminder (no new SQL: "Send reminder" inserts into notifications on the
-- admin's session, under the existing "notifications: admin insert" policy):
--   control: the admin inserts a paperwork_reminder for family A's login and
--     family A reads it; family B does not; staff and a client CANNOT insert
--     one for anybody (re-read: no new row).
--
-- barn_settings and the booking switch:
--   control: one row, require_waiver_to_book false; all three roles read it.
--   staff and a client CANNOT update it; nobody can insert a second row or
--     delete the first (admin included).
--   riders_without_waiver(): with the waiver template active and family A's
--     rider unsigned, the admin and staff get that rider; family A gets only
--     their own; family B does not get family A's rider; after the admin
--     marks it signed the rider is gone for everyone. With no active waiver
--     template it returns nobody.
--   switch OFF (control): family A accepts an offered seat for an unsigned
--     rider and is booked.
--   switch ON: the same accept is REFUSED for the unsigned rider (re-read: no
--     lesson_riders row, offer still open) and SUCCEEDS once the waiver is
--     marked signed; the admin can book the unsigned rider with the switch on.
--   Restore the switch to false at the end of the section, so the suite still
--   passes twice in a row with no re-seed.
-- =============================================================================
