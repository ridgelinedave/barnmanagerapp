import { TabPage } from "@/components/TabPage";
import { StubScreen } from "@/components/StubScreen";
import { Card, Chip, EmptyState, SectionHeader } from "@/components/ui/primitives";
import { ButtonLink } from "@/components/ui/Button";
import { currentRole } from "@/lib/guard";
import { listActiveTemplates, listSubmissions, onboardingOutstanding } from "@/lib/forms";
import { featureEnabled } from "@/config/barn";
import { signedCopyUrl } from "@/lib/paperwork";
import { listVisibleRiders } from "@/lib/lessons";
import { formatBarnDateFull } from "@/lib/dates";
import { buttonClass } from "@/components/ui/Button";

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

  const [submissions, templates] = await Promise.all([listSubmissions(), listActiveTemplates()]);
  const byId = new Map(templates.map((t) => [t.id, t]));
  const outstanding = onboardingOutstanding(submissions);
  const done = submissions.filter((s) => s.status === "complete");

  // 0033, flag `studentPaperwork`: rider names on per-rider forms, and a
  // short-lived link to each externally signed copy the family may read.
  const paperwork = featureEnabled("studentPaperwork");
  const riderNames = new Map(
    paperwork ? (await listVisibleRiders()).map((r) => [r.id, r.name] as const) : [],
  );
  const copies = new Map<string, string>();
  if (paperwork) {
    for (const s of done) {
      if (!s.signed_externally_on || !s.document_path) continue;
      const url = await signedCopyUrl(s.document_path);
      if (url) copies.set(s.id, url);
    }
  }

  if (submissions.length === 0) {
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
            const riderName = submission.rider_id ? riderNames.get(submission.rider_id) : undefined;

            // SIGNED OUTSIDE THE APP (0033). The link opens the provider's own
            // page; nothing here can sign it, and it stays "Awaiting" until
            // the barn records the signed copy.
            if (paperwork && template?.kind === "external_signature" && template.external_url) {
              return (
                <Card key={submission.id} className="flex flex-col gap-3 p-4">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1.5">
                    <h3 className="min-w-0 flex-1 font-display text-heading leading-snug text-ink">
                      {template.name}
                      {riderName ? ` · ${riderName}` : ""}
                    </h3>
                    <Chip value="Awaiting" icon="clock" tone="gold" />
                  </div>
                  <a
                    href={template.external_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={buttonClass("primary", "default", true)}
                  >
                    Open and sign
                  </a>
                  <p className="text-caption text-muted">
                    Signed on another site. The barn marks it here once the signed copy arrives.
                  </p>
                </Card>
              );
            }

            return (
              <Card key={submission.id} className="flex flex-col gap-3 p-4">
                <div>
                  <h3 className="font-display text-heading leading-snug text-ink">
                    {template?.name ?? "Form"}
                    {paperwork && riderName ? ` · ${riderName}` : ""}
                  </h3>
                  {template?.description && (
                    <p className="mt-1 text-caption text-muted">{template.description}</p>
                  )}
                </div>
                <ButtonLink href={`/more/forms/${submission.id}`} variant="primary" block>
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
                  {submission.signed_externally_on
                    ? `Signed ${formatBarnDateFull(submission.signed_externally_on)}`
                    : `Signed by ${submission.signed_name}`}
                </span>
                {copies.get(submission.id) && (
                  <a
                    href={copies.get(submission.id)}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1 inline-flex min-h-11 items-center text-caption font-medium text-ink underline underline-offset-4"
                  >
                    Signed copy
                  </a>
                )}
              </span>
              <Chip value="On file" icon="check" tone="forest" />
            </Card>
          ))}
        </section>
      )}
    </TabPage>
  );
}
