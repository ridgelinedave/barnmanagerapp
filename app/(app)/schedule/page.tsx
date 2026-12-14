import Link from "next/link";
import { TabPage } from "@/components/TabPage";
import { StubScreen } from "@/components/StubScreen";
import { LessonCard } from "@/components/LessonCard";
import { Calendar, CalendarItemRow, type CalendarView } from "@/components/Calendar";
import { OccurrenceHorseForm } from "@/components/LessonSeriesForms";
import { listHorses } from "@/lib/horses";
import { ScheduleAdminMenu } from "@/components/ScheduleAdminMenu";
import { BookRiderForm, OneOffLessonForm } from "@/components/ScheduleAdmin";
import { FillSlotForm } from "@/components/FillSlotForm";
import { Chip, ChipRow, EmptyState } from "@/components/ui/primitives";
import { Button, buttonClass } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { SheetTrigger } from "@/components/ui/Sheet";
import { SubTabs } from "@/components/ui/SubTabs";
import { requireTab, currentRole } from "@/lib/guard";
import {
  listInstancesForDate,
  listLessonRidersForInstances,
  listVisibleRiders,
  listOffers,
  listEligibleRiders,
  listPickerRiders,
  listLevels,
} from "@/lib/lessons";
import { listAssignableProfiles, nameMap } from "@/lib/tasks";
import { calendarWindow, loadCalendar, loadCalendarExtrasForDay, loadCalendarForRange } from "@/lib/calendar";
import { WeekView, weekStart } from "@/components/WeekView";
import { headers } from "next/headers";
import { addBarnDays, barnToday, formatBarnDayLabel } from "@/lib/dates";
import { featureEnabled } from "@/config/barn";
import { riderPicker } from "@/lib/rider-picker";
import { ridersWithoutWaiver } from "@/lib/paperwork";
import type { Role } from "@/lib/types";
import { cancelInstance, restoreInstance } from "./actions";

export const metadata = { title: "Schedule" };

/**
 * THE ONE TIME SURFACE.
 *
 * Schedule and Calendar used to be two screens over the same hours: a day
 * column here and a month grid at /calendar, reachable from Manage and from
 * More. Two answers to "what is on" is one too many — whichever you opened,
 * you wondered whether the other one knew something. They are now three views
 * of this screen, and /calendar redirects here.
 *
 * DAY IS THE DEFAULT, because the commonest question at a barn is what is
 * happening now, not what the month looks like. Month and Agenda are a tap
 * away, and only the day view carries the lesson controls.
 *
 * The view lives in the URL rather than in client state: the day view is
 * server-rendered (it needs bookings, offers and eligibility), so a client
 * toggle would have to refetch anyway, and a link is shareable and survives a
 * back button.
 */
type View = "day" | "week" | CalendarView;

const VIEWS: readonly (readonly [View, string])[] = [
  ["day", "Day"],
  ["week", "Week"],
  ["month", "Month"],
  ["list", "Agenda"],
] as const;

function viewHref(view: View, date: string): string {
  // Day and Week keep whichever day you were on (Week shows the week holding
  // it). Month and Agenda span the window, so a date on them would be noise.
  if (view === "day") return `/schedule?view=day&date=${date}`;
  if (view === "week") return `/schedule?view=week&date=${date}`;
  return `/schedule?view=${view}`;
}

/**
 * The view when the URL names none: Week on a desk, Day on a phone. Read from
 * the browser's own "is this a phone" signals, because the server cannot see
 * the screen. Wrong only for a phone browser asking for the desktop site,
 * which gets Week — a tap away from Day.
 */
async function defaultView(): Promise<View> {
  const h = await headers();
  const mobileHint = h.get("sec-ch-ua-mobile");
  if (mobileHint === "?1") return "day";
  if (mobileHint === "?0") return "week";
  return /Mobi|Android|iPhone|iPod/i.test(h.get("user-agent") ?? "") ? "day" : "week";
}

