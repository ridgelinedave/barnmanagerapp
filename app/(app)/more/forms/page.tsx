import { TabPage } from "@/components/TabPage";
import { StubScreen } from "@/components/StubScreen";
import { Card, Chip, EmptyState, SectionHeader } from "@/components/ui/primitives";
import { ButtonLink } from "@/components/ui/Button";
import { currentRole } from "@/lib/guard";
import { listActiveTemplates, listSubmissions, onboardingOutstanding } from "@/lib/forms";
import { featureEnabled } from "@/config/barn";
import { allRiderPackets, issuedSteps, packetIssued } from "@/lib/paperwork";
import { ListRow, RowList } from "@/components/ui/ListRow";

export const metadata = { title: "Forms" };

export default async function FormsPage() {
  const role = await currentRole();

  if (!featureEnabled("forms")) {
    return (
      <TabPage density="tight" title="Forms">
        <StubScreen heading="Forms" phase="Phase 2" />
      </TabPage>
    );
  }

  // Staff have no policy on either table, so this screen is not for them.
  if (role === "staff") {
    return (
      <TabPage density="tight" title="Forms" back="/more">
        <EmptyState title="No forms for staff" />
      </TabPage>
    );
  }

  const [allSubmissions, templates] = await Promise.all([listSubmissions(), listActiveTemplates()]);
  const byId = new Map(templates.map((t) => [t.id, t]));

  // 0033, flag `studentPaperwork`: the three new-student forms live on one
  // screen per rider (/more/paperwork/<rider>), so they are listed here as a
  // row per rider instead of as three loose cards each.
  const paperwork = featureEnabled("studentPaperwork");
  const packets = paperwork ? (await allRiderPackets()).filter(packetIssued) : [];
  const packetTemplateIds = new Set(templates.filter((t) => paperwork && t.new_student_packet).map((t) => t.id));
  const submissions = allSubmissions.filter((s) => !packetTemplateIds.has(s.template_id));
  const outstanding = onboardingOutstanding(submissions);
  const done = submissions.filter((s) => s.status === "complete");

  if (submissions.length === 0 && packets.length === 0) {
    return (
      <TabPage density="tight" title="Forms" back="/more">
        <EmptyState title="No forms to sign" />
      </TabPage>
    );
  }

  return (
    <TabPage density="tight" title="Forms" back="/more">
      {/* To sign leads, and each is a card with ONE action. A family opening
          this screen wants to know what is left, not to read a list of
          everything they have ever signed. */}
      {packets.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionHeader title="New student paperwork" />
          <RowList>
            {packets.map((p) => {
              const issued = issuedSteps(p);
              const left = issued.filter((st) => st.submission?.status !== "complete").length;
              return (
                <ListRow
                  key={p.rider.id}
                  href={`/more/paperwork/${p.rider.id}`}
                  title={p.rider.name}
                  meta={left === 0 ? "All done" : `${left} of ${issued.length} left`}
                />
              );
            })}
          </RowList>
        </section>
      )}

      <section className="flex flex-col gap-3">
        <SectionHeader
          title="To sign"
          count={outstanding.length === 0 ? "All done" : `${outstanding.length}`}
        />

        {outstanding.length === 0 ? (
          <EmptyState title="All forms signed" />
        ) : (
          outstanding.map((submission) => {
            const template = byId.get(submission.template_id);
            return (
              <Card key={submission.id} className="flex flex-col gap-3 p-4">
                <div>
                  <h3 className="font-display text-heading leading-snug text-ink">
                    {template?.name ?? "Form"}
                  </h3>
                  {template?.description && (
                    <p className="mt-1 text-caption text-muted">{template.description}</p>
                  )}
                </div>
                <ButtonLink href={`/more/forms/${submission.id}`} variant="secondary" block>
                  Open
                </ButtonLink>
              </Card>
            );
          })
        )}
      </section>

      {done.length > 0 && (
        <section className="flex flex-col gap-3">
          <SectionHeader title="Signed" count={`${done.length}`} />
          {done.map((submission) => (
            <Card key={submission.id} className="flex items-baseline gap-3 p-4">
              <span className="min-w-0 flex-1">
                <span className="block font-display text-heading leading-snug text-muted">
                  {byId.get(submission.template_id)?.name ?? "Form"}
                </span>
                <span className="mt-0.5 block text-caption text-muted">
                  Signed by {submission.signed_name}
                </span>
              </span>
              <Chip value="On file" icon="check" tone="forest" />
            </Card>
          ))}
        </section>
      )}
    </TabPage>
  );
}
