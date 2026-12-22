import { InstallPrompt } from "@/components/InstallPrompt";
import { BackfillOfferCard } from "@/components/BackfillOfferCard";
import { TimeClock } from "@/components/TimeClock";
import { NotificationBell } from "@/components/NotificationBell";
import {
  DuePanel,
  FeedPanel,
  HomeBand,
  HomeColumns,
  HomeMain,
  HorsesPanel,
  MaintenancePanel,
  NewsPanel,
  NextLessonPanel,
  StatTiles,
  TodayPanel,
  type HomeTile,
  type NextLesson,
} from "@/components/home/HomeView";
import { roleCanAccess } from "@/lib/nav";
import { currentRole } from "@/lib/guard";
import { getViewer } from "@/lib/session";
import { listAnnouncements } from "@/lib/announcements";
import { announcementImageUrls, horsePhotoUrls } from "@/lib/media";
import { listOffers, listUpcomingInstances, listVisibleRiders } from "@/lib/lessons";
import { viewerOwnsHorse } from "@/lib/horses";
import {
  homeDateLine,
  homeGreeting,
  loadDueThisWeek,
  loadFeedNow,
  loadOpenMaintenance,
  settle,
  type FeedNowData,
} from "@/lib/home";
import { loadCalendarForRange } from "@/lib/calendar";
import { addBarnDays, barnToday, formatBarnDayLabel, formatTime } from "@/lib/dates";
import { BOARD_MEAL_LABELS, barnClockHHMM, currentMeal, type BoardRow } from "@/lib/feed-board";
import type { Meal } from "@/lib/types";
import { barn, featureEnabled } from "@/config/barn";
import { CARE_TYPE_LABELS, type LessonInstance } from "@/lib/types";
import { lessonSummary } from "@/lib/lesson-types";

export const metadata = { title: "Home" };

/** What the feed board falls back to when its read fails: an empty board, still naming the right meal. */
function emptyFeed(now: Date): FeedNowData {
  const meal = currentMeal(barnClockHHMM(now, barn.timezone), barn.feedMealCutoffs);
  return { meal, rows: [], toFeed: [], horses: [] };
}

/** "AM: 2 qt grain · PM: hay": every meal with something in it, in order. */
const MEALS: Meal[] = ["am", "lunch", "pm"];
function feedToday(row: BoardRow): string {
  const meals = MEALS.filter((m) => row.meals[m].length > 0).map(
    (m) => `${BOARD_MEAL_LABELS[m]}: ${row.meals[m].join(", ")}`,
  );
  return meals.length ? meals.join(" · ") : "No feed plan";
}

/** Rows a Home panel shows before it hands over to the full screen. */
const FEED_ROWS = 6;
const DUE_ROWS = 6;
const MAINTENANCE_ROWS = 5;

/**
 * Home.
 *
 * The look is components/home/HomeView (David's approved mockup, 2026-11-28):
 * an oxblood band with the date and a greeting, stat tiles climbing into it,
 * then white panels. This file only decides WHAT each role is shown and loads
 * it on the viewer's own session; it holds no markup of its own beyond the
 * order of things.
 *
 * ADMIN AND STAFF: the day — tiles for the feed board, care, maintenance and
 * today's lessons; panels for the feed board now, care due this week, open
 * maintenance and barn news. Three columns on a desk, stacked on a phone
 * (tiles, Due this week, Feed board, Maintenance, Barn news). Staff's time
 * clock sits directly under the tiles — the same TimeClock as My timesheet
 * and /clock.
 *
 * CLIENTS: an offered seat first (time-sensitive), then their horses when the
 * family owns any (photo, today's feed, care due), their next lesson, then
 * barn news. A client with no riders (a boarder) sees no lesson tile and no
 * lesson panel at all: "No lessons booked" is not news to someone who never
 * books one.
 *
 * A tile or a panel shows only for a role whose gate admits the screen it
 * summarises, and only while that feature's flag is on. The facts come from
 * lib/home.ts, the same loaders the Barn landing reads.
 */
function lessonsTile(instances: LessonInstance[], today: string, failed: boolean): HomeTile {
  const scheduled = instances.filter((i) => i.date === today && i.status === "scheduled");
  const nowHHMM = barnClockHHMM(new Date(), barn.timezone);
  const next = scheduled.find((i) => i.start_time.slice(0, 5) > nowHHMM);
  return {
    key: "lessons",
    href: "/schedule",
    label: "Lessons today",
    value: failed ? null : scheduled.length,
    context: scheduled.length === 0 ? "None today" : next ? `Next at ${formatTime(next.start_time)}` : "No more today",
  };
}

