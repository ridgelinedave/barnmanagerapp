"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { Icon } from "@/components/ui/Icon";

/**
 * The page-level success message: "Saved.", said where it will be SEEN.
 *
 * A dialog used to stay open after a save with a small "Saved." line at the
 * foot of its scroll area — off-screen on a phone, so a save read as "nothing
 * happened" (reported by the barn, 2026-11-28). Now a successful save closes
 * the dialog and the confirmation appears here, at the top of the page, in
 * the same forest-on-forest-tint treatment FormFeedback uses for a success
 * (ink on forestSoft 15.4:1; the icon is forest, 9.77:1 on white).
 *
 * One at a time. It leaves after six seconds or on navigation, and it is a
 * live region, so a screen reader hears it without focus moving.
 */
type Listener = (message: string) => void;
const listeners = new Set<Listener>();

/** Show `message` at the top of the page. Safe to call from any client code. */
export function announce(message: string) {
  for (const listener of listeners) listener(message);
}

export function NoticeHost() {
  // The path is kept with the message: one about this screen is not shown on
  // the next (compared at render, so nothing has to be cleared on navigation).
  const [stored, setNotice] = useState<{ id: number; text: string; path: string } | null>(null);
  const pathname = usePathname();
  const notice = stored && stored.path === pathname ? stored : null;

  useEffect(() => {
    const listener: Listener = (text) => setNotice({ id: Date.now(), text, path: pathname });
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [pathname]);

  useEffect(() => {
    if (!stored) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [stored]);

  return (
    <div
      aria-live="polite"
      role="status"
      // Just under the header (56px on a phone, 72px on a desk), clear of the
      // notch. `top`, not padding: the .safe-top class is unlayered CSS and
      // would override a padding utility.
      className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top,0px)+4.25rem)] z-50 flex justify-center px-4 lg:top-[5.5rem] lg:pl-[calc(16rem+1rem)]"
    >
      {notice && (
        <p
          key={notice.id}
          className="pointer-events-auto flex w-full max-w-md items-center gap-2.5 rounded-control border border-forest/40 bg-forest-soft p-3 text-label font-medium text-ink"
        >
          <Icon name="check" className="size-4.5 shrink-0 text-forest" strokeWidth={2.5} />
          <span className="min-w-0 flex-1">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss"
            className="-my-2 -mr-2 flex size-11 shrink-0 items-center justify-center rounded-control text-muted"
          >
            <Icon name="plus" className="size-4.5 rotate-45" strokeWidth={2} />
          </button>
        </p>
      )}
    </div>
  );
}
