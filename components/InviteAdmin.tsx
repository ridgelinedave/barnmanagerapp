"use client";

import { useActionState, useEffect, useId, useRef, useState, useTransition } from "react";
import {
  createInvite,
  regenerateInvite,
  revokeInvite,
  type InviteState,
} from "@/app/(app)/manage/team/invite-actions";
import { Button } from "@/components/ui/Button";
import { CheckRow, Field, FormFeedback, Input, Select } from "@/components/ui/Field";
import { Callout, Chip, ChipRow, Sunk } from "@/components/ui/primitives";
import { Icon } from "@/components/ui/Icon";
import {
  INVITE_LIFETIME_DAYS,
  INVITE_STATUS_LABELS,
  inviteShareText,
  invitePath,
  inviteStatus,
  type Invite,
} from "@/lib/invites";
import { shareOrigin } from "@/lib/site";
import { barn } from "@/config/barn";
import {
  PERMISSION_FLAGS,
  PERMISSION_FLAG_LABELS,
  type Family,
  type Role,
} from "@/lib/types";

const EMPTY: InviteState = { error: null, message: null };

const ROLE_LABELS: Record<Role, string> = { admin: "Admin", staff: "Staff", parent: "Client" };

/**
 * Inviting someone.
 *
 * Same role/family/flags rules as the rest of the Team panel, and the same
 * reason for them: an admin holds every permission implicitly and a parent
 * holds none, so the flag checkboxes only exist for staff. The form does not
 * grey them out for the other roles — it does not render them, because a
 * disabled checkbox still reads as "a thing you could have".
 */
/** "Boarder" is a form choice, not a role: a client login whose family owns horses. */
type InviteKind = Role | "boarder";
const KIND_OPTIONS: [InviteKind, string][] = [
  ["parent", "Client"],
  ["boarder", "Boarder"],
  ["staff", "Staff"],
  ["admin", "Admin"],
];

