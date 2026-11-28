"use client";

import { useActionState, useId } from "react";
import { Button } from "@/components/ui/Button";
import { Field, FormFeedback, Textarea } from "@/components/ui/Field";
import { saveHandbookSection, type HandbookState } from "@/app/(app)/more/handbook/actions";
import type { HandbookSection } from "@/lib/types";

const EMPTY: HandbookState = { error: null, message: null };

/** One handbook section's wording, for the admin. The heading is fixed. */
export function HandbookSectionEditor({ section }: { section: HandbookSection }) {
  const [state, action, pending] = useActionState(saveHandbookSection, EMPTY);
  const id = useId();
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="id" value={section.id} />
      <Field label={section.title} htmlFor={id}>
        <Textarea id={id} name="body_md" rows={8} defaultValue={section.body_md} />
      </Field>
      <Button type="submit" variant="secondary" disabled={pending} className="self-start">
        {pending ? "Saving" : "Save"}
      </Button>
      <FormFeedback error={state.error} message={state.message} />
    </form>
  );
}
