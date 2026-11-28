"use client";

import { useEffect, useRef, type SelectHTMLAttributes } from "react";

/**
 * A <select> whose "unsaved" default follows the record — the fix for edits
 * that appeared to undo themselves (found 2026-11-28, reported by the barn).
 *
 * THE BUG. React 19 resets a form after its action finishes, which puts every
 * uncontrolled field back to its DEFAULT. For an <input>, React keeps the
 * default in step with the `defaultValue` prop, so after a save the field
 * shows what was just saved. For a <select> it does not: the options keep the
 * `selected` marks they were first rendered with. So after a successful save
 * the dropdown snapped back to the value from BEFORE the edit, while the
 * database held the new one — and the next save of anything else on that form
 * silently wrote the old value back. Reproduced in a browser: set a horse's
 * owner, save, rename the horse, save — the owner was gone.
 *
 * THE FIX. Whenever the `defaultValue` prop changes (the page re-rendered
 * with the saved record), move the options' default marks to match. A reset
 * then lands on the saved value. It never overrides a choice the person has
 * made and not yet saved: the browser only follows a default mark on a select
 * nobody has touched since the last reset.
 *
 * Every dropdown in the app goes through this — `Select` (styled, from
 * ui/Field) or `NativeSelect` (unstyled, for a form that brings its own
 * classes). A raw <select defaultValue> in a form with an action has the bug.
 */
export function NativeSelect({ defaultValue, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  const ref = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    const select = ref.current;
    if (!select || defaultValue === undefined || Array.isArray(defaultValue)) return;
    const wanted = String(defaultValue);
    for (const option of select.options) option.defaultSelected = option.value === wanted;
  }, [defaultValue]);

  return (
    <select ref={ref} defaultValue={defaultValue} {...rest}>
      {children}
    </select>
  );
}
