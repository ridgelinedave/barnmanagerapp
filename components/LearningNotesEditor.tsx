"use client";

import { useActionState, useState } from "react";
import { FormFeedback, Textarea } from "@/components/ui/Field";
import { Button } from "@/components/ui/Button";
import { saveLessonNotes, type LearningState } from "@/app/(app)/lessons/learn/actions";

const EMPTY: LearningState = { error: null, message: null };

/**
 * The admin's notes editor for one lesson. The barn owner writes these
 * herself — nothing here is pre-filled, summarised or suggested.
 *
 * No label of its own: the lesson screen's one "Notes" heading labels the
 * textarea (`labelledBy`), so the word is not printed twice.
 *
 * Save is OUTLINED (Mark complete is the lesson page's one primary) and is
 * enabled only once the text differs from what was last saved.
 */
export function LearningNotesEditor({
  lessonId,
  moduleId,
  notes,
  labelledBy,
}: {
  lessonId: string;
  moduleId: string;
  notes: string;
  labelledBy: string;
}) {
  const [draft, setDraft] = useState(notes);
  const [saved, setSaved] = useState(notes);
  const [state, formAction, pending] = useActionState(async (prev: LearningState, formData: FormData) => {
    const result = await saveLessonNotes(prev, formData);
    if (!result.error) setSaved(String(formData.get("notes") ?? ""));
    return result;
  }, EMPTY);
  const changed = draft !== saved;

  return (
    <form action={formAction} className="flex flex-col gap-3">
      <input type="hidden" name="lesson_id" value={lessonId} />
      <input type="hidden" name="module_id" value={moduleId} />
      <Textarea
        id={`notes-${lessonId}`}
        name="notes"
        rows={8}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        aria-labelledby={labelledBy}
        aria-describedby={`notes-help-${lessonId}`}
      />
      <p id={`notes-help-${lessonId}`} className="text-caption text-muted">
        A blank line starts a new paragraph. Start a line with “- ” for a bullet. **Two stars** make text bold. Web
        addresses become links.
      </p>
      <FormFeedback error={state.error} message={state.message} />
      <Button type="submit" variant="secondary" arrow={false} disabled={pending || !changed} className="self-start">
        {pending ? "Saving…" : "Save notes"}
      </Button>
    </form>
  );
}
