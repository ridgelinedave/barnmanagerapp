"use client";

import { useState } from "react";
import { Field, Input, Select } from "@/components/ui/Field";
import { LESSON_LENGTHS, LESSON_TYPE_DEFS, lessonTypeDef, type LessonType } from "@/lib/lesson-types";

/**
 * Type, length and seats for a new lesson, shared by the weekly slot and the
 * one-off. Picking a type fills in its length and seats from config/barn.ts;
 * both can then be changed.
 */
export function useLessonShape() {
  const [first] = LESSON_TYPE_DEFS;
  const [shape, setShape] = useState({
    type: first.key,
    minutes: String(first.minutes),
    maxRiders: String(first.maxRiders),
  });
  return {
    ...shape,
    oneRider: lessonTypeDef(shape.type)?.oneRider ?? false,
    pickType: (type: LessonType) => {
      const def = lessonTypeDef(type);
      if (def) setShape({ type, minutes: String(def.minutes), maxRiders: String(def.maxRiders) });
    },
    setMinutes: (minutes: string) => setShape((now) => ({ ...now, minutes })),
    setMaxRiders: (maxRiders: string) => setShape((now) => ({ ...now, maxRiders })),
  };
}

type Shape = ReturnType<typeof useLessonShape>;

export function LessonLengthField({ id, shape }: { id: string; shape: Shape }) {
  return (
    <Field label="Length" htmlFor={id}>
      <Select id={id} name="duration_min" value={shape.minutes} onChange={(e) => shape.setMinutes(e.target.value)}>
        {LESSON_LENGTHS.map((minutes) => (
          <option key={minutes} value={minutes}>
            {minutes} minutes
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** Nothing for a type that is always one rider. */
export function LessonSeatsField({ id, shape }: { id: string; shape: Shape }) {
  if (shape.oneRider) return null;
  return (
    <Field label="Maximum riders" htmlFor={id}>
      <Input
        id={id}
        name="max_riders"
        type="number"
        inputMode="numeric"
        min={1}
        required
        value={shape.maxRiders}
        onChange={(e) => shape.setMaxRiders(e.target.value)}
      />
    </Field>
  );
}
