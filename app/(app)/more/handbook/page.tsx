import { notFound } from "next/navigation";
import { TabPage } from "@/components/TabPage";
import { EmptyState } from "@/components/ui/primitives";
import { HandbookSectionEditor } from "@/components/HandbookEditor";
import { currentRole } from "@/lib/guard";
import { listHandbook } from "@/lib/paperwork";
import { featureEnabled } from "@/config/barn";

export const metadata = { title: "Barn handbook" };

/**
 * The barn handbook (flag `studentPaperwork`, migration 0033; the admin may
 * already write it in prep mode, `studentPaperworkPrep`).
 *
 * Five fixed sections; the wording is the barn's and is typed here by the
 * admin — the app ships no policy text of its own. Everyone signed in reads
 * it. A section with nothing written yet says so plainly rather than showing
 * invented copy; each has an anchor (#<slug>) so the agreement form can point
 * at it.
 *
 * HOW THE BODY IS RENDERED: AS PLAIN TEXT. `body_md` is put on the page as a
 * React text node (escaped by React) with `whitespace-pre-line` keeping the
 * barn's line breaks. It is NOT parsed as Markdown or HTML: there is no
 * dangerouslySetInnerHTML, a tag typed into it shows as the characters typed,
 * and nothing in it becomes a link, so there is no URL scheme to restrict.
 * If Markdown is ever wanted, it must go through a renderer that emits no raw
 * HTML and allows only http, https and mailto links — not a raw-HTML path.
 */
export default async function HandbookPage() {
  const role = await currentRole();
  // Prep mode opens it to the ADMIN only, so Belle can write the wording
  // before the feature is on and anyone is asked to agree to it.
  const open = role === "admin" ? featureEnabled("studentPaperworkPrep") : featureEnabled("studentPaperwork");
  if (!open) notFound();

  const sections = await listHandbook(role);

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