/** The week holding `date`: arrows a week back and on, and the seven days. */
async function WeekBody({ date }: { date: string }) {
  const today = barnToday();
  const start = weekStart(date);
  const end = addBarnDays(start, 6);
  const items = await loadCalendarForRange(start, end);
  const fmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const label = `${fmt.format(new Date(`${start}T12:00:00Z`))} – ${fmt.format(new Date(`${end}T12:00:00Z`))}`;
  const thisWeek = weekStart(today) === start;
  // The day view's own arrow buttons, so the two views read as one control.
  const arrow =
    "flex min-h-12 w-12 shrink-0 items-center justify-center rounded-control border border-ink/50 bg-transparent text-ink lg:hover:bg-surface";
  return (
    <>
      <nav aria-label="Change week" className="flex items-center gap-2">
        <Link href={`/schedule?view=week&date=${addBarnDays(start, -7)}`} aria-label="Previous week" className={arrow}>
          <Icon name="chevron" className="size-5 rotate-180" strokeWidth={2} />
        </Link>
        <p className="min-w-0 flex-1 text-center font-display text-title text-ink">{label}</p>
        {!thisWeek && (
          <Link href={`/schedule?view=week&date=${today}`} className={buttonClass("ghost", "sm")}>
            This week
          </Link>
        )}
        <Link href={`/schedule?view=week&date=${addBarnDays(start, 7)}`} aria-label="Next week" className={arrow}>
          <Icon name="chevron" className="size-5" strokeWidth={2} />
        </Link>
      </nav>
      <WeekView start={start} items={items} today={today} />
    </>
  );
}

/**
 * Day / Month / Agenda. Links, not buttons — the server renders each view.
 * Handed to TabPage as `tabs`, so it sits in the page header on the desktop
 * shell and opens the body on a phone.
 */
function ViewSwitch({ view, date }: { view: View; date: string }) {
  return (
    <SubTabs
      label="Schedule view"
      items={VIEWS.map(([value, label]) => ({
        href: viewHref(value, date),
        label,
        current: view === value,
      }))}
    />
  );
}

/** The month grid and the agenda, over one window of items. */
async function CalendarBody({ view }: { view: CalendarView }) {
  const today = barnToday();
  const { from, through } = calendarWindow(today);
  const items = await loadCalendar(today);

  return (
    <Calendar
      items={items}
      today={today}
      view={view}
      windowFrom={from}
      windowThrough={through}
    />
  );
}

