import { notFound } from "next/navigation";
import {
  PaperworkBand,
  PaperworkMain,
  ProgressPanel,
  StepPanel,
  type StepAction,
} from "@/components/paperwork/PaperworkView";
import { currentRole } from "@/lib/guard";
import { packetIssued, riderPacket, signedCopyUrl, type PacketStep } from "@/lib/paperwork";
import { formatBarnDateFull, formatBarnDate, formatBarnDayLabel } from "@/lib/dates";
import { barn, featureEnabled } from "@/config/barn";

export const metadata = { title: "New student paperwork" };

const isDone = (step: PacketStep) => step.submission?.status === "complete";

/** The day a step was finished, on the barn's calendar. */
function doneOn(step: PacketStep): string {
  const s = step.submission;
  if (s?.signed_externally_on) return formatBarnDateFull(s.signed_externally_on);
  return s?.signed_at ? formatBarnDateFull(formatBarnDate(new Date(s.signed_at))) : "";
}

/**
 * New student paperwork — one screen per rider, for the client (flag
 * `studentPaperwork`, migration 0033).
 *
 * No ownership check here and none is needed: riderPacket() reads on the
 * client's own session, so another family's rider is a 404. Exactly ONE
 * button on the screen is filled — the first step still to do.
 */
export default async function RiderPaperworkPage({ params }: { params: Promise<{ riderId: string }> }) {
  const role = await currentRole();
  if (!featureEnabled("studentPaperwork") || role !== "parent") notFound();

  const { riderId } = await params;
  const packet = await riderPacket(riderId);
  if (!packet || !packetIssued(packet)) notFound();

  const steps = [packet.waiver, packet.details, packet.handbook];
  const doneCount = steps.filter(isDone).length;
  const left = steps.length - doneCount;
  // The first step that is issued and still to do gets the filled button.
  const firstOpen = steps.findIndex((s) => s.submission && !isDone(s));
  const filled = (index: number) => index === firstOpen;

  const note =
    left === 0
      ? "All done."
      : packet.firstLesson
        ? `${left} left before the first lesson on ${formatBarnDayLabel(packet.firstLesson)}.`
        : `${left} left.`;

  const notIssued = "Not issued yet. Ask the barn.";
  const copy = isDone(packet.waiver) ? await signedCopyUrl(packet.waiver.submission?.document_path) : null;

  const waiverAction: StepAction | undefined =
    packet.waiver.submission && !isDone(packet.waiver) && packet.waiver.template?.external_url
      ? { label: "Open and sign", href: packet.waiver.template.external_url, external: true, filled: filled(0) }
      : undefined;

  return (
    <>
      <PaperworkBand eyebrow={`For ${packet.rider.name}`} title="New student paperwork" back="/more/forms" layout="reading" />
      <PaperworkMain layout="reading">
        <ProgressPanel done={doneCount} total={steps.length} note={note} />

        <StepPanel
          number={1}
          title={packet.waiver.template?.name ?? barn.paperwork.waiver.label}
          status={isDone(packet.waiver) ? "done" : "needed"}
          line={
            isDone(packet.waiver)
              ? `Signed on ${doneOn(packet.waiver)}.`
              : packet.waiver.submission
                ? barn.paperwork.waiver.line
                : notIssued
          }
          action={waiverAction}
          again={copy ? { label: "Open the signed copy", href: copy, external: true } : undefined}
        />

        <StepPanel
          number={2}
          title="Student details"
          status={isDone(packet.details) ? "done" : "todo"}
          line={
            isDone(packet.details)
              ? `Sent on ${doneOn(packet.details)}.`
              : packet.details.submission
                ? "Contact details, two emergency contacts and photo permission. About 3 minutes."
                : notIssued
          }
          action={
            packet.details.submission && !isDone(packet.details)
              ? { label: "Fill in", href: `/more/forms/${packet.details.submission.id}`, filled: filled(1) }
              : undefined
          }
        />

        <StepPanel
          number={3}
          title="Barn handbook"
          status={isDone(packet.handbook) ? "done" : "todo"}
          line={
            isDone(packet.handbook)
              ? `You agreed to the barn handbook on ${doneOn(packet.handbook)}.`
              : packet.handbook.submission
                ? "Read the handbook, then agree to it."
                : notIssued
          }
          action={
            packet.handbook.submission && !isDone(packet.handbook)
              ? { label: "Read and agree", href: `/more/forms/${packet.handbook.submission.id}`, filled: filled(2) }
              : undefined
          }
          again={isDone(packet.handbook) ? { label: "Read the handbook again", href: "/more/handbook" } : undefined}
        />
      </PaperworkMain>
    </>
  );
}
