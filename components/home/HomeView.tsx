import type { ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { barn } from "@/config/barn";
import { BUCKET_FRAME } from "@/components/layout-buckets";
import { Icon } from "@/components/ui/Icon";
import { Avatar } from "@/components/ui/ListRow";
import { FaceImage } from "@/components/ui/FaceImage";
import { snippet, stamp } from "@/components/AnnouncementFeed";
import { CalendarItemRow } from "@/components/Calendar";
import type { CalendarItem } from "@/lib/calendar";
import type { Announcement } from "@/lib/types";

/**
 * HOME, AS DRAWN (2026-11-28, David's approved Home mockup).
 *
 * Everything here is PRESENTATIONAL: typed props in, markup out, no data
 * access. app/(app)/home/page.tsx loads the day on the viewer's own session
 * (lib/home.ts) and hands it over, which is also what lets the look be
 * rendered and screenshotted with sample props where there is no database.
 *
 * WHERE HOME DELIBERATELY DIFFERS FROM THE REST OF THE APP, each one a
 * decision in that mockup rather than drift:
 *   - an oxblood band on BOTH shells (elsewhere the desktop header is white);
 *   - sections are white PANELS on the tint, not editorial rows on the ground;
 *   - status is a full-width row tint plus words — never a coloured left edge;
 *   - the count and "Overdue" are true pills, and "Overdue" is filled.
 * The ground rules still hold: no shadow, 6px corners on every panel, 44px
 * targets, status never by colour alone, gold never as text.
 */

/* -------------------------------------------------------------------------- */
/* The band                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The oxblood band over a gold rule. White on the field is 15.85:1 and the
 * date line (the accent tint) 13.27:1. `data-plane="deep"` sits on the inner
 * row, not the <header>, so the focus ring stays gold at every width — the
 * stylesheet's desktop reset is for the white AppHeader only.
 */
export function HomeBand({
  dateLine,
  greeting,
  bell,
  overlapped,
}: {
  /** "Saturday · November 28" — set in small caps by CSS. */
  dateLine: string;
  /** "Good morning, Belle". The screen's h1. */
  greeting: string;
  bell: ReactNode;
  /** Stat tiles follow and climb 40px into the band, so it leaves them room. */
  overlapped: boolean;
}) {
  return (
    <header className="safe-top border-b-2 border-gold bg-deep">
      <div
        data-plane="deep"
        className={`mx-auto flex items-center gap-3 pt-4 lg:pt-7 ${BUCKET_FRAME.wide} ${
          overlapped ? "pb-14 lg:pb-[4.25rem]" : "pb-4 lg:pb-7"
        }`}
      >
        {/* The crest, on a phone only: the desktop sidebar already carries it. */}
        <span className="flex size-11 shrink-0 items-center justify-center rounded-card bg-white lg:hidden">
          <Image src={barn.brand.logoSrc} alt="" width={32} height={32} priority className="size-8" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-condensed text-micro uppercase text-accent-tint">{dateLine}</p>
          <h1 className="mt-1 font-display text-[1.5rem] leading-tight text-white lg:text-[2rem]">{greeting}</h1>
        </div>
        {bell}
      </div>
    </header>
  );
}

/** The page body under the band, on the wide bucket's frame. */
export function HomeMain({ overlapped, children }: { overlapped: boolean; children: ReactNode }) {
  return (
    <main
      id="main"
      className={`mx-auto flex w-full flex-1 flex-col gap-4 pb-24 lg:gap-6 lg:pb-12 ${BUCKET_FRAME.wide} ${
        overlapped ? "" : "pt-4 lg:pt-6"
      }`}
    >
      {children}
    </main>
  );
}

/* -------------------------------------------------------------------------- */
/* Stat tiles                                                                  */
/* -------------------------------------------------------------------------- */

export type HomeTile = {
  key: string;
  href: string;
  label: string;
  /** null: the read FAILED. Drawn as a dash, never as 0, never tinted. */
  value: number | null;
  /** One line. */
  context: string;
  /** Amber context ("2 urgent"). The words carry it; the colour only helps. */
  contextTone?: "muted" | "warn";
  /** Danger: tint ground, danger border, danger label and number. */
  tone?: "default" | "danger";
};

/**
 * Up to four tiles, climbing 40px into the band. Two across on a phone (an
 * odd last tile takes the full row, so there is never a hole), four across
 * from `lg`. Each is one link, the whole tile.
 *
 * Danger pairings: danger on its tint 6.31:1 (label, number), muted context
 * on the tint 5.28:1. Amber context on white 7.48:1.
 */
export function StatTiles({ tiles, across = 4 }: { tiles: HomeTile[]; across?: 3 | 4 }) {
  if (tiles.length === 0) return null;
  return (
    <div className={`-mt-10 grid grid-cols-2 gap-3 lg:gap-4 ${across === 3 ? "lg:grid-cols-3" : "lg:grid-cols-4"}`}>
      {tiles.map((tile) => {
        const failed = tile.value === null;
        const danger = !failed && tile.tone === "danger";
        return (
          <Link
            key={tile.key}
            href={tile.href}
            className={`flex min-h-[6.75rem] flex-col gap-1.5 rounded-card border px-3.5 py-3 transition-colors duration-150 last:odd:col-span-2 lg:min-h-32 lg:px-5 lg:py-4 lg:last:odd:col-span-1 ${
              danger
                ? "border-danger/50 bg-danger-soft"
                : "border-rule bg-surface active:bg-sunk lg:hover:bg-sunk"
            }`}
          >
            <span className={`font-condensed text-micro uppercase ${danger ? "text-danger" : "text-muted"}`}>
              {tile.label}
            </span>
            <span
              className={`font-display text-[2.125rem] leading-none tabular-nums lg:text-[2.5rem] ${
                danger ? "text-danger" : "text-ink"
              }`}
            >
              {failed ? <span aria-hidden="true">–</span> : tile.value}
            </span>
            <span
              className={`mt-auto text-caption leading-snug ${
                !failed && tile.contextTone === "warn" ? "font-semibold text-warn" : "text-muted"
              }`}
            >
              {failed ? COULD_NOT_LOAD_TILE : tile.context}
            </span>
          </Link>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Columns                                                                     */
/* -------------------------------------------------------------------------- */

export type HomeColumn = {
  key: string;
  /** Where the column falls when everything stacks on a phone (1 = first). */
  phoneOrder: 1 | 2 | 3;
  /** The panels in this column, top to bottom. `false`/`null` is skipped. */
  panels: (ReactNode | false | null)[];
};

const PHONE_ORDER = { 1: "order-1", 2: "order-2", 3: "order-3" } as const;

/**
 * The panel grid. A column with no panel is DROPPED and the rest reflow, so a
 * role that lacks a section never gets a blank column:
 *   3 columns  three across from `xl`; between `lg` and `xl` (where three
 *              would be ~220px each beside the sidebar) two across with the
 *              last column full width beneath
 *   2 columns  two across from `lg`
 *   1 column   a reading-width column
 * Below `lg` everything stacks in `phoneOrder`. The DOM keeps the DESKTOP
 * order, so a keyboard walks the columns left to right.
 */
export function HomeColumns({ columns }: { columns: HomeColumn[] }) {
  const live = columns
    .map((c) => ({ ...c, panels: c.panels.filter(Boolean) }))
    .filter((c) => c.panels.length > 0);
  if (live.length === 0) return null;

  const grid =
    live.length >= 3
      ? "lg:grid lg:grid-cols-2 xl:grid-cols-3"
      : live.length === 2
        ? "lg:grid lg:grid-cols-2"
        : "lg:max-w-2xl";

  return (
    <div className={`flex flex-col gap-4 lg:items-start lg:gap-6 ${grid}`}>
      {live.map((column, index) => (
        <div
          key={column.key}
          className={`flex min-w-0 flex-col gap-4 lg:order-none lg:gap-6 ${PHONE_ORDER[column.phoneOrder]} ${
            live.length >= 3 && index === 2 ? "lg:col-span-2 xl:col-span-1" : ""
          }`}
        >
          {column.panels}
        </div>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Panel                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * A white panel on the page tint: 1px edge, 6px corners, no shadow. The edge
 * is `rule`, not `line` — white on the blush is 1.15:1, so the edge is what
 * makes the panel an object (see Card in ui/primitives); `line` divides the
 * header from the body and the rows from each other, inside the white.
 */
export function Panel({
  title,
  count,
  action,
  goldEdge = false,
  children,
}: {
  title: string;
  /** The count pill. Omitted when there is nothing to count. */
  count?: number;
  action?: { href: string; label: string };
  /** Barn news: a 3px gold top edge. Decoration, which is all gold may be. */
  goldEdge?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className={`overflow-hidden rounded-card border border-rule bg-surface ${
        goldEdge ? "border-t-[3px] border-t-gold" : ""
      }`}
    >
      <div className="flex min-h-12 items-center gap-2.5 border-b border-line px-4">
        <h2 className="min-w-0 truncate font-display text-heading text-ink">{title}</h2>
        {count !== undefined && count > 0 && (
          /* Ink on the page tint, 15.13:1. */
          <span className="min-w-6 shrink-0 rounded-full bg-ground px-2 py-0.5 text-center font-condensed text-micro text-ink tabular-nums">
            {count}
          </span>
        )}
        {action && (
          <Link
            href={action.href}
            className="-mr-2 ml-auto flex min-h-11 shrink-0 items-center px-2 text-caption font-medium text-ink underline underline-offset-4"
          >
            {action.label}
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

/** A failed read, in a tile and in a panel. Never the empty line, never a zero. */
const COULD_NOT_LOAD_TILE = "Couldn't load";
export function PanelFailed() {
  return (
    <p role="status" className="flex items-center gap-2 px-4 py-3 text-label text-ink">
      <Icon name="alert" className="size-4 shrink-0 text-muted" strokeWidth={2} />
      Couldn&apos;t load this. Pull down to refresh.
    </p>
  );
}

/** The empty state: one quiet line, and the panel shrinks to it. */
export function PanelEmpty({ children }: { children: string }) {
  return <p className="px-4 py-3 text-label text-muted">{children}</p>;
}

const ROW = "flex min-h-14 w-full items-center gap-3 border-b border-line px-4 py-2.5 text-left last:border-b-0";
const ROW_PLAIN = "transition-colors duration-150 active:bg-sunk lg:hover:bg-sunk";
const ROW_NAME = "block font-display text-[1.0625rem] leading-snug text-ink";
const ROW_DETAIL = "mt-0.5 block font-condensed text-label font-medium text-muted";
const CHEVRON = <Icon name="chevron" className="size-4 shrink-0 text-muted" />;

/* -------------------------------------------------------------------------- */
/* Today                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Today: the day's lessons, events and care due — the same items, in the same
 * rows, as Schedule (CalendarItemRow), so the two cannot describe a day
 * differently.
 */
export function TodayPanel({
  items,
  scheduleHref,
  failed = false,
}: {
  items: CalendarItem[];
  scheduleHref?: string;
  /** The read failed: say so instead of the empty line. */
  failed?: boolean;
}) {
  return (
    <Panel
      title="Today"
      count={failed ? undefined : items.length}
      action={scheduleHref ? { href: scheduleHref, label: "Schedule" } : undefined}
    >
      {failed ? (
        <PanelFailed />
      ) : items.length === 0 ? (
        <PanelEmpty>Nothing on today.</PanelEmpty>
      ) : (
        <ul className="px-4">
          {items.map((item) => (
            <CalendarItemRow key={item.id} item={item} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* Feed board                                                                  */
/* -------------------------------------------------------------------------- */

export type FeedHorse = { id: string; href: string; name: string; detail: string; photoUrl: string | null };

export function FeedPanel({
  mealLabel,
  horses,
  more,
  href,
  failed = false,
}: {
  /** "Midday" */
  mealLabel: string;
  /** The horses fed this meal, capped by the caller. */
  horses: FeedHorse[];
  /** How many more are on the board beyond `horses`. */
  more: number;
  href: string;
  /** The read failed: say so instead of the empty line. */
  failed?: boolean;
}) {
  return (
    <Panel title="Feed board" count={failed ? undefined : horses.length + more} action={{ href, label: "Open" }}>
      {/* The slim strip naming the meal. White on the deep field, 15.85:1. */}
      <p className="bg-deep px-4 py-1.5 font-condensed text-micro uppercase text-white">{mealLabel} · now</p>
      {failed ? (
        <PanelFailed />
      ) : horses.length === 0 ? (
        <PanelEmpty>No horses to feed this meal.</PanelEmpty>
      ) : (
        <ul>
          {horses.map((horse) => (
            <li key={horse.id} className="border-b border-line last:border-b-0">
              <Link href={horse.href} className={`${ROW} border-b-0 ${ROW_PLAIN}`}>
                <Avatar name={horse.name} src={horse.photoUrl} size="row" />
                <span className="min-w-0 flex-1">
                  <span className={ROW_NAME}>{horse.name}</span>
                  <span className={`${ROW_DETAIL} line-clamp-2`}>{horse.detail}</span>
                </span>
                {CHEVRON}
              </Link>
            </li>
          ))}
          {more > 0 && (
            <li>
              <Link href={href} className={`${ROW} ${ROW_PLAIN} font-condensed text-label font-medium text-ink`}>
                <span className="flex-1">{more} more on the board</span>
                {CHEVRON}
              </Link>
            </li>
          )}
        </ul>
      )}
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* Due this week                                                               */
/* -------------------------------------------------------------------------- */

export type DueRow = {
  id: string;
  href: string;
  name: string;
  photoUrl: string | null;
  /** "Farrier · overdue since Tue, Nov 24" */
  detail: string;
  overdue: boolean;
};

export function DuePanel({
  rows,
  total,
  allHref,
  failed = false,
}: {
  rows: DueRow[];
  /** Everything due this week, which may be more than the rows shown. */
  total: number;
  allHref?: string;
  /** The read failed: say so instead of the empty line. */
  failed?: boolean;
}) {
  return (
    <Panel title="Due this week" count={failed ? undefined : total} action={allHref ? { href: allHref, label: "All" } : undefined}>
      {failed ? (
        <PanelFailed />
      ) : rows.length === 0 ? (
        <PanelEmpty>Nothing due this week.</PanelEmpty>
      ) : (
        <ul>
          {rows.map((row) => (
            <li key={row.id} className="border-b border-line last:border-b-0">
              {/* Overdue: the whole row is tinted, and it says so in a filled
                  pill (white on danger, 7.57:1). Ink on the tint 14.49:1,
                  the muted detail 5.28:1. */}
              <Link
                href={row.href}
                className={`${ROW} border-b-0 ${row.overdue ? "bg-danger-soft" : ROW_PLAIN}`}
              >
                <Avatar name={row.name} src={row.photoUrl} size="row" />
                <span className="min-w-0 flex-1">
                  <span className={ROW_NAME}>{row.name}</span>
                  <span className={ROW_DETAIL}>{row.detail}</span>
                </span>
                {row.overdue && (
                  <span className="shrink-0 rounded-full bg-danger px-2.5 py-0.5 font-condensed text-micro uppercase text-white">
                    Overdue
                  </span>
                )}
                {CHEVRON}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* A client's own horses                                                       */
/* -------------------------------------------------------------------------- */

export type YourHorse = {
  id: string;
  href: string;
  name: string;
  photoUrl: string | null;
  /** "AM: 2 qt grain · PM: hay" */
  feed: string;
  /** "Farrier · due Sat, Dec 5", or nothing due this week. */
  care: string | null;
  overdue: boolean;
};

/**
 * The family's horses, first on a boarder's Home: a photo circle, the name,
 * today's feed and the next care due. Overdue care tints the row and says so,
 * exactly as Due this week does for the barn.
 */
export function HorsesPanel({
  horses,
  allHref,
  failed = false,
}: {
  horses: YourHorse[];
  allHref: string;
  /** The read failed: say so instead of the empty line. */
  failed?: boolean;
}) {
  return (
    <Panel title="Your horses" count={failed ? undefined : horses.length} action={{ href: allHref, label: "All" }}>
      {failed ? (
        <PanelFailed />
      ) : horses.length === 0 ? (
        <PanelEmpty>No horses yet.</PanelEmpty>
      ) : (
        <ul>
          {horses.map((horse) => (
            <li key={horse.id} className="border-b border-line last:border-b-0">
              <Link
                href={horse.href}
                className={`${ROW} border-b-0 ${horse.overdue ? "bg-danger-soft" : ROW_PLAIN}`}
              >
                <Avatar name={horse.name} src={horse.photoUrl} size="row" />
                <span className="min-w-0 flex-1">
                  <span className={ROW_NAME}>{horse.name}</span>
                  <span className={`${ROW_DETAIL} line-clamp-2`}>{horse.feed}</span>
                  {horse.care && <span className={ROW_DETAIL}>{horse.care}</span>}
                </span>
                {horse.overdue && (
                  <span className="shrink-0 rounded-full bg-danger px-2.5 py-0.5 font-condensed text-micro uppercase text-white">
                    Overdue
                  </span>
                )}
                {CHEVRON}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* Maintenance                                                                 */
/* -------------------------------------------------------------------------- */

export type MaintenanceItem = {
  id: string;
  title: string;
  status: "open" | "in_progress";
  assignee: string | null;
  urgent: boolean;
};

export function MaintenancePanel({
  rows,
  total,
  href,
  failed = false,
}: {
  rows: MaintenanceItem[];
  total: number;
  href: string;
  /** The read failed: say so instead of the empty line. */
  failed?: boolean;
}) {
  return (
    <Panel title="Maintenance" count={failed ? undefined : total} action={{ href, label: "All" }}>
      {failed ? (
        <PanelFailed />
      ) : rows.length === 0 ? (
        <PanelEmpty>Nothing open.</PanelEmpty>
      ) : (
        <ul>
          {rows.map((row) => (
            <li key={row.id} className="border-b border-line last:border-b-0">
              {/* Urgent: an amber row, the warning icon and the word. Amber
                  text on the amber tint 6.61:1, ink 15.37:1, muted 5.60:1. */}
              <Link href={href} className={`${ROW} border-b-0 ${row.urgent ? "bg-warn-soft" : ROW_PLAIN}`}>
                <span className="min-w-0 flex-1">
                  <span className={ROW_NAME}>{row.title}</span>
                  <span className={`${ROW_DETAIL} flex items-center gap-1.5`}>
                    {/* Filled dot: in progress. Hollow dot: open. The words
                        say it; the dot only makes a column scannable. */}
                    <span
                      aria-hidden="true"
                      className={`size-2 shrink-0 rounded-full ${
                        row.status === "in_progress" ? "bg-accent" : "border-[1.5px] border-muted"
                      }`}
                    />
                    <span className="min-w-0 truncate">
                      {[row.status === "in_progress" ? "In progress" : "Open", row.assignee].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                </span>
                {row.urgent && (
                  <span className="flex shrink-0 items-center gap-1 font-condensed text-micro uppercase text-warn">
                    <Icon name="alert" className="size-4" strokeWidth={2} />
                    Urgent
                  </span>
                )}
                {CHEVRON}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* Barn news                                                                   */
/* -------------------------------------------------------------------------- */

const TAG = "inline-flex items-center gap-1 rounded-chip px-1.5 py-0.5 font-condensed text-micro uppercase";

/** Gold tint carrying deep gold, 5.45:1. */
function PinnedTag() {
  return (
    <span className={`${TAG} bg-gold-tint text-gold-deep`}>
      <Icon name="pin" className="size-3 shrink-0" strokeWidth={2.5} />
      Pinned
    </span>
  );
}

/** Outlined. Deep gold on white, 6.67:1. */
function StaffTag() {
  return <span className={`${TAG} border border-gold-deep/70 text-gold-deep`}>Staff only</span>;
}

const STAMP = "font-condensed text-micro uppercase text-muted";
const MORE_LINK = "min-h-11 items-center text-caption font-medium text-ink underline underline-offset-4";

/**
 * A notice is "long" when its first lines do not hold all of it. There is no
 * detail screen for a notice, so a long one opens in place (<details>): no
 * route, no client JavaScript, keyboard and screen-reader behaviour for free.
 */
function isLong(body: string): boolean {
  return body.length > 180 || body.split(/\n+/).length > 3;
}

function LeadNotice({
  announcement,
  showAudience,
  image,
  now,
}: {
  announcement: Announcement;
  showAudience: boolean;
  image?: string;
  now: Date;
}) {
  const body = announcement.body_md.trim();
  const staffOnly = showAudience && announcement.audience === "staff";

  return (
    <article className="border-b border-line px-4 py-4 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        {announcement.pinned && <PinnedTag />}
        {staffOnly && <StaffTag />}
        <time dateTime={announcement.posted_at} className={STAMP}>
          {stamp(announcement.posted_at, now, true)}
        </time>
      </div>
      {image && (
        <FaceImage src={image} className="mt-3 aspect-[16/9] w-full rounded-control object-cover" fallback={null} />
      )}
      <h3 className="mt-3 font-display text-title leading-tight text-ink">{announcement.title}</h3>
      {body &&
        (isLong(body) ? (
          <details className="group mt-1.5">
            <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
              <span className="line-clamp-3 whitespace-pre-line text-body text-ink group-open:hidden">{body}</span>
              <span className={`inline-flex group-open:hidden ${MORE_LINK}`}>Read more</span>
              <span className={`hidden group-open:inline-flex ${MORE_LINK}`}>Show less</span>
            </summary>
            <p className="whitespace-pre-line text-body text-ink">{body}</p>
          </details>
        ) : (
          <p className="mt-1.5 whitespace-pre-line text-body text-ink">{body}</p>
        ))}
    </article>
  );
}

function NoticeRow({
  announcement,
  showAudience,
  image,
  now,
}: {
  announcement: Announcement;
  showAudience: boolean;
  image?: string;
  now: Date;
}) {
  const body = announcement.body_md.trim();
  const first = snippet(body);
  const staffOnly = showAudience && announcement.audience === "staff";
  // More than the one line a closed row shows (~56 characters at 390px).
  const hasMore = body !== first || first.length > 56;

  const inner = (
    <>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <time dateTime={announcement.posted_at} className={STAMP}>
            {stamp(announcement.posted_at, now, false)}
          </time>
          {announcement.pinned && <PinnedTag />}
          {staffOnly && <StaffTag />}
        </span>
        <span className={`mt-1 ${ROW_NAME}`}>{announcement.title}</span>
        {first && <span className="mt-0.5 block truncate text-caption text-muted">{first}</span>}
      </span>
      {image && <FaceImage src={image} className="size-12 shrink-0 rounded-control object-cover" fallback={null} />}
    </>
  );

  if (!hasMore) return <li className={`${ROW} items-start py-3`}>{inner}</li>;

  return (
    <li className="border-b border-line last:border-b-0">
      <details className="group">
        <summary
          className={`${ROW} cursor-pointer list-none items-start border-b-0 py-3 [&::-webkit-details-marker]:hidden ${ROW_PLAIN}`}
        >
          {inner}
          <Icon
            name="chevron"
            className="mt-1 size-4 shrink-0 rotate-90 text-muted transition-transform duration-150 group-open:-rotate-90"
            strokeWidth={2}
          />
        </summary>
        <p className="whitespace-pre-line px-4 pb-3.5 text-caption leading-relaxed text-ink">{body}</p>
      </details>
    </li>
  );
}

/**
 * Barn news. The list arrives pinned-first then newest-first
 * (lib/announcements), so the lead notice is the top pinned one where there
 * is one; the rest are compact rows.
 */
export function NewsPanel({
  announcements,
  images,
  showAudience,
  allHref,
  now,
  failed = false,
}: {
  announcements: Announcement[];
  /** Signed image URLs by announcement id. */
  images?: Map<string, string>;
  /** Barn-side roles see both audiences, so "Staff only" is marked. */
  showAudience: boolean;
  allHref?: string;
  now: Date;
  /** The read failed: say so instead of the empty line. */
  failed?: boolean;
}) {
  const [lead, ...rest] = announcements;
  return (
    <Panel
      title="Barn news"
      count={failed ? undefined : announcements.length}
      action={allHref ? { href: allHref, label: "All" } : undefined}
      goldEdge
    >
      {failed ? (
        <PanelFailed />
      ) : !lead ? (
        <PanelEmpty>No barn news.</PanelEmpty>
      ) : (
        <>
          <LeadNotice announcement={lead} showAudience={showAudience} image={images?.get(lead.id)} now={now} />
          {rest.length > 0 && (
            <ul>
              {rest.map((a) => (
                <NoticeRow key={a.id} announcement={a} showAudience={showAudience} image={images?.get(a.id)} now={now} />
              ))}
            </ul>
          )}
        </>
      )}
    </Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* A client's next lesson                                                      */
/* -------------------------------------------------------------------------- */

export type NextLesson = {
  /** "Sat" */
  weekday: string;
  /** "28" */
  day: string;
  /** "3:30 PM" */
  time: string;
  /** "Sat, Nov 28 · Group · 60 min" */
  detail: string;
};

export function NextLessonPanel({
  lesson,
  href,
  failed = false,
}: {
  lesson: NextLesson | null;
  href: string;
  /** The read failed: say so instead of the empty line. */
  failed?: boolean;
}) {
  return (
    <Panel title="Next lesson" action={{ href, label: "All" }}>
      {failed ? (
        <PanelFailed />
      ) : !lesson ? (
        <PanelEmpty>No lessons booked. The barn schedules lessons.</PanelEmpty>
      ) : (
        <Link href={href} className={`${ROW} ${ROW_PLAIN}`}>
          <span
            aria-hidden="true"
            className="flex size-12 shrink-0 flex-col items-center justify-center gap-0.5 rounded-control border border-line bg-sunk leading-none"
          >
            <span className="font-condensed text-micro uppercase text-muted">{lesson.weekday}</span>
            <span className="font-condensed text-heading font-bold text-ink">{lesson.day}</span>
          </span>
          <span className="min-w-0 flex-1">
            <span className={ROW_NAME}>{lesson.time}</span>
            <span className={ROW_DETAIL}>{lesson.detail}</span>
          </span>
          {CHEVRON}
        </Link>
      )}
    </Panel>
  );
}
