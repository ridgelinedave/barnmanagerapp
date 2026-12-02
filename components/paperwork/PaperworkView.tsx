import type { ReactNode } from "react";
import Link from "next/link";
import { BUCKET_FRAME, type LayoutBucket } from "@/components/layout-buckets";
import { Icon } from "@/components/ui/Icon";
import { Avatar } from "@/components/ui/ListRow";
import { buttonClass } from "@/components/ui/Button";

/**
 * NEW STUDENT PAPERWORK, AS DRAWN (David's approved design, 2026-11-28; flag
 * `studentPaperwork`). Presentational only: typed props in, markup out, so
 * both screens can be rendered with sample props where there is no database.
 *
 *   the client's screen   one per rider: a band, a progress panel, three
 *                         numbered steps, exactly one filled button
 *   the owner's screen    a band, three count tiles, one row per rider
 *
 * Status is never colour alone: every tag carries an icon and the word.
 * Pairings (config/barn.ts): white on deep 15.85:1, accent tint on deep
 * 13.27:1, accent text on accent tint 13.27:1, danger on its tint 6.31:1,
 * white on danger 7.57:1, muted on white 6.34:1 and on the danger tint 5.28:1.
 */

/* -------------------------------------------------------------------------- */
/* The band                                                                    */
/* -------------------------------------------------------------------------- */

export function PaperworkBand({
  eyebrow,
  title,
  back,
  layout,
  overlapped = false,
}: {
  /** Small caps over the title: "For Maya Hale". Omit on the owner's screen. */
  eyebrow?: string;
  title: string;
  back: string;
  layout: LayoutBucket;
  /** Count tiles follow and climb 40px into the band. */
  overlapped?: boolean;
}) {
  return (
    <header className="safe-top border-b-2 border-gold bg-deep">
      <div
        data-plane="deep"
        className={`mx-auto flex items-center gap-2 pt-3 lg:pt-6 ${BUCKET_FRAME[layout]} ${
          overlapped ? "pb-14 lg:pb-[4.25rem]" : "pb-4 lg:pb-6"
        }`}
      >
        <Link
          href={back}
          aria-label="Back"
          className="-ml-2 flex size-11 shrink-0 items-center justify-center rounded-control text-white lg:hover:bg-white/10"
        >
          <Icon name="back" className="size-5.5" strokeWidth={2} />
        </Link>
        <div className="min-w-0 flex-1">
          {eyebrow && <p className="font-condensed text-micro uppercase text-accent-tint">{eyebrow}</p>}
          <h1 className={`font-display text-[1.375rem] leading-tight text-white lg:text-[1.75rem] ${eyebrow ? "mt-1" : ""}`}>
            {title}
          </h1>
        </div>
      </div>
    </header>
  );
}

export function PaperworkMain({
  layout,
  overlapped = false,
  children,
}: {
  layout: LayoutBucket;
  overlapped?: boolean;
  children: ReactNode;
}) {
  return (
    <main
      id="main"
      className={`mx-auto flex w-full flex-1 flex-col gap-4 pb-24 lg:gap-6 lg:pb-12 ${BUCKET_FRAME[layout]} ${
        overlapped ? "" : "pt-4 lg:pt-6"
      }`}
    >
      {children}
    </main>
  );
}

const PANEL = "rounded-card border border-rule bg-surface";

/* -------------------------------------------------------------------------- */
/* The client's screen                                                         */
/* -------------------------------------------------------------------------- */

export function ProgressPanel({
  done,
  total,
  note,
}: {
  done: number;
  total: number;
  /** "2 left before the first lesson on Sat, Dec 5." */
  note: string;
}) {
  return (
    <section className={`${PANEL} flex flex-col gap-3 p-4`}>
      <p className="font-display text-heading text-ink">
        {done} of {total} done
      </p>
      {/* Decorative: the sentence above says the same thing. */}
      <div aria-hidden="true" className="flex gap-1.5">
        {Array.from({ length: total }, (_, i) => (
          <span key={i} className={`h-2 flex-1 rounded-full ${i < done ? "bg-accent" : "bg-rule"}`} />
        ))}
      </div>
      <p className="text-label text-muted">{note}</p>
    </section>
  );
}

const AGAIN = "flex min-h-11 items-center self-start text-caption font-medium text-ink underline underline-offset-4";

export type StepStatus = "needed" | "todo" | "done";

const STEP_TAG: Record<StepStatus, { label: string; className: string; icon: "alert" | "clock" | "check" }> = {
  needed: { label: "Needed", className: "bg-danger-soft text-danger", icon: "alert" },
  todo: { label: "To do", className: "border border-muted/60 text-muted", icon: "clock" },
  done: { label: "Done", className: "bg-accent-tint text-accent-text", icon: "check" },
};

export type StepAction = {
  label: string;
  href: string;
  /** Opens another site in a new tab, and says so with the icon. */
  external?: boolean;
  /** Only the FIRST outstanding step is filled. */
  filled: boolean;
};

/**
 * One step: a numbered circle (a filled check once done), the title, a status
 * tag, one line, and at most ONE action. A finished step has no button — only
 * the quiet `again` link.
 */