/** The day column. Admin can act on each lesson; staff and families read it. */
async function DayBody({ date, role }: { date: string; role: Role }) {
  const isAdmin = role === "admin";

  const instances = await listInstancesForDate(date);
  const bookings = await listLessonRidersForInstances(instances.map((i) => i.id));

  // Instructor names are worth a round trip for the barn's own people; a
  // family sees their rider's lesson and has no use for the staff directory.
  const people = role === "parent" ? [] : await listAssignableProfiles();
  const series = isAdmin && featureEnabled("lessonSeries");
  const [riders, levels, extras, horses] = await Promise.all([
    listVisibleRiders(),
    listLevels(),
    // Events and care due on this day, beside its lessons — the same items the
    // month and agenda views show for it.
    loadCalendarExtrasForDay(date),
    series ? listHorses() : Promise.resolve([]),
  ]);
  const horseOptions = horses
    .filter((h) => h.active)
    .map((h) => ({ id: h.id, name: h.barn_name || h.name }));

  const levelOptions = levels.map((l) => ({ id: l.id, name: l.name }));
  const instructorNames = nameMap(people);
  const riderNames = new Map(riders.map((r) => [r.id, r.name]));
  // Empty while `studentPaperwork` is off (and on any read error).
  const noWaiver = await ridersWithoutWaiver();
  const instructorOptions = people.map((p) => ({ id: p.id, name: p.full_name ?? "Unnamed" }));

  const bookingsByInstance = new Map<string, typeof bookings>();
  for (const booking of bookings) {
    const list = bookingsByInstance.get(booking.instance_id) ?? [];
    list.push(booking);
    bookingsByInstance.set(booking.instance_id, list);
  }

  // Offers and eligibility are admin-only surfaces, and eligibility costs one
  // round trip per lesson, so only fetch them for lessons that actually have a
  // free seat.
  const offers = isAdmin ? await listOffers({ instanceIds: instances.map((i) => i.id) }) : [];
  const offersByInstance = new Map<string, typeof offers>();
  for (const offer of offers) {
    const list = offersByInstance.get(offer.instance_id) ?? [];
    list.push(offer);
    offersByInstance.set(offer.instance_id, list);
  }

  const takenSeats = (instanceId: string) =>
    (bookingsByInstance.get(instanceId) ?? []).filter(
      (b) => b.status === "booked" || b.status === "backfilled",
    ).length;

  const fillable = isAdmin
    ? instances.filter((i) => i.status === "scheduled" && takenSeats(i.id) < i.max_riders)
    : [];

  const eligibleByInstance = new Map(
    await Promise.all(
      fillable.map(async (instance) => [instance.id, await listEligibleRiders(instance.id)] as const),
    ),
  );

  // The barn's rider picker (lib/rider-picker.ts): every rider with their
  // client's status, so a form can say WHY nobody fits, and offer other levels.
  const pickerRiders = isAdmin ? await listPickerRiders() : [];
  const levelNames = new Map(levels.map((l) => [l.id, l.name]));
  const pickerFor = (instance: { id: string; level_id: string | null }, counts: (status: string) => boolean) =>
    riderPicker({
      riders: pickerRiders,
      lessonLevelId: instance.level_id,
      levelNames,
      alreadyIn: new Set(
        (bookingsByInstance.get(instance.id) ?? []).filter((b) => counts(b.status)).map((b) => b.rider_id),
      ),
    });

  const isToday = date === barnToday();

  return (
    <>
      {/*
       * The day stepper. A whole-width bar rather than two small arrows: this is
       * the control that gets used most on this screen, often one-handed while
       * holding a lead rope, so both targets are 48px and the day itself is the
       * loudest thing on the row.
       */}
      <nav aria-label="Change day" className="flex items-stretch gap-2">
        <Link
          href={`/schedule?date=${addBarnDays(date, -1)}`}
          aria-label="Previous day"
          className="flex min-h-12 w-12 shrink-0 items-center justify-center rounded-control border border-ink/50 bg-transparent text-ink lg:hover:bg-surface"
        >
          <Icon name="chevron" className="size-5 rotate-180" strokeWidth={2} />
        </Link>

        <div className="flex min-w-0 flex-1 flex-col items-center justify-center rounded-control border border-line bg-surface px-2 py-1.5">
          <span className="truncate font-display text-heading leading-tight text-ink">
            {formatBarnDayLabel(date)}
          </span>
          {isToday ? (
            <span className="font-condensed text-micro uppercase text-muted">Today</span>
          ) : (
            <Link href="/schedule" className="text-caption text-ink underline underline-offset-2">
              Back to today
            </Link>
          )}
        </div>

        <Link
          href={`/schedule?date=${addBarnDays(date, 1)}`}
          aria-label="Next day"
          className="flex min-h-12 w-12 shrink-0 items-center justify-center rounded-control border border-ink/50 bg-transparent text-ink lg:hover:bg-surface"
        >
          <Icon name="chevron" className="size-5" strokeWidth={2} />
        </Link>
      </nav>

      <ChipRow>
        <Chip
          value={`${instances.length} ${instances.length === 1 ? "lesson" : "lessons"}`}
          icon="calendar"
          tone={instances.length === 0 ? "neutral" : "forest"}
        />
        {isAdmin && fillable.length > 0 && (
          <Chip value={`${fillable.length} with a free seat`} icon="alert" tone="gold" />
        )}
      </ChipRow>

      {extras.length > 0 && (
        <ul aria-label="Also on this day" className="flex flex-col">
          {extras.map((item) => (
            <CalendarItemRow key={item.id} item={item} />
          ))}
        </ul>
      )}

      {instances.length === 0 ? (
        <EmptyState title={isToday ? "No lessons today" : "No lessons this day"} />
      ) : (
        instances.map((instance) => (
          <LessonCard
            key={instance.id}
            instance={instance}
            instructorName={
              instance.instructor_id ? instructorNames.get(instance.instructor_id) : undefined
            }
            riders={bookingsByInstance.get(instance.id) ?? []}
            riderNames={riderNames}
            noWaiver={noWaiver}
          >
            {isAdmin && (
              <div className="flex flex-col gap-2">
                {series &&
                  (bookingsByInstance.get(instance.id) ?? [])
                    .filter((b) => b.status !== "cancelled")
                    .map((b) => (
                      <OccurrenceHorseForm
                        key={b.id}
                        bookingId={b.id}
                        riderName={riderNames.get(b.rider_id) ?? "Rider"}
                        horseId={b.horse_id ?? null}
                        horses={horseOptions}
                      />
                    ))}
                {eligibleByInstance.has(instance.id) && (
                  <FillSlotForm
                    instanceId={instance.id}
                    openSeats={instance.max_riders - takenSeats(instance.id)}
                    eligible={eligibleByInstance.get(instance.id) ?? []}
                    offers={offersByInstance.get(instance.id) ?? []}
                    riderNames={riderNames}
                    // As eligible_backfill_riders counts it: a cancelled rider may retake the seat.
                    picker={pickerFor(instance, (s) => s === "booked" || s === "backfilled")}
                  />
                )}
                {instance.status === "scheduled" && (
                  <BookRiderForm
                    instanceId={instance.id}
                    openSeats={instance.max_riders - takenSeats(instance.id)}
                    // As bookRider counts it: anyone not cancelled is already in.
                    picker={pickerFor(instance, (s) => s !== "cancelled")}
                  />
                )}
                <form action={instance.status === "cancelled" ? restoreInstance : cancelInstance}>
                  <input type="hidden" name="id" value={instance.id} />
                  {/* Cancelling is destructive and reads as such; restoring is
                      an ordinary action and should not. */}
                  <Button
                    type="submit"
                    block
                    variant={instance.status === "cancelled" ? "secondary" : "danger"}
                  >
                    {instance.status === "cancelled" ? "Restore this lesson" : "Cancel this lesson"}
                  </Button>
                </form>
              </div>
            )}
          </LessonCard>
        ))
      )}

      {/*
       * A one-off is an exception, not part of the day's rhythm — so it is a
       * sheet you pull up when you need it rather than a permanent form parked
       * at the bottom of every schedule screen. It stays on the page rather
       * than going into the overflow because its label already says plainly
       * what it does, which is the whole test.
       */}
      {isAdmin && (
        <SheetTrigger
          label={`Add a one-off on ${formatBarnDayLabel(date)}`}
          title={`One-off on ${formatBarnDayLabel(date)}`}
        >
          <OneOffLessonForm date={date} instructors={instructorOptions} levels={levelOptions} />
        </SheetTrigger>
      )}
    </>
  );
}

