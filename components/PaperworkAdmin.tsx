"use client";

import { useActionState, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, buttonClass } from "@/components/ui/Button";
import { CheckRow, Field, FormFeedback, Input, Select, Textarea } from "@/components/ui/Field";
import { OverflowMenu } from "@/components/ui/OverflowMenu";
import {
  issuePaperwork,
  markManySigned,
  markSigned,
  sendWaiverReminder,
  resolveIntake,
  setWaiverLink,
  setWaiverRequired,
  type PaperworkState,
} from "@/app/(app)/manage/paperwork/actions";
import type { IntakeConflict } from "@/lib/paperwork-defs";

const EMPTY: PaperworkState = { error: null, message: null };
const PRIMARY_LINK = buttonClass("primary");

/** "Issue new student paperwork" for one client. Idempotent on the server. */
export function IssuePaperworkButton({ familyId, label = "Issue new student paperwork" }: { familyId: string; label?: string }) {
  const [state, action, pending] = useActionState(issuePaperwork, EMPTY);
  return (
    <form action={action} className="flex flex-col gap-2">
      <input type="hidden" name="family_id" value={familyId} />
      <Button type="submit" variant="secondary" disabled={pending} className="self-start">
        {pending ? "Issuing" : label}
      </Button>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}

/**
 * Mark an externally signed form as signed: a second step, like delete, so a
 * stray tap cannot record a waiver that was never signed.
 */
export function MarkSignedForm({ submissionId, today }: { submissionId: string; today: string }) {
  const [state, action, pending] = useActionState(markSigned, EMPTY);
  const [open, setOpen] = useState(false);
  const id = useId();

  if (!open) {
    return (
      <Button type="button" variant="secondary" onClick={() => setOpen(true)} className="self-start">
        Mark waiver signed
      </Button>
    );
  }

  return (
    <form action={action} className="flex w-full flex-col gap-3 rounded-control bg-surface p-3">
      <input type="hidden" name="id" value={submissionId} />
      <Field label="Date signed" htmlFor={`${id}-date`}>
        <Input id={`${id}-date`} name="signed_on" type="date" required max={today} defaultValue={today} />
      </Field>
      <Field label="Signed copy" htmlFor={`${id}-pdf`} optional hint="PDF, up to 10 MB. Only you and this client can open it.">
        <Input id={`${id}-pdf`} name="pdf" type="file" accept="application/pdf" className="py-2.5" />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
          Cancel
        </Button>
        {/* Outlined: the screen's one filled button is "Issue paperwork". */}
        <Button type="submit" variant="secondary" disabled={pending}>
          {pending ? "Saving" : "Save as signed"}
        </Button>
      </div>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}

/** One difference between a signed intake and the record: on file, answered, and the two answers. */
export function IntakeConflictRow({ submissionId, conflict }: { submissionId: string; conflict: IntakeConflict }) {
  const [state, action, pending] = useActionState(resolveIntake, EMPTY);
  return (
    <form action={action} className="flex flex-col gap-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
      <input type="hidden" name="id" value={submissionId} />
      <input type="hidden" name="key" value={conflict.key} />
      <p className="font-condensed text-micro uppercase text-muted">{conflict.label}</p>
      <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-caption">
        <dt className="text-muted">On file</dt>
        <dd className="break-words text-ink">{conflict.onFile}</dd>
        <dt className="text-muted">Answered</dt>
        <dd className="break-words font-semibold text-ink">{conflict.answered}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" name="choice" value="keep" variant="secondary" disabled={pending}>
          Keep on file
        </Button>
        <Button type="submit" name="choice" value="accept" variant="secondary" disabled={pending}>
          Use answer
        </Button>
      </div>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}

/** The booking switch. */
export function WaiverRequiredForm({ required }: { required: boolean }) {
  const [state, action, pending] = useActionState(setWaiverRequired, EMPTY);
  return (
    <form action={action} className="flex flex-col gap-3">
      <CheckRow name="required" label="A client cannot book a rider with no signed waiver" defaultChecked={required} />
      <p className="text-caption text-muted">Off: the rider is only flagged. You can always book any rider yourself.</p>
      <Button type="submit" variant="secondary" disabled={pending} className="self-start">
        {pending ? "Saving" : "Save"}
      </Button>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}

/**
 * The waiver setting: the signing link and the line a client reads before
 * they leave for it. Controlled, so a refused link stays in the field next
 * to its error instead of being reset away.
 */
export function WaiverLinkForm({ url, line }: { url: string; line: string }) {
  const [state, action, pending] = useActionState(setWaiverLink, EMPTY);
  const [urlValue, setUrlValue] = useState(url);
  const [lineValue, setLineValue] = useState(line);
  const id = useId();
  return (
    <form action={action} className="flex flex-col gap-3">
      <Field label="Waiver link" htmlFor={`${id}-url`} hint="https:// only.">
        <Input
          id={`${id}-url`}
          name="url"
          type="url"
          inputMode="url"
          required
          maxLength={2000}
          value={urlValue}
          onChange={(e) => setUrlValue(e.target.value)}
        />
      </Field>
      <Field label="Shown to clients" htmlFor={`${id}-line`} hint="Clients read this before the link opens.">
        <Textarea
          id={`${id}-line`}
          name="line"
          required
          maxLength={300}
          value={lineValue}
          onChange={(e) => setLineValue(e.target.value)}
        />
      </Field>
      <Button type="submit" variant="secondary" disabled={pending} className="self-start">
        {pending ? "Saving" : "Save"}
      </Button>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}

/** "Send reminder": an in-app notification to the client. */
export function SendReminderButton({ riderId }: { riderId: string }) {
  const [state, action, pending] = useActionState(sendWaiverReminder, EMPTY);
  return (
    <form action={action} className="flex flex-col gap-1.5">
      <input type="hidden" name="rider_id" value={riderId} />
      <Button type="submit" variant="secondary" disabled={pending}>
        {pending ? "Sending" : "Send reminder"}
      </Button>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}

/** The rider row's ⋯ menu. */
export function RiderMenu({ riderName, familyId, copyUrl }: { riderName: string; familyId: string; copyUrl: string | null }) {
  const router = useRouter();
  const issue = useRef<HTMLFormElement>(null);
  const [state, action] = useActionState(issuePaperwork, EMPTY);
  return (
    <div className="flex shrink-0 flex-col items-end">
      <form ref={issue} action={action} className="hidden">
        <input type="hidden" name="family_id" value={familyId} />
      </form>
      <OverflowMenu
        label={`More for ${riderName}`}
        items={[
          { label: "Issue missing forms", onSelect: () => issue.current?.requestSubmit() },
          ...(copyUrl ? [{ label: "Open signed waiver", onSelect: () => window.open(copyUrl, "_blank", "noopener") }] : []),
          { label: "Open in Team and access", onSelect: () => router.push("/manage/team") },
        ]}
      />
      <FormFeedback error={state.error} message={state.message} />
    </div>
  );
}

/**
 * THE SCREEN'S ONE FILLED BUTTON. Pick a student nothing has been issued to
 * yet; with nobody left to pick, it leads to where a new student is added
 * (which issues the paperwork as part of adding them).
 */
export function IssueToStudentForm({ students }: { students: { familyId: string; label: string }[] }) {
  const [state, action, pending] = useActionState(issuePaperwork, EMPTY);
  const id = useId();
  return (
    <form action={action} className="flex flex-col gap-3 lg:max-w-xl">
      {students.length > 0 && (
        <Field label="Student" htmlFor={id}>
          <Select id={id} name="family_id" required defaultValue="">
            <option value="" disabled>
              Choose a student
            </option>
            {students.map((s) => (
              <option key={s.label} value={s.familyId}>
                {s.label}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {students.length > 0 ? (
        <Button type="submit" variant="primary" disabled={pending} className="self-start">
          {pending ? "Issuing" : "Issue paperwork to a new student"}
        </Button>
      ) : (
        <a href="/manage/team" className={`${PRIMARY_LINK} self-start`}>
          Issue paperwork to a new student
        </a>
      )}
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}

/**
 * BULK "Mark waiver signed", for students who signed the barn's own packet
 * before the app: tick riders, give one date and an optional note. Closed
 * until asked for, so it is never pressed by accident, and outlined — the
 * screen's one filled button is "Issue paperwork".
 */
export function BulkMarkSignedForm({ riders, today }: { riders: { id: string; label: string }[]; today: string }) {
  const [state, action, pending] = useActionState(markManySigned, EMPTY);
  const [open, setOpen] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const id = useId();

  if (riders.length === 0) return null;
  if (!open) {
    return (
      <Button type="button" variant="secondary" onClick={() => setOpen(true)} className="self-start">
        Mark several waivers signed
      </Button>
    );
  }

  const setAll = (checked: boolean) =>
    form.current?.querySelectorAll<HTMLInputElement>('input[name="rider_id"]').forEach((box) => (box.checked = checked));

  return (
    // The section around it carries the heading (app/(app)/manage/paperwork).
    <form ref={form} action={action} className="flex flex-col gap-3">
      <p className="text-caption text-muted">For riders who already signed on paper or at the link. Each is recorded as signed on the date below.</p>
      <div className="flex gap-2">
        <Button type="button" variant="ghost" onClick={() => setAll(true)}>
          Select all
        </Button>
        <Button type="button" variant="ghost" onClick={() => setAll(false)}>
          Clear
        </Button>
      </div>
      <fieldset className="flex max-h-80 flex-col gap-1.5 overflow-y-auto">
        <legend className="sr-only">Riders</legend>
        {riders.map((rider) => (
          <CheckRow key={rider.id} name="rider_id" value={rider.id} label={rider.label} />
        ))}
      </fieldset>
      <Field label="Date signed" htmlFor={`${id}-date`}>
        <Input id={`${id}-date`} name="signed_on" type="date" required max={today} />
      </Field>
      <Field label="Note" htmlFor={`${id}-note`} optional hint="Internal. Clients never see it.">
        <Input id={`${id}-note`} name="note" maxLength={200} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" variant="secondary" disabled={pending}>
          {pending ? "Saving" : "Mark selected signed"}
        </Button>
      </div>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}