export default async function HomePage() {
  const role = await currentRole();
  // Which reads failed, by name. Filled by read() below.
  const failed = new Set<string>();
  const read = <T,>(what: string, load: () => Promise<T>, fallback: T) =>
    settle(what, load, fallback, (name) => failed.add(name));
  // For reads whose failure only costs a nicety (a photo, the name in the
  // greeting): logged, never drawn as an error.
  const quiet = async <T,>(what: string, load: Promise<T>, fallback: T): Promise<T> => {
    try {
      return await load;
    } catch (error) {
      console.error(`[home] ${what} failed to load.`, error);
      return fallback;
    }
  };
  const state = await quiet("viewer", getViewer(), null);
  const fullName = state?.status === "viewer" ? state.viewer.profile?.full_name : null;
  const now = new Date();
  const today = barnToday();

  const news = featureEnabled("announcements");
  const lessonsOn = featureEnabled("lessons");
  const band = (overlapped: boolean) => (
    <HomeBand
      dateLine={homeDateLine(now)}
      greeting={homeGreeting(now, fullName)}
      bell={<NotificationBell variant="band" />}
      overlapped={overlapped}
    />
  );

  if (role !== "parent") {
    const showFeed = featureEnabled("tasks") && featureEnabled("horses") && roleCanAccess(role, "/tasks/feed");
    const showCare = featureEnabled("care");
    const showMaintenance = roleCanAccess(role, "/barn/maintenance");
    const showLessons = lessonsOn && roleCanAccess(role, "/schedule");

    // Every read goes through settle() (lib/home.ts). One that fails — by
    // throwing, or by any of its queries failing — is logged, lands in
    // `failed`, and is drawn as "Couldn't load": a dash on its tile, a line
    // in its panel. Never a zero, never the danger tint, and the rest of Home
    // still renders.
    const [feed, due, maintenance, instances, todayItems, announcements] = await Promise.all([
      showFeed ? read("feed", () => loadFeedNow(), emptyFeed(now)) : null,
      showCare ? read("care", () => loadDueThisWeek(), { today, items: [], overdue: 0 }) : null,
      showMaintenance ? read("maintenance", () => loadOpenMaintenance(), []) : null,
      showLessons ? read("lessons", () => listUpcomingInstances(today, today), []) : null,
      showLessons ? read("today", () => loadCalendarForRange(today, today), []) : null,
      news ? read("news", () => listAnnouncements(10), []) : null,
    ]);

    // Faces: only for the rows actually drawn.
    const feedShown = feed?.toFeed.slice(0, FEED_ROWS) ?? [];
    const dueShown = due?.items.slice(0, DUE_ROWS) ?? [];
    const feedHorseIds = new Set(feedShown.map((r) => r.horseId));
    // A failed photo read costs the photos (initials show), nothing else.
    const [photos, images] = await Promise.all([
      quiet(
        "horse photos",
        horsePhotoUrls([
          ...(feed?.horses.filter((h) => feedHorseIds.has(h.id)) ?? []),
          ...dueShown.map(({ horse }) => horse),
        ]),
        new Map<string, string>(),
      ),
      announcements ? quiet("news images", announcementImageUrls(announcements), new Map<string, string>()) : undefined,
    ]);

    const careHref = roleCanAccess(role, "/manage/care") ? "/manage/care" : "/more/horses";
    const tiles: HomeTile[] = [];
    if (feed) {
      tiles.push({
        key: "feed",
        href: "/tasks/feed",
        label: `To feed · ${BOARD_MEAL_LABELS[feed.meal]}`,
        value: failed.has("feed") ? null : feed.toFeed.length,
        context: feed.rows.length === 0 ? "No horses on the board" : `Of ${feed.rows.length} on the board`,
      });
    }
    if (due) {
      const rest = due.items.length - due.overdue;
      tiles.push({
        key: "care",
        href: careHref,
        label: "Care overdue",
        value: failed.has("care") ? null : due.overdue,
        context: rest === 0 ? "Nothing else this week" : `${rest} more due this week`,
        tone: due.overdue > 0 ? "danger" : "default",
      });
    }
    if (maintenance) {
      const urgent = maintenance.filter((r) => r.priority === "high").length;
      tiles.push({
        key: "maintenance",
        href: "/barn/maintenance",
        label: "Maintenance open",
        value: failed.has("maintenance") ? null : maintenance.length,
        context: urgent > 0 ? `${urgent} urgent` : "None urgent",
        contextTone: urgent > 0 ? "warn" : "muted",
      });
    }
    if (instances) tiles.push(lessonsTile(instances, today, failed.has("lessons")));

    return (
      <>
        {band(tiles.length > 0)}
        <HomeMain overlapped={tiles.length > 0}>
          <StatTiles tiles={tiles} />

          {/* Staff: the time clock, one tap from launch. */}
          {featureEnabled("clockIn") && roleCanAccess(role, "/clock") && (
            <div className="lg:max-w-xl">
              <TimeClock />
            </div>
          )}

          <HomeColumns
            columns={[
              {
                key: "barn",
                phoneOrder: 2,
                panels: [
                  feed && (
                    <FeedPanel
                      key="feed"
                      failed={failed.has("feed")}
                      mealLabel={BOARD_MEAL_LABELS[feed.meal]}
                      href="/tasks/feed"
                      more={feed.toFeed.length - feedShown.length}
                      horses={feedShown.map((r) => ({
                        id: r.horseId,
                        href: `/tasks/feed/${r.horseId}`,
                        name: r.barnName ?? r.name,
                        detail: r.meals[feed.meal].join(" · "),
                        photoUrl: photos.get(r.horseId) ?? null,
                      }))}
                    />
                  ),
                  maintenance && (
                    <MaintenancePanel
                      key="maintenance"
                      failed={failed.has("maintenance")}
                      href="/barn/maintenance"
                      total={maintenance.length}
                      rows={maintenance.slice(0, MAINTENANCE_ROWS).map((r) => ({
                        id: r.id,
                        title: r.title,
                        status: r.status === "in_progress" ? "in_progress" : "open",
                        assignee: r.assigneeName,
                        urgent: r.priority === "high",
                      }))}
                    />
                  ),
                ],
              },
              {
                // Today leads: first in the middle column on a desk, directly
                // under the tiles on a phone, then Due this week.
                key: "due",
                phoneOrder: 1,
                panels: [
                  todayItems && (
                    <TodayPanel
                      key="today"
                      failed={failed.has("today")}
                      items={todayItems.filter((i) => i.date === today)}
                      scheduleHref={roleCanAccess(role, "/schedule") ? "/schedule" : undefined}
                    />
                  ),
                  due && (
                    <DuePanel
                      key="due"
                      failed={failed.has("care")}
                      total={due.items.length}
                      allHref={roleCanAccess(role, "/manage/care") ? "/manage/care" : undefined}
                      rows={dueShown.map(({ event, horse }) => {
                        const overdue = (event.due_next ?? "") < due.today;
                        return {
                          id: event.id,
                          href: role === "admin" ? `/manage/horses/${horse.id}` : `/more/horses/${horse.id}`,
                          name: horse.barn_name || horse.name,
                          photoUrl: photos.get(horse.id) ?? null,
                          detail: `${CARE_TYPE_LABELS[event.type]} · ${overdue ? "overdue since" : "due"} ${formatBarnDayLabel(event.due_next!)}`,
                          overdue,
                        };
                      })}
                    />
                  ),
                ],
              },
              {
                key: "news",
                phoneOrder: 3,
                panels: [
                  announcements && (
                    <NewsPanel
                      key="news"
                      failed={failed.has("news")}
                      announcements={announcements}
                      images={images}
                      showAudience
                      allHref={role === "admin" ? "/manage/announcements" : undefined}
                      now={now}
                    />
                  ),
                ],
              },
            ]}
          />

          <InstallPrompt />
        </HomeMain>
      </>
    );
  }

  // --- a client -----------------------------------------------------------------
  // An offered seat is time-sensitive and someone else may be about to take it,
  // so it sits above everything else. RLS scopes offers to this family's riders.
  const ownsHorse = featureEnabled("horses") && (await quiet("owns horse", viewerOwnsHorse(role), true));
  const [offers, instances, riders, announcements, feed, due] = await Promise.all([
    lessonsOn ? read("offers", () => listOffers({ outstandingOnly: true, recentlyAnsweredMinutes: 10 }), []) : [],
    lessonsOn ? read("lessons", () => listUpcomingInstances(today, addBarnDays(today, 28)), []) : [],
    lessonsOn ? read("riders", () => listVisibleRiders(), []) : [],
    news ? read("news", () => listAnnouncements(10), []) : null,
    // RLS returns a client only their own family's horses, feed and care.
    ownsHorse ? read("horses", () => loadFeedNow(), emptyFeed(now)) : null,
    ownsHorse && featureEnabled("care") ? read("care", () => loadDueThisWeek(), { today, items: [], overdue: 0 }) : null,
  ]);
  const [images, horsePhotos] = await Promise.all([
    announcements ? quiet("news images", announcementImageUrls(announcements), new Map<string, string>()) : undefined,
    feed ? quiet("horse photos", horsePhotoUrls(feed.horses), new Map<string, string>()) : new Map<string, string>(),
  ]);
  // A family with no riders books no lessons: no tile, no lesson panel. A
  // failed riders read keeps them, so the panel can say it could not load.
  const hasRiders = lessonsOn && (riders.length > 0 || failed.has("riders"));
  const riderNames = new Map(riders.map((r) => [r.id, r.name]));
  const instanceById = new Map(instances.map((i) => [i.id, i]));
  const offerCards = offers.map((offer) => {
    const instance = instanceById.get(offer.instance_id) ?? null;
    return { offer, instance: instance && instance.status === "scheduled" ? instance : null };
  });
  // The soonest scheduled lesson. RLS already limits these to this family's.
  const next = instances.filter((i) => i.status === "scheduled")[0] ?? null;
  const nextLesson: NextLesson | null = next && {
    weekday: formatBarnDayLabel(next.date).split(",")[0],
    day: String(Number(next.date.slice(-2))),
    time: formatTime(next.start_time),
    detail: `${formatBarnDayLabel(next.date)} · ${lessonSummary(next)}`,
  };
  const tiles: HomeTile[] =
    hasRiders && roleCanAccess(role, "/schedule") ? [lessonsTile(instances, today, failed.has("lessons"))] : [];

  // One row per horse the family owns: today's feed, then the next care due.
  const yourHorses =
    feed &&
    feed.rows.map((row) => {
      const care = (due?.items ?? []).find(({ horse }) => horse.id === row.horseId);
      const overdue = Boolean(care && (care.event.due_next ?? "") < today);
      return {
        id: row.horseId,
        href: `/more/horses/${row.horseId}`,
        name: row.barnName ?? row.name,
        photoUrl: horsePhotos.get(row.horseId) ?? null,
        feed: feedToday(row),
        care: care
          ? `${CARE_TYPE_LABELS[care.event.type]} · ${overdue ? "overdue since" : "due"} ${formatBarnDayLabel(care.event.due_next!)}`
          : null,
        overdue,
      };
    });

  return (
    <>
      {band(tiles.length > 0)}
      <HomeMain overlapped={tiles.length > 0}>
        <StatTiles tiles={tiles} />

        <HomeColumns
          columns={[
            {
              key: "lessons",
              phoneOrder: 1,
              panels: [
                ...offerCards.map(({ offer, instance }) => (
                  <BackfillOfferCard
                    key={offer.id}
                    offerId={offer.id}
                    status={offer.status}
                    instance={instance}
                    riderName={riderNames.get(offer.rider_id) ?? "Your rider"}
                  />
                )),
                yourHorses && (
                  <HorsesPanel
                    key="horses"
                    failed={failed.has("horses")}
                    horses={yourHorses}
                    allHref="/more/horses"
                  />
                ),
                // An offered seat is time-sensitive: if that read failed, say so
                // here rather than show a Home with no offer on it.
                hasRiders && (
                  <NextLessonPanel
                    key="next"
                    failed={failed.has("lessons") || failed.has("offers")}
                    lesson={nextLesson}
                    href="/lessons"
                  />
                ),
              ],
            },
            {
              key: "news",
              phoneOrder: 2,
              panels: [
                announcements && (
                  <NewsPanel
                    key="news"
                    failed={failed.has("news")}
                    announcements={announcements}
                    images={images}
                    showAudience={false}
                    now={now}
                  />
                ),
              ],
            },
          ]}
        />

        <InstallPrompt />
      </HomeMain>
    </>
  );
}
