"use client";

import { useContext, useEffect, useRef } from "react";
import { useFormStatus } from "react-dom";
import { SheetContext } from "@/components/ui/Sheet";
import { announce } from "@/components/ui/Notice";

/**
 * Feedback after a submit — and what happens to the DIALOG the form is in.
 *
 * ONE RULE FOR EVERY EDIT DIALOG, enforced here because every form in the app
 * already renders this component:
 *
 *   it worked    the dialog CLOSES, the page behind shows the saved values,
 *                and the message is shown at the top of the page (Notice).
 *   it failed    the dialog STAYS OPEN and the error is scrolled into view,
 *                so the person is looking at what to fix.
 *
 * It used to leave the dialog open on success with "Saved." at the bottom of
 * a scrolled sheet — off-screen on a phone, which read as "it won't save".
 *
 * How it knows a submit just finished: useFormStatus's `pending` going from
 * true to false. That fires once per submit, including a second save that
 * returns the very same message, which watching the message alone would miss.
 * It needs this component to be INSIDE the <form>; outside one (or outside a
 * dialog) nothing closes and the message is shown inline as before.
 *
 * `stay` keeps a dialog open after success, for the rare form whose result
 * must be read there (a new invite's link).
 */
export function FormFeedback({
  error,
  message,
  stay = false,
}: {
  error?: string | null;
  message?: string | null;
  stay?: boolean;
}) {
  const { pending } = useFormStatus();
  const sheet = useContext(SheetContext);
  const wasPending = useRef(false);
  const alert = useRef<HTMLParagraphElement>(null);
  const closes = Boolean(sheet) && !stay;

  useEffect(() => {
    const finished = wasPending.current && !pending;
    wasPending.current = pending;
    if (!finished) return;

    if (error) {
      alert.current?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    if (message && closes) {
      sheet?.close();
      announce(message);
    }
  }, [pending, error, message, closes, sheet]);

  if (error) {
    return (
      <p
        ref={alert}
        role="alert"
        className="scroll-mb-24 rounded-control border border-danger/30 bg-danger-soft p-3 text-caption text-ink"
      >
        {error}
      </p>
    );
  }
  // In a dialog that closes on success the message is announced on the page,
  // not left here to greet the next person who opens the dialog.
  if (message && !closes) {
    return (
      <p role="status" className="rounded-control border border-forest/25 bg-forest-soft p-3 text-caption text-ink">
        {message}
      </p>
    );
  }
  return null;
}