export function InviteForm({
  families,
  tags = [],
  horses = [],
}: {
  families: Family[];
  tags?: { id: string; name: string }[];
  horses?: { id: string; name: string; owner_family_id: string | null }[];
}) {
  const [state, formAction, pending] = useActionState(createInvite, EMPTY);
  const [role, setRole] = useState<InviteKind>("parent");
  const [familyChoice, setFamilyChoice] = useState("");
  const id = useId();
  const familyName = new Map(families.map((f) => [f.id, f.name]));

  // Submitted inside a transition rather than as <form action>: React 19 resets
  // a form after every action, so a refused invite (no horse ticked, say) would
  // wipe the name and everything else typed. It is reset here on success only.
  const formRef = useRef<HTMLFormElement>(null);
  const [, startTransition] = useTransition();
  const [seenState, setSeenState] = useState(state);
  if (state !== seenState) {
    setSeenState(state);
    if (state.message) {
      setRole("parent");
      setFamilyChoice("");
    }
  }
  useEffect(() => {
    if (state.message) formRef.current?.reset();
  }, [state]);

  return (
    <form
      ref={formRef}
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        startTransition(() => formAction(data));
      }}
      className="flex flex-col gap-3"
    >
      <Field label="Name" htmlFor={`${id}-name`}>
        <Input id={`${id}-name`} name="full_name" required autoComplete="off" />
      </Field>

      <Field label="Role" htmlFor={`${id}-role`}>
        <Select
          id={`${id}-role`}
          name="role"
          value={role}
          onChange={(event) => setRole(event.target.value as InviteKind)}
        >
          {KIND_OPTIONS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
      </Field>

      {role === "boarder" && (
        <>
          <Field label="Family" htmlFor={`${id}-bfamily`}>
            <Select
              id={`${id}-bfamily`}
              name="family_id"
              required
              value={familyChoice}
              onChange={(event) => setFamilyChoice(event.target.value)}
            >
              <option value="" disabled>
                Pick a family
              </option>
              <option value="new">New family…</option>
              {families.map((family) => (
                <option key={family.id} value={family.id}>
                  {family.name}
                </option>
              ))}
            </Select>
          </Field>
          {familyChoice === "new" && (
            <Field label="New family name" htmlFor={`${id}-newfamily`}>
              <Input id={`${id}-newfamily`} name="new_family_name" required autoComplete="off" />
            </Field>
          )}
          <fieldset className="flex flex-col gap-2">
            <legend className="pb-1 text-label font-medium text-ink">Horses they own</legend>
            {horses.length === 0 ? (
              <p className="text-caption text-muted">No horses yet.</p>
            ) : (
              horses.map((horse) => (
                <CheckRow
                  key={horse.id}
                  name="horse_id"
                  value={horse.id}
                  label={
                    horse.owner_family_id && horse.owner_family_id !== familyChoice
                      ? `${horse.name} (owned by ${familyName.get(horse.owner_family_id) ?? "another client"})`
                      : horse.name
                  }
                />
              ))
            )}
            <p className="text-caption text-muted">They become the family&apos;s when the invite is accepted.</p>
          </fieldset>
        </>
      )}

      {role === "parent" && (
        <Field
          label="Family"
          htmlFor={`${id}-family`}
          optional
          hint="Without it they'll see an empty app."
        >
          <Select id={`${id}-family`} name="family_id" defaultValue="">
            <option value="">Not set yet</option>
            {families.map((family) => (
              <option key={family.id} value={family.id}>
                {family.name}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {role === "staff" && (
        <div className="flex flex-col gap-2">
          <p className="text-label font-medium text-ink">What they can manage</p>
          {PERMISSION_FLAGS.map((flag) => (
            <label
              key={flag}
              className="flex min-h-12 items-center gap-3 rounded-control border border-line bg-surface px-3"
            >
              <input
                type="checkbox"
                name={flag}
                className="size-5 shrink-0 accent-[var(--accent)]"
              />
              <span className="text-body text-ink">{PERMISSION_FLAG_LABELS[flag]}</span>
            </label>
          ))}
          <p className="text-caption text-muted">
            Leave all three unticked for someone who only needs to see the day and clock in.
          </p>
        </div>
      )}

      {role === "admin" && (
        <Callout tone="gold" icon="alert">
          An admin can see and change everything, including removing your own access.
        </Callout>
      )}

      <Field
        label="Email"
        htmlFor={`${id}-email`}
        optional
        hint="If you leave it blank they'll choose one when they set up their login."
      >
        <Input id={`${id}-email`} name="email" type="email" inputMode="email" autoComplete="off" />
      </Field>

      <Field label="Phone" htmlFor={`${id}-phone`} optional>
        <Input id={`${id}-phone`} name="phone" type="tel" inputMode="tel" autoComplete="off" />
      </Field>

      {/* Tags they get the moment they accept — e.g. the Academy, for a Circle
          member (migration 0031). Shown once the barn has a tag. */}
      {tags.length > 0 && (
        <fieldset className="flex flex-col gap-2">
          <legend className="pb-1 text-label font-medium text-ink">
            Tags <span className="font-normal text-muted">(optional)</span>
          </legend>
          {tags.map((tag) => (
            <CheckRow key={tag.id} label={tag.name} name="tag_id" value={tag.id} />
          ))}
          <p className="text-caption text-muted">They get these the moment they accept.</p>
        </fieldset>
      )}

      <FormFeedback error={state.error} message={state.message} />

      <Button type="submit" variant="primary" block disabled={pending}>
        {pending ? "Creating…" : "Create invite link"}
      </Button>

      <p className="text-caption text-muted">
        No email is sent. The link lasts {INVITE_LIFETIME_DAYS} days.
      </p>
    </form>
  );
}

/**
 * One invite in the pending list.
 *
 * The link is a bearer credential — whoever holds it can create an account with
 * the role written on it — so it gets the same treatment as the calendar URL:
 * shown in full so it can be checked, with the consequence said out loud, and
 * revocable in one tap.
 */
/** The invite link and its copy actions, shared by the phone row and the desktop table. */
function useInviteCopy(invite: Invite, barnName: string) {
  const [copied, setCopied] = useState<"link" | "message" | null>(null);

  // The barn's own address in production (config: barn.appHost), even when
  // the admin is on the old vercel.app host; the dev server's locally.
  const url =
    typeof window === "undefined"
      ? invitePath(invite.token)
      : `${shareOrigin(window.location.host, window.location.protocol.replace(":", ""), barn.appHost)}${invitePath(invite.token)}`;

  async function copy(what: "link" | "message") {
    const text =
      what === "link"
        ? url
        : inviteShareText({
            fullName: invite.full_name,
            barnName,
            url,
            expiresAt: invite.expires_at,
          });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      window.setTimeout(() => setCopied(null), 2500);
    } catch {
      // A silently-failing copy button is worse than none: fall back to
      // selecting the text so it can be copied by hand.
      window.prompt("Copy this:", text);
    }
  }

  return { url, copied, copy };
}

/**
 * The desktop table's controls for one invite: copy the link, or copy a
 * message to send. Only for a pending invite — an expired one has nothing
 * worth copying.
 */
export function InviteTableActions({ invite, barnName }: { invite: Invite; barnName: string }) {
  const { copied, copy } = useInviteCopy(invite, barnName);
  if (inviteStatus(invite) !== "pending") return null;

  return (
    <span className="flex justify-end gap-1.5">
      <Button type="button" size="sm" variant="secondary" onClick={() => copy("link")}>
        {copied === "link" ? "Copied" : "Copy link"}
      </Button>
      <Button type="button" size="sm" variant="secondary" onClick={() => copy("message")}>
        {copied === "message" ? "Copied" : "Copy message"}
      </Button>
    </span>
  );
}

export function InviteRow({
  invite,
  familyName,
  barnName,
  horseNames = [],
}: {
  invite: Invite;
  familyName: string | null;
  barnName: string;
  /** Horses a boarder's invite carries (0034); any at all makes it a boarder's. */
  horseNames?: string[];
}) {
  const { url, copied, copy } = useInviteCopy(invite, barnName);
  const status = inviteStatus(invite);

  const tone =
    status === "pending" ? "gold" : status === "accepted" ? "forest" : "neutral";

  return (
    <Sunk className="flex flex-col gap-2">
      <div className="flex items-baseline gap-3">
        <p className="min-w-0 flex-1 font-display text-heading leading-snug text-ink">
          {invite.full_name}
        </p>
        <Chip
          value={INVITE_STATUS_LABELS[status]}
          tone={tone}
          icon={status === "accepted" ? "check" : status === "pending" ? "clock" : "alert"}
        />
      </div>

      <ChipRow>
        <Chip label="Role" value={horseNames.length ? "Boarder" : ROLE_LABELS[invite.role]} />
        {familyName && <Chip label="Family" value={familyName} />}
        {horseNames.length > 0 && <Chip label={horseNames.length === 1 ? "Horse" : "Horses"} value={horseNames.join(", ")} />}
        {PERMISSION_FLAGS.filter((flag) => invite[flag]).map((flag) => (
          <Chip key={flag} value={PERMISSION_FLAG_LABELS[flag]} icon="check" tone="forest" />
        ))}
      </ChipRow>

      <p className="text-caption text-muted">
        {invite.email ? `${invite.email} · ` : ""}
        {status === "accepted"
          ? "They've set up their login."
          : status === "pending"
            ? `Expires ${new Date(invite.expires_at).toLocaleDateString()}`
            : `Expired ${new Date(invite.expires_at).toLocaleDateString()}`}
      </p>

      {status === "pending" && (
        <>
          {/* break-all, not truncate: a token you cannot read is a token you
              cannot check against the one you pasted into a text. */}
          <div className="rounded-control border border-line bg-surface p-2.5">
            <p className="break-all text-caption text-ink">{url}</p>
          </div>

          <div className="flex flex-col gap-2">
            <Button type="button" variant="primary" block onClick={() => copy("link")}>
              {copied === "link" ? "Copied" : "Copy link"}
            </Button>
            <Button type="button" variant="secondary" block onClick={() => copy("message")}>
              {copied === "message" ? "Copied" : "Copy a message to send"}
            </Button>
          </div>

          <p className="text-caption text-muted">
            Anyone with this link can create a {ROLE_LABELS[invite.role].toLowerCase()} account.
            Send it to one person, and revoke it if it goes astray.
          </p>
        </>
      )}

      {status !== "accepted" && (
        <div className="flex gap-2">
          <form action={regenerateInvite} className="flex-1">
            <input type="hidden" name="id" value={invite.id} />
            <Button type="submit" variant="secondary" block>
              <Icon name="plus" className="size-4" strokeWidth={2} />
              New link
            </Button>
          </form>
          {status === "pending" && (
            <form action={revokeInvite} className="flex-1">
              <input type="hidden" name="id" value={invite.id} />
              <Button type="submit" variant="danger" block>
                Revoke
              </Button>
            </form>
          )}
        </div>
      )}
    </Sunk>
  );
}
