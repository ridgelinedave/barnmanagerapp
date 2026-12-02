-- 0034 — horses on an invite: a boarder's horses become their family's on accept.
--
-- Applied 2026-12-02 for the Boarder invite (David: "sets those horses' owner on
-- accept"). Applied with `npm run db:apply -- <file>` on monarch-test, gated
-- there, then `npm run db:apply:prod -- <file>`. Its assertions are in
-- tests/policies.test.mjs (section "invite horses").
--
-- WHY. Belle invites boarders: a client login whose family owns a horse and
-- has no riders. "Boarder" is DERIVED, never stored (CLAUDE.md — the role is
-- still `parent`), so the invite only needs to carry which horses the family
-- will own. Ownership is set when the person ACCEPTS, not when the invite is
-- made: a revoked or expired invite leaves every horse exactly as it was.
--
-- WHAT. public.invite_horses (invite_id, horse_id) — the same shape and rules
-- as invite_tags (0031). Admin only, RLS in this migration, default deny for
-- everyone else (an invitee never reads it — the claim runs server-side).
-- Deleting an invite or a horse deletes the link.
--
-- THE CLAIM (app/invite/[token]/actions.ts) is the only reader besides the
-- admin. It runs with the service role, so RLS does not guard it; its own
-- rule 1 does: the horses are read from invite_horses for THIS invite, never
-- from anything the claimant posts, and are given only to the invite's own
-- family on a client invite. If setting the owner fails, the account is rolled
-- back and the invite released, as for a failed profile insert.
--
-- No function, no trigger: nothing new for the standing guard to classify.
-- Idempotent: safe to re-run.

begin;

create table if not exists public.invite_horses (
  invite_id  uuid not null references public.invites (id) on delete cascade,
  horse_id   uuid not null references public.horses (id) on delete cascade,
  primary key (invite_id, horse_id)
);

alter table public.invite_horses enable row level security;

create index if not exists invite_horses_horse_id_idx on public.invite_horses (horse_id);

comment on table public.invite_horses is
  'Horses an invite carries; their owner_family_id is set to the invite''s family at claim (server-side, from this table only). Admin only.';

drop policy if exists "invite_horses: admin read" on public.invite_horses;
create policy "invite_horses: admin read"
  on public.invite_horses for select to authenticated
  using ((select public."current_role"()) = 'admin');

drop policy if exists "invite_horses: admin insert" on public.invite_horses;
create policy "invite_horses: admin insert"
  on public.invite_horses for insert to authenticated
  with check ((select public."current_role"()) = 'admin');

drop policy if exists "invite_horses: admin delete" on public.invite_horses;
create policy "invite_horses: admin delete"
  on public.invite_horses for delete to authenticated
  using ((select public."current_role"()) = 'admin');

-- No UPDATE policy: a link is added or removed, never edited.

commit;
