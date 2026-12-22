"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/Button";
import { FormFeedback } from "@/components/ui/Field";
import {
  createLessonTemplate,
  type TemplateState,
} from "@/app/(app)/manage/lesson-templates/actions";
import { WEEKDAY_NAMES } from "@/lib/dates";
import { LessonLengthField, LessonSeatsField, useLessonShape } from "@/components/LessonTypeFields";
import { LESSON_TYPE_DEFS } from "@/lib/lesson-types";
import { NativeSelect } from "@/components/ui/Select";

type Option = { id: string; name: string };

/**
 * The weekly-schedule wizard: one slot at a time, built once, then only
 * deviations are edited (SPEC §3.3). Durations come from the barn config
 * rather than being hard-coded here.
 */
export function LessonTemplateForm({
  instructors,
  levels,
}: {
  instructors: Option[];
  levels: Option[];
}) {
  const [state, formAction, pending] = useActionState<TemplateState, FormData>(
    createLessonTemplate,
    { error: null, message: null },
  );
  const shape = useLessonShape();

  return (
    <form action={formAction} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="tpl-weekday" className="text-label font-medium text-ink">
          Day
        </label>
        <NativeSelect
          id="tpl-weekday"
          name="weekday"
          defaultValue="1"
          className="min-h-12 w-full rounded-control border border-line bg-surface px-3 text-body text-ink"
        >
          {WEEKDAY_NAMES.map((name, index) => (
            <option key={name} value={index + 1}>
              {name}
            </option>
          ))}
        </NativeSelect>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="tpl-start" className="text-label font-medium text-ink">
          Start time
        </label>
        <input
          id="tpl-start"
          name="start_time"
          type="time"
          required
          className="min-h-12 w-full rounded-control border border-line bg-surface px-3 text-body text-ink"
        />
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-label font-medium text-ink">Lesson type</legend>
        {LESSON_TYPE_DEFS.map(({ key: value, label, minutes, oneRider }) => (
          <label
            key={value}
            className="flex min-h-12 items-start gap-3 rounded-control border border-line bg-surface p-3"
          >
            <input
              type="radio"
              name="type"
              value={value}
              checked={shape.type === value}
              onChange={() => shape.pickType(value)}
              className="mt-0.5 size-5 accent-[var(--accent)]"
            />
            <span className="min-w-0">
              <span className="block text-body font-semibold text-ink">{label}</span>
              <span className="block text-caption text-muted">{oneRider ? `${minutes} minutes, one rider` : `${minutes} minutes`}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <LessonLengthField id="tpl-duration" shape={shape} />
      <LessonSeatsField id="tpl-max" shape={shape} />

      <div className="flex flex-col gap-1.5">
        <label htmlFor="tpl-instructor" className="text-label font-medium text-ink">
          Instructor
        </label>
        <NativeSelect
          id="tpl-instructor"
          name="instructor_id"
          className="min-h-12 w-full rounded-control border border-line bg-surface px-3 text-body text-ink"
        >
          <option value="">Unassigned</option>
          {instructors.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </NativeSelect>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="tpl-level" className="text-label font-medium text-ink">
          Level <span className="font-normal text-muted">(optional)</span>
        </label>
        <NativeSelect
          id="tpl-level"
          name="level_id"
          className="min-h-12 w-full rounded-control border border-line bg-surface px-3 text-body text-ink"
        >
          <option value="">Any level</option>
          {levels.map((level) => (
            <option key={level.id} value={level.id}>
              {level.name}
            </option>
          ))}
        </NativeSelect>
      </div>

      <FormFeedback error={state.error} message={state.message} />

      <Button type="submit" variant="primary" block disabled={pending}>
        {pending ? "Saving…" : "Add to the weekly schedule"}
      </Button>
    </form>
  );
}
