"use client";

import type { MouseEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";

/**
 * A table row that opens `href` when clicked anywhere on it.
 *
 * WHY NOT A STRETCHED LINK. The old row was a `relative` table row with the
 * name link's `::after` set to `absolute inset-0`. WebKit (Safari, every iOS
 * browser) does not make a table row a containing block, so each row's
 * overlay covered the whole table and a click anywhere opened the LAST row.
 * Nothing here is positioned: the row listens for the click and follows the
 * row's own link.
 *
 * KEYBOARD AND SCREEN READERS are unchanged: the row's first cell still holds
 * the one real <a>, the only stop in the tab order and the only link a screen
 * reader lists. This handler is a mouse convenience on top of it.
 *
 * A click that lands on a control (a link, button, input, select, label, or
 * anything inside one) is that control's, not the row's. So is a click that
 * ends a text selection. Cmd/Ctrl/Shift-click and the middle button open the
 * row in a new tab, as they would on the link itself.
 */
const INTERACTIVE = "a, button, input, select, textarea, label, summary, [role=button], [role=link], [contenteditable=true]";

export function TableRowLink({
  href,
  className,
  children,
}: {
  href: string;
  className: string;
  children: ReactNode;
}) {
  const router = useRouter();

  const follow = (event: MouseEvent<HTMLTableRowElement>, newTab: boolean) => {
    const target = event.target as Element | null;
    if (target?.closest(INTERACTIVE)) return;
    if (window.getSelection()?.toString()) return;
    if (newTab) {
      window.open(href, "_blank", "noopener");
      return;
    }
    router.push(href);
  };

  return (
    <tr
      data-href={href}
      className={`cursor-pointer ${className}`}
      onClick={(event) => {
        if (event.button !== 0) return;
        follow(event, event.metaKey || event.ctrlKey || event.shiftKey);
      }}
      onAuxClick={(event) => {
        if (event.button === 1) follow(event, true);
      }}
    >
      {children}
    </tr>
  );
}
