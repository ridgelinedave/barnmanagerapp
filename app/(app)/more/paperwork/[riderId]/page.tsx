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

  // Only the steps that were ISSUED are shown and counted. A student who
  // signed before the app may hold only the waiver; the other two are not
  // owed, so they are not listed as outstanding.
  const copy = isDone(packet.waiver) ? await signedCopyUrl(packet.waiver.submission?.document_path) : null;

  type Step = {
    step: PacketStep;
    title: string;
    pending: "needed" | "todo";
    doneLine: string;
    todoLine: string;
    action?: Omit<StepAction, "filled">;
    again?: { label: string; href: string; external?: boolean };
  };
  const all: Step[] = [
    {
      step: packet.waiver,
      title: packet.waiver.template?.name ?? barn.paperwork.waiver.label,
      pending: "needed",
      doneLine: `Signed on ${doneOn(packet.waiver)}.`,
      // The admin's waiver setting (the template's description); config is
      // only the first default, for a waiver created before it was ever saved.
      todoLine: packet.waiver.template?.description?.trim() || barn.paperwork.waiver.line,
      action: packet.waiver.template?.external_url
        ? { label: "Open and sign", href: packet.waiver.template.external_url, external: true }
        : undefined,
      again: copy ? { label: "Open the signed copy", href: copy, external: true } : undefined,
    },
    {
      step: packet.details,
      title: "Student details",
      pending: "todo",
      doneLine: `Sent on ${doneOn(packet.details)}.`,
      todoLine: "Contact details, two emergency contacts and photo permission. About 3 minutes.",
      action: { label: "Fill in", href: `/more/forms/${packet.details.submission?.id ?? ""}` },
    },
    {
      step: packet.handbook,
      title: "Barn handbook",
      pending: "todo",
      doneLine: `You agreed to the barn handbook on ${doneOn(packet.handbook)}.`,
      todoLine: "Read the handbook, then agree to it.",
      action: { label: "Read and agree", href: `/more/forms/${packet.handbook.submission?.id ?? ""}` },
      again: { label: "Read the handbook again", href: "/more/handbook" },
    },
  ];
  const steps = all.filter((s) => s.step.submission);
  const doneCount = steps.filter((s) => isDone(s.step)).length;
  const left = steps.length - doneCount;
  // Exactly one filled button: the first step still to do.
  const firstOpen = steps.findIndex((s) => !isDone(s.step));

  const note =
    left === 0
      ? "All done."
      : packet.firstLesson
        ? `${left} left before the first lesson on ${formatBarnDayLabel(packet.firstLesson)}.`
        : `${left} left.`;

  return (
    <>
      <PaperworkBand eyebrow={`For ${packet.rider.name}`} title="New student paperwork" back="/more/forms" layout="reading" />
      <PaperworkMain layout="reading">
        <ProgressPanel done={doneCount} total={steps.length} note={note} />
        {steps.map((s, index) => {
          const done = isDone(s.step);
          return (
            <StepPanel
              key={s.title}
              number={index + 1}
              title={s.title}
              status={done ? "done" : s.pending}
              line={done ? s.doneLine : s.todoLine}
              action={!done && s.action ? { ...s.action, filled: index === firstOpen } : undefined}
              again={done ? s.again : undefined}
            />
          );
        })}
      </PaperworkMain>
    </>
  );
}