export function StepPanel({
  number,
  title,
  status,
  line,
  action,
  again,
}: {
  number: number;
  title: string;
  status: StepStatus;
  line: string;
  action?: StepAction;
  again?: { label: string; href: string; external?: boolean };
}) {
  const tag = STEP_TAG[status];
  return (
    <section className={`${PANEL} flex gap-3 p-4`}>
      {status === "done" ? (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-on">
          <Icon name="check" className="size-4.5" strokeWidth={2.5} />
          <span className="sr-only">Step {number}, done</span>
        </span>
      ) : (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full border border-ink/50 font-condensed text-label font-semibold text-ink">
          {number}
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h2 className="min-w-0 flex-1 font-display text-heading leading-snug text-ink">{title}</h2>
          <span className={`inline-flex shrink-0 items-center gap-1 rounded-chip px-1.5 py-0.5 font-condensed text-micro uppercase ${tag.className}`}>
            <Icon name={tag.icon} className="size-3 shrink-0" strokeWidth={2.5} />
            {tag.label}
          </span>
        </div>
        <p className="text-label text-muted">{line}</p>
        {action &&
          (action.external ? (
            <a
              href={action.href}
              target="_blank"
              rel="noopener noreferrer"
              className={`${buttonClass(action.filled ? "primary" : "secondary")} mt-1 self-start`}
            >
              {action.label}
              <Icon name="external" className="size-4 shrink-0" strokeWidth={2} />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          ) : (
            <Link href={action.href} className={`${buttonClass(action.filled ? "primary" : "secondary")} mt-1 self-start`}>
              {action.label}
            </Link>
          ))}
        {again &&
          (again.external ? (
            <a href={again.href} target="_blank" rel="noopener noreferrer" className={AGAIN}>
              {again.label}
            </a>
          ) : (
            <Link href={again.href} className={AGAIN}>
              {again.label}
            </Link>
          ))}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* The owner's screen                                                          */
/* -------------------------------------------------------------------------- */

export type RiderTagState = "done" | "todo" | "missing" | "none";

/**
 * done: oxblood tint. to do: outlined. missing: solid danger, and it reads
 * "No waiver" — the same words as the tile and the lesson-row flag.
 */
function StatusTag({ name, state }: { name: string; state: RiderTagState }) {
  const look = {
    done: { className: "bg-accent-tint text-accent-text", icon: "check" as const, word: "done" },
    todo: { className: "border border-muted/70 text-muted", icon: "clock" as const, word: "to do" },
    missing: { className: "bg-danger text-white", icon: "alert" as const, word: "missing" },
    // Never issued (a student from before the app): not owed, and says so.
    none: { className: "border border-dashed border-muted/70 text-muted", icon: null, word: "not issued" },
  }[state];
  return (
    <span className={`inline-flex items-center gap-1 rounded-chip px-1.5 py-0.5 font-condensed text-micro uppercase ${look.className}`}>
      {look.icon && <Icon name={look.icon} className="size-3 shrink-0" strokeWidth={2.5} />}
      {state === "missing" ? `No ${name.toLowerCase()}` : `${name} ${look.word}`}
    </span>
  );
}

export type PaperworkRider = {
  id: string;
  name: string;
  photoUrl: string | null;
  /** "Hale family · first lesson Sat, Dec 5" */
  meta: string;
  waiver: RiderTagState;
  details: RiderTagState;
  handbook: RiderTagState;
};

/** The white panel holding the rider rows, or its one quiet line. */
export function RiderPanel({ empty, children }: { empty: string; children: ReactNode[] }) {
  return (
    <section className={`${PANEL} overflow-hidden`}>
      {children.length === 0 ? <p className="px-4 py-3 text-label text-muted">{empty}</p> : <ul>{children}</ul>}
    </section>
  );
}

/**
 * One rider. With NO signed waiver the whole row is tinted danger and carries
 * its two outlined actions; the caller sorts those rows to the top.
 */
export function RiderRow({
  rider,
  menu,
  actions,
  below,
}: {
  rider: PaperworkRider;
  /** The ⋯ menu. */
  menu?: ReactNode;
  /** "Send reminder" and "Mark waiver signed", for a rider with no waiver. */
  actions?: ReactNode;
  /** Intake answers waiting for a decision. */
  below?: ReactNode;
}) {
  const missing = rider.waiver === "missing";
  return (
    <li className={`flex flex-col gap-3 border-b border-line px-4 py-3 last:border-b-0 ${missing ? "bg-danger-soft" : ""}`}>
      <div className="flex items-center gap-3">
        <Avatar name={rider.name} src={rider.photoUrl} size="row" />
        <div className="min-w-0 flex-1">
          <p className="font-display text-[1.0625rem] leading-snug text-ink">{rider.name}</p>
          <p className="mt-0.5 font-condensed text-label font-medium text-muted">{rider.meta}</p>
        </div>
        {menu}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusTag name="Waiver" state={rider.waiver} />
        <StatusTag name="Details" state={rider.details} />
        <StatusTag name="Handbook" state={rider.handbook} />
      </div>
      {actions && <div className="flex flex-wrap items-start gap-2">{actions}</div>}
      {below}
    </li>
  );
}
