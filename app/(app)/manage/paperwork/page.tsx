import { notFound } from "next/navigation";
import { TabPage } from "@/components/TabPage";
import { Card, Chip, ChipRow, EmptyState, SectionHeader } from "@/components/ui/primitives";
import { IntakeConflictRow, IssuePaperworkButton, MarkSignedForm, WaiverRequiredForm } from "@/components/PaperworkAdmin";
import { requireTab } from "@/lib/guard";
import { paperworkOwed, signedCopyUrl, waiverRequiredToBook, type OwedItem } from "@/lib/paperwork";
import { mediaReleaseOf } from "@/lib/paperwork-defs";
import { listClients } from "@/lib/clients";
import { barnToday, formatBarnDateFull } from "@/lib/dates";
import { featureEnabled } from "@/config/barn";

export const metadata = { title: "Student paperwork" };

/**
 * Student paperwork — who owes what (flag `studentPaperwork`, migration 0033).
 *
 * One card per client the packet has reached: each rider's waiver and intake,
 * the client's handbook agreement, and any signed intake whose answers differ
 * from the record, for the admin to take or keep. Clients owing something
 * lead. A client with nothing issued yet appears under "Not issued".
 */
async function Item({ item, today }: { item: OwedItem; today: string }) {
  const { submission } = item;
  const signed = submission.status === "complete";
  const external = item.kind === "external_signature";
  const copy = external && signed ? await signedCopyUrl(submission.document_path) : null;

  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="min-w-0 flex-1 text-label font-medium text-ink">{item.name}</span>
        {signed ? (
          <Chip
            value={
              submission.signed_externally_on
                ? `Signed ${formatBarnDateFull(submission.signed_externally_on)}`
                : "Signed"
            }
            icon="check"
            tone="forest"
          />
        ) : (
          <Chip value="Awaiting" icon="clock" tone="gold" />
        )}
      </div>
      {copy && (
        <a href={copy} target="_blank" rel="noreferrer" className="self-start text-caption font-medium text-ink underline underline-offset-4">
          Signed copy
        </a>
      )}
      {external && !signed && <MarkSignedForm submissionId={submission.id} today={today} />}
      {item.conflicts.length > 0 && (
        <div className="flex flex-col gap-3 rounded-control bg-sunk p-3">
          {item.conflicts.map((conflict) => (
            <IntakeConflictRow key={conflict.key} submissionId={submission.id} conflict={conflict} />
          ))}
        </div>
      )}
    </div>
  );
}

export default async function PaperworkPage() {
  await requireTab("/manage/paperwork");
  if (!featureEnabled("studentPaperwork")) notFound();

  const today = barnToday();
  const [owed, clients, required] = await Promise.all([paperworkOwed(), listClients(today), waiverRequiredToBook()]);
  const reached = new Set(owed.map((c) => c.family.id));
  const notIssued = clients.filter((c) => !reached.has(c.id));

  return (
    <TabPage title="Student paperwork" back="/more" layout="wide" density="normal">
      <section className="flex flex-col gap-3">
        <SectionHeader title="Clients" count={owed.length ? `${owed.length}` : undefined} />
        {owed.length === 0 ? (
          <EmptyState title="No paperwork issued yet" />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {owed.map((client) => (
              <Card key={client.family.id} className="flex flex-col gap-4 p-4">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h3 className="min-w-0 flex-1 font-display text-heading text-ink">{client.family.name}</h3>
                  <span className="font-condensed text-micro uppercase text-muted">
                    {client.outstanding === 0 ? "All signed" : `${client.outstanding} awaiting`}
                  </span>
                </div>

                {client.riders.map(({ rider, items }) => {
                  const release = mediaReleaseOf(rider);
                  return (
                    <div key={rider.id} className="flex flex-col gap-3">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line pb-2">
                        <span className="font-display text-[1.0625rem] text-ink">{rider.name}</span>
                        <ChipRow>
                          <Chip value={release.label} tone={release.tone} />
                        </ChipRow>
                      </div>
                      {items.map((item) => (
                        <Item key={item.submission.id} item={item} today={today} />
                      ))}
                    </div>
                  );
                })}

                {client.items.length > 0 && (
                  <div className="flex flex-col gap-3">
                    <p className="border-b border-line pb-2 font-condensed text-micro uppercase text-muted">Client</p>
                    {client.items.map((item) => (
                      <Item key={item.submission.id} item={item} today={today} />
                    ))}
                  </div>
                )}

                {/* A rider added since the packet went out has nothing yet. */}
                <IssuePaperworkButton familyId={client.family.id} label="Issue for new riders" />
              </Card>
            ))}
          </div>
        )}
      </section>

      {notIssued.length > 0 && (
        <section className="flex flex-col gap-3">
          <SectionHeader title="Not issued" count={`${notIssued.length}`} />
          <div className="grid gap-4 lg:grid-cols-2">
            {notIssued.map((client) => (
              <Card key={client.id} className="flex flex-col gap-3 p-4">
                <h3 className="font-display text-heading text-ink">{client.name}</h3>
                <IssuePaperworkButton familyId={client.id} />
              </Card>
            ))}
          </div>
        </section>
      )}

      <section className="flex flex-col gap-3 lg:max-w-xl">
        <SectionHeader title="Booking" />
        <WaiverRequiredForm required={required} />
      </section>
    </TabPage>
  );
}
