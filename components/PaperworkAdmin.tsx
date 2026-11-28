"use client";

import { useActionState, useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { CheckRow, Field, FormFeedback, Input } from "@/components/ui/Field";
import {
  issuePaperwork,
  markSigned,
  resolveIntake,
  setWaiverRequired,
  type PaperworkState,
} from "@/app/(app)/manage/paperwork/actions";
import type { IntakeConflict } from "@/lib/paperwork-defs";

const EMPTY: PaperworkState = { error: null, message: null };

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
        Mark signed
      </Button>
    );
  }

  return (
    <form action={action} className="flex flex-col gap-3">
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
        <Button type="submit" variant="primary" disabled={pending}>
          {pending ? "Saving" : "Mark signed"}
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
