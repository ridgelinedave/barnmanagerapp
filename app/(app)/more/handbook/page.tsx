import { notFound } from "next/navigation";
import { TabPage } from "@/components/TabPage";
import { EmptyState } from "@/components/ui/primitives";
import { HandbookSectionEditor } from "@/components/HandbookEditor";
import { currentRole } from "@/lib/guard";
import { listHandbook } from "@/lib/paperwork";
import { featureEnabled } from "@/config/barn";

export const metadata = { title: "Barn handbook" };

/**
 * The barn handbook (flag `studentPaperwork`, migration 0033).
 *
 * Five fixed sections; the wording is the barn's and is typed here by the
 * admin — the app ships no policy text of its own. Everyone signed in reads
 * it. A section with nothing written yet says so plainly rather than showing
 * invented copy; each has an anchor (#<slug>) so the agreement form can point
 * at it.
 */
export default async function HandbookPage() {
  const role = await currentRole();
  if (!featureEnabled("studentPaperwork")) notFound();

  const sections = await listHandbook();

  return (
    <TabPage title="Barn handbook" back="/more" density="airy">
      {sections.length === 0 ? (
        <EmptyState title="No handbook yet" />
      ) : role === "admin" ? (
        sections.map((section) => (
          <section key={section.id} id={section.slug} className="scroll-mt-24">
            <HandbookSectionEditor section={section} />
          </section>
        ))
      ) : (
        sections.map((section) => (
          <section key={section.id} id={section.slug} className="flex scroll-mt-24 flex-col gap-2">
            <h2 className="border-b border-rule pb-2 font-display text-title text-ink">{section.title}</h2>
            {section.body_md.trim() ? (
              <p className="whitespace-pre-line text-body text-ink">{section.body_md}</p>
            ) : (
              <p className="text-label text-muted">Not written yet.</p>
            )}
          </section>
        ))
      )}
    </TabPage>
  );
}
