"use client";

import { useEffect, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { createClient } from "@/lib/supabase/client";
import { supabaseConfigured } from "@/lib/env";

/**
 * Bell icon with an unread badge, backed by the `notifications` table.
 *
 * Phase 0 ships the surface only — the feed is expected to be empty. RLS limits
 * the query to the caller's own notifications, so no filtering is done here.
 */

/**
 * The bell as it sits in HOME'S OXBLOOD BAND (2026-11-28, David's approved
 * Home mockup): an outlined 44px button, white on the deep field (15.85:1),
 * with a gold count badge carrying ink (7.92:1). Gold is decorative
 * everywhere else; here it carries dark text, the one thing it can legibly
 * do, and the count is also in the accessible name. Presentational, so the
 * band can be rendered with a known count.
 */
export function BandBell({ unread }: { unread: number }) {
  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";
  return (
    <a
      href="/notifications"
      aria-label={label}
      className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-control border border-white/45 text-white transition-colors duration-150 lg:hover:bg-white/10"
    >
      <Icon name="bell" className="size-5.5" />
      {unread > 0 && (
        <span className="absolute -right-1.5 -top-1.5 min-w-5 rounded-chip bg-gold px-1 text-center font-condensed text-micro leading-5 text-ink tabular-nums">
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </a>
  );
}
export function NotificationBell({ variant = "header" }: { variant?: "header" | "board" | "band" } = {}) {
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    if (!supabaseConfigured()) return;

    let cancelled = false;
    const supabase = createClient();

    const load = async () => {
      const { count, error } = await supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .is("read_at", null);
      if (!cancelled && !error) setUnread(count ?? 0);
    };

    void load();

    // Realtime badge. Silently inert until the table exists.
    const channel = supabase
      .channel("notifications-badge")
      .on("postgres_changes", { event: "*", schema: "public", table: "notifications" }, () => {
        void load();
      })
      .subscribe();

    return () => {
      cancelled = true;
      void supabase.removeChannel(channel);
    };
  }, []);

  if (variant === "band") return <BandBell unread={unread} />;

  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";

  /*
   * The bell sits in the oxblood header, so it is white-on-deep (15.85:1); the
   * badge is gold carrying ink (7.92:1) rather than a red dot, because unread
   * mail is not an error — red in this system means something is wrong.
   *
   * Both were broken while the header was white: the icon kept `text-white/85`
   * from the charcoal era and disappeared into the bar, and the badge was
   * `bg-accent` under `text-ink` — dark on dark. Fixed with the header, not
   * around it.
   *
   * From `lg` the page header is white, so the bell turns to ink, except on
   * the feed board (`board`), whose header stays oxblood at every width: there
   * the bell and its badge keep the phone's colours. Ink on that oxblood is
   * about 1.1:1.
   */
  const board = variant === "board";
  return (
    <a
      href="/notifications"
      aria-label={label}
      className={`relative -mr-1.5 inline-flex size-11 shrink-0 items-center justify-center rounded-control text-white lg:size-9 ${board ? "lg:hover:bg-white/10" : "lg:text-ink"}`}
    >
      <Icon name="bell" className="size-6 lg:size-5" />
      {unread > 0 && (
        /* White carrying ink on the oxblood header (17:1), ink carrying white
           on the desktop's light page header. It was gold — gold is decorative
           only in this system, and a count is information. */
        <span className={`absolute right-0.5 top-1 min-w-5 rounded-chip bg-white px-1 text-center font-condensed text-micro leading-5 text-ink tabular-nums lg:-right-1 lg:top-0 ${board ? "" : "lg:bg-ink lg:text-white"}`}>
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </a>
  );
}
