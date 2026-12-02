import { redirect } from "next/navigation";
import { TabPage } from "@/components/TabPage";
import { LessonsSegments } from "@/components/LessonsSegments";
import { LessonCard } from "@/components/LessonCard";
import { EmptyState } from "@/components/ui/primitives";
import { requireTab } from "@/lib/guard";
import { listInstancesForDate, listLessonRidersForInstances, listVisibleRiders } from "@/lib/lessons";
import { listAssignableProfiles, nameMap } from "@/lib/tasks";
import { ridersWithoutWaiver } from "@/lib/paperwork";
import { barnToday } from "@/lib/dates";
import { featureEnabled } from "@/config/barn";

export const metadata = { title: "Lessons" };

/**
 * Staff's Lessons tab: today's lessons, read-only (2026-12-02). Staff have no
 * Students view, and the tab used to open on Shows; what someone in the aisle
 * opens Lessons for is who is riding today. The same LessonCard as the
 * Schedule day view, without the admin's controls — Schedule keeps the day
 * stepper for any other day.
 */
export default async function TodaysLessonsPage() {
  const role = await requireTab("/lessons");
  if (role !== "staff" || !featureEnabled("lessons")) redirect("/lessons");

  const today = barnToday();
  const instances = await listInstancesForDate(today);
  const [bookings, riders, people, noWaiver] = await Promise.all([
    listLessonRidersForInstances(instances.map((i) => i.id)),
    listVisibleRiders(),
    listAssignableProfiles(),
    // Empty while `studentPaperwork` is off.
    ridersWithoutWaiver(),
  ]);
  const riderNames = new Map(riders.map((r) => [r.id, r.name]));
  const instructorNames = nameMap(people);

  return (
    <TabPage density="tight" title="Lessons" tabs={<LessonsSegments role={role} current="/lessons/today" />}>
      {instances.length === 0 ? (
        <EmptyState title="No lessons today" />
      ) : (
        instances.map((instance) => (
          <LessonCard
            key={instance.id}
            instance={instance}
            instructorName={instance.instructor_id ? instructorNames.get(instance.instructor_id) : undefined}
            riders={bookings.filter((b) => b.instance_id === instance.id)}
            riderNames={riderNames}
            noWaiver={noWaiver}
          />
        ))
      )}
    </TabPage>
  );
}
