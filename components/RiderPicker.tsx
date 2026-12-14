"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Field";
import { offLevelQuestion, type PickerOption, type RiderPicker } from "@/lib/rider-picker";

/**
 * The pieces of the barn's rider picker (lib/rider-picker.ts has the rules).
 * Admin screens only: Enroll a rider, Add a rider, Fill this slot.
 */

/** Why nobody at the lesson's level can be chosen. Renders nothing when someone can. */
export function PickerReason({ picker }: { picker: RiderPicker }) {
  if (!picker.reason) return null;
  return (
    <p className="text-caption text-muted">
      {picker.reason}
      {picker.noRiders && (
        <>
          {" "}
          Add one in{" "}
          <Link href="/manage/team" className="font-medium text-accent-text underline underline-offset-2">
            Team and access
          </Link>
          .
        </>
      )}
    </p>
  );
}

/** Anyone at all to put in the select? (A disabled row still shows, marked.) */
export function pickerHasRows(picker: RiderPicker): boolean {
  return picker.matching.length + picker.other.length > 0;
}

/**
 * The chosen rider, and whether choosing them needs the level confirmation.
 * `result` is the form's action state after a SUCCESS (null otherwise): a new
 * one clears the choice, so the rider just added is not left selected and the
 * confirmation does not linger.
 */
export function useRiderChoice(picker: RiderPicker, result?: unknown) {
  const [value, setValue] = useState("");
  const [seen, setSeen] = useState(result);
  if (result !== seen) {
    setSeen(result);
    setValue("");
  }
  const offLevel = picker.other.find((o) => o.id === value) ?? null;
  return { value, setValue, offLevel, reset: () => setValue("") };
}

function label(option: PickerOption, showLevel: boolean): string {
  return [option.name, showLevel ? option.levelLabel : null, option.note].filter(Boolean).join(" — ");
}

export function RiderSelect({
  id,
  picker,
  value,
  onChange,
  className,
}: {
  id: string;
  picker: RiderPicker;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <Select
      id={id}
      name="rider_id"
      required
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={className}
    >
      <option value="" disabled>
        Choose a rider
      </option>
      {picker.other.length === 0 ? (
        // A lesson with no level, or nobody elsewhere: one plain list.
        picker.matching.map((o) => (
          <option key={o.id} value={o.id} disabled={o.disabled}>
            {label(o, false)}
          </option>
        ))
      ) : (
        <>
          {picker.matching.length > 0 && (
            <optgroup label={picker.lessonLevel ?? "This level"}>
              {picker.matching.map((o) => (
                <option key={o.id} value={o.id} disabled={o.disabled}>
                  {label(o, false)}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="Other levels">
            {picker.other.map((o) => (
              <option key={o.id} value={o.id} disabled={o.disabled}>
                {label(o, true)}
              </option>
            ))}
          </optgroup>
        </>
      )}
    </Select>
  );
}

/**
 * The one confirmation for a rider from "Other levels". Choose another comes
 * first and takes focus, as Keep does in ConfirmDelete: a double tap must not
 * be the thing that adds them. The submit carries level_override=1, which is
 * what lets the server action accept the level mismatch.
 */
export function OffLevelConfirm({
  option,
  lessonLevel,
  submitLabel,
  pending,
  onChooseAnother,
}: {
  option: PickerOption;
  lessonLevel: string;
  submitLabel: string;
  pending: boolean;
  onChooseAnother: () => void;
}) {
  return (
    <div role="group" aria-label="Confirm a rider from another level" className="flex flex-col gap-2">
      <input type="hidden" name="level_override" value="1" />
      <p className="text-body text-ink">{offLevelQuestion(option, lessonLevel)}</p>
      <div className="flex flex-wrap gap-2">
        <Button autoFocus type="button" variant="secondary" arrow={false} onClick={onChooseAnother} disabled={pending}>
          Choose another
        </Button>
        <Button type="submit" variant="secondary" arrow={false} disabled={pending}>
          {pending ? "Adding" : submitLabel}
        </Button>
      </div>
    </div>
  );
}