export default async function SchedulePage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string; view?: string }>;
}) {
  await requireTab("/schedule");
  const role = await currentRole();

  if (!featureEnabled("lessons")) {
    return (
      <TabPage title="Schedule">
        <StubScreen heading="Day view" phase="Phase 1" />
      </TabPage>
    );
  }

  const params = await searchParams;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(params.date ?? "") ? params.date! : barnToday();
  const view: View =
    params.view === "day" || params.view === "week" || params.view === "month" || params.view === "list"
      ? params.view
      : params.date
        ? "day"
        : await defaultView();

  return (
    <TabPage
      title="Schedule"
      action={
        role === "admin" ? (
          <ScheduleAdminMenu date={date} dayLabel={formatBarnDayLabel(date)} />
        ) : undefined
      }
      tabs={<ViewSwitch view={view} date={date} />}
      layout={view === "week" ? "wide" : undefined}
    >

      {/*
       * No Suspense boundary around the body. There used to be one on the old
       * /calendar screen, back when the segment's only loading state was the
       * black launch screen and a page-level fallback would have blacked the
       * app out. That fallback is skeletons now (app/(app)/loading.tsx), which
       * already keeps the masthead and the page's shape while a view loads — so
       * a second boundary here would only add a skeleton inside a skeleton for
       * the same wait.
       */}
      {view === "day" ? (
        <DayBody date={date} role={role} />
      ) : view === "week" ? (
        <WeekBody date={date} />
      ) : (
        <CalendarBody view={view} />
      )}
    </TabPage>
  );
}
