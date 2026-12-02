"use client";

import { useActionState, useContext, useEffect, useState, useTransition } from "react";
import { Button } from "@/components/ui/Button";
import { SheetContext } from "@/components/ui/Sheet";
import type { DeleteImpact, DeletedState } from "@/app/(app)/manage/team/delete-actions";

/**
 * The app's delete confirmation (ConfirmDelete's pattern: inline, Keep first
 * and focused, the destructive answer a danger ghost) for a record whose
 * delete takes other things with it — a rider, a family. The first tap asks
 * the server what goes and what stays, and the question names all of it
 * before anything is deleted. On success the dialog it sits in closes.
 */
export function DeleteWithImpact({
  id,
  name,
  label,
  loadImpact,
  action,
}: {
  id: string;
  /** As the person would say it: "Ava Whitfield", "the Whitfield family". */
  name: string;
  /** The first button: "Delete rider". */
  label: string;
  loadImpact: (id: string) => Promise<DeleteImpact>;
  action: (prev: DeletedState, formData: FormData) => Promise<DeletedState>;
}) {
  const [impact, setImpact] = useState<DeleteImpact | null>(null);
  const [checking, startChecking] = useTransition();
  const [state, formAction, pending] = useActionState(action, { error: null, done: false });
  const sheet = useContext(SheetContext);

  useEffect(() => {
    if (state.done) sheet?.close();
  }, [state.done, sheet]);

  if (!impact || impact.error) {
    return (
      <div className="flex flex-col gap-2">
        <Button
          type="button"
          variant="danger"
          arrow={false}
          className="self-start"
          disabled={checking}
          onClick={() => startChecking(async () => setImpact(await loadImpact(id)))}
        >
          {checking ? "Checking…" : label}
        </Button>
        {impact?.error && (
          <p role="alert" className="text-caption text-danger">
            {impact.error}
          </p>
        )}
      </div>
    );
  }

  return (
    <form action={formAction} role="group" aria-label={`Delete ${name}`} className="flex flex-col gap-3 rounded-control border border-danger/35 p-3">
      <input type="hidden" name="id" value={id} />
      <p className="text-body font-semibold text-ink">Delete {name}? This cannot be undone.</p>
      {impact.goes.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="font-condensed text-label uppercase text-muted">Deleted with it</p>
          <ul className="list-disc pl-5 text-body text-ink">
            {impact.goes.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {impact.stays.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="font-condensed text-label uppercase text-muted">Stays</p>
          <ul className="list-disc pl-5 text-body text-ink">
            {impact.stays.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {/* KEEP FIRST, focused: a stray second tap or Enter keeps it. */}
        <Button autoFocus type="button" variant="secondary" arrow={false} onClick={() => setImpact(null)} disabled={pending}>
          Keep
        </Button>
        <Button type="submit" variant="danger" arrow={false} disabled={pending}>
          {pending ? "Deleting…" : label}
        </Button>
      </div>
      {state.error && (
        <p role="alert" className="text-caption text-danger">
          {state.error}
        </p>
      )}
    </form>
  );
}
