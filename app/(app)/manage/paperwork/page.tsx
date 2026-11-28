import { notFound } from "next/navigation";
import { StatTiles } from "@/components/home/HomeView";
import { SubTabs } from "@/components/ui/SubTabs";
import {
  PaperworkBand,
  PaperworkMain,
  RiderPanel,
  RiderRow,
  type RiderTagState,
} from "@/components/paperwork/PaperworkView";
import {
  IntakeConflictRow,
  IssueToStudentForm,
  MarkSignedForm,
  RiderMenu,
  SendReminderButton,
  WaiverRequiredForm,
} from "@/components/PaperworkAdmin";
import { requireTab } from "@/lib/guard";
import { allRiderPackets, packetIssued, signedCopyUrl, waiverRequiredToBook, type PacketStep } from "@/lib/paperwork";
import { riderPhotoUrls } from "@/lib/media";
import { barnToday, formatBarnDayLabel } from "@/lib/dates";
import { featureEnabled } from "@/config/barn";

export const metadata = { title: "Paperwork" };

const done = (step: PacketStep) => step.submission?.status === "complete";

/**
 * Paperwork — the owner's view (flag `studentPaperwork`, migration 0033).
 *
 * One row per rider the packet has reached. A rider with NO signed waiver is
 * tinted, sorts to the top, and carries "Send reminder" and "Mark waiver
 * signed". The markup is components/paperwork/PaperworkView; this file only
 * loads the packets on the admin's session and decides the order.
 */
export default async function PaperworkPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  await requireTab("/manage/paperwork");
  if (!featureEnabled("studentPaperwork")) notFound();

  const { view } = await searchParams;
  const complete = view === "complete";
  const today = barnToday();

  const [packets, required] = await Promise.all([allRiderPackets(), waiverRequiredToBook()]);
  const issued = packets.filter(packetIssued);
  const notIssued = packets.filter((p) => !packetIssued(p));

  const allDone = issued.filter((p) => done(p.waiver) && done(p.details) && done(p.handbook));
  const owed = issued
    .filter((p) => !allDone.includes(p))
    // No waiver first; then by name.
    .sort((a, b) => Number(done(a.waiver)) - Number(done(b.waiver)) || a.rider.name.localeCompare(b.rider.name));
  const shown = complete ? allDone : owed;

  const photos = await riderPhotoUrls(shown.map((p) => p.rider));
  const copies = new Map<string, string>();
  for (const p of shown) {
    const url = done(p.waiver) ? await signedCopyUrl(p.waiver.submission?.document_path) : null;
    if (url) copies.set(p.rider.id, url);
  }

  const noWaiver = issued.filter((p) => !done(p.waiver)).length;
  const state = (step: PacketStep): RiderTagState => (done(step) ? "done" : "todo");

  return (
    <>
      <PaperworkBand title="Paperwork" back="/more" layout="wide" overlapped />
      <PaperworkMain layout="wide" overlapped>
        <StatTiles
          across={3}
          tiles={[
            {
              key: "waiver",
              href: "/manage/paperwork",
              label: "No waiver",
              value: noWaiver,
              context: noWaiver === 1 ? "Rider" : "Riders",
              tone: noWaiver > 0 ? "danger" : "default",
            },
            {
              key: "details",
              href: "/manage/paperwork",
              label: "Details to do",
              value: issued.filter((p) => !done(p.details)).length,
              context: "Student details",
            },
            { key: "done", href: "/manage/paperwork?view=complete", label: "All done", value: allDone.length, context: "All three signed" },
          ]}
        />

        <SubTabs
          label="Paperwork view"
          items={[
            { href: "/manage/paperwork", label: "Still owed", current: !complete },
            { href: "/manage/paperwork?view=complete", label: "Complete", current: complete },
          ]}
        />

        <RiderPanel empty={complete ? "Nobody has finished yet." : "Nothing owed."}>
          {shown.map((p) => {
            const missing = !done(p.waiver);
            const meta = [
              p.family ? p.family.name : null,
              p.firstLesson ? `first lesson ${formatBarnDayLabel(p.firstLesson)}` : "no lesson booked",
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <RiderRow
                key={p.rider.id}
                rider={{
                  id: p.rider.id,
                  name: p.rider.name,
                  photoUrl: photos.get(p.rider.id) ?? null,
                  meta,
                  waiver: missing ? "missing" : "done",
                  details: state(p.details),
                  handbook: state(p.handbook),
                }}
                menu={<RiderMenu riderName={p.rider.name} familyId={p.rider.family_id} copyUrl={copies.get(p.rider.id) ?? null} />}
                actions={
                  missing ? (
                    <>
                      <SendReminderButton riderId={p.rider.id} />
                      {p.waiver.submission && <MarkSignedForm submissionId={p.waiver.submission.id} today={today} />}
                    </>
                  ) : undefined
                }
                below={
                  p.conflicts.length > 0 && p.details.submission ? (
                    <div className="flex flex-col gap-3 rounded-control bg-sunk p-3">
                      {p.conflicts.map((conflict) => (
                        <IntakeConflictRow key={conflict.key} submissionId={p.details.submission!.id} conflict={conflict} />
                      ))}
                    </div>
                  ) : undefined
                }
              />
            );
          })}
        </RiderPanel>

        <IssueToStudentForm
          students={notIssued.map((p) => ({
            familyId: p.rider.family_id,
            label: p.family ? `${p.rider.name} · ${p.family.name}` : p.rider.name,
          }))}
        />

        <section className="flex flex-col gap-3 rounded-card border border-rule bg-surface p-4 lg:max-w-xl">
          <h2 className="font-display text-heading text-ink">Booking</h2>
          <WaiverRequiredForm required={required} />
        </section>
      </PaperworkMain>
    </>
  );
}
