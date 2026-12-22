import { notFound } from "next/navigation";
import { horsePhotoUrls } from "@/lib/media";
import { PhotoUploadForm } from "@/components/PhotoUploadForm";
import { uploadHorsePhoto } from "@/app/(app)/media-actions";
import { TabPage } from "@/components/TabPage";
import { AssignRiderForm, FeedPlanForm, HorseForm } from "@/components/HorseAdmin";
import { Card, EmptyState, FactList, SectionHeader, Sunk } from "@/components/ui/primitives";
import { formatBorn, formatHands, horseBuild } from "@/lib/horse-display";
import { Button } from "@/components/ui/Button";
import { ConfirmDeleteForm } from "@/components/ConfirmDelete";
import { SheetTrigger } from "@/components/ui/Sheet";
import { requireTab } from "@/lib/guard";
import {
  familyNames,
  getHorse,
  listAssignableRiders,
  listFeedPlans,
  listHorseRiders,
} from "@/lib/horses";
import { CareTimeline } from "@/components/CareTimeline";
import { TrainingTimeline } from "@/components/TrainingTimeline";
import { TrainingLogForm } from "@/components/TrainingLogForm";
import { CareLogForm } from "@/components/CareLogForm";
import { DocumentList } from "@/components/DocumentList";
import { DocumentUploadForm } from "@/components/HorseDocuments";
import { listCareEvents, loggerNames } from "@/lib/care";
import { listTrainingLogs } from "@/lib/training";
import { listHorseDocuments } from "@/lib/documents";
import { barnToday } from "@/lib/dates";
import { MEALS, MEAL_LABELS } from "@/lib/types";
import { barn, featureEnabled } from "@/config/barn";
import { deleteHorse, retireFeedPlan, unassignRider } from "../actions";

export const metadata = { title: "Horse" };

export default async function ManageHorsePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await requireTab("/manage");
  if (!featureEnabled("horses")) notFound();

  const { id } = await params;
  const horse = await getHorse(id);
  if (!horse) notFound();

  const careOn = featureEnabled("care");
  const documentsOn = featureEnabled("documents");
  const [families, riders, allRiders, plans, care, loggers, documents, training] = await Promise.all([
    familyNames(),
    listHorseRiders(id),
    listAssignableRiders(),
    listFeedPlans(id),
    careOn ? listCareEvents(id) : Promise.resolve([]),
    careOn ? loggerNames() : Promise.resolve(new Map<string, string>()),
    documentsOn ? listHorseDocuments(id) : Promise.resolve([]),
    listTrainingLogs(id),
  ]);

  const photoSrc = (await horsePhotoUrls([horse])).get(horse.id) ?? null;
  const assigned = new Set(riders.map((r) => r.id));
  const unassigned = allRiders.filter((r) => !assigned.has(r.id));
  const activePlans = plans.filter((p) => p.active);
  const openMeals = MEALS.filter((meal) => !activePlans.some((p) => p.meal === meal));
  const retiredPlans = plans.filter((p) => !p.active);

  // What the barn knows about the animal, on the page and not only inside
  // "Edit details" (2026-12-06). A fact with no value is left out; Owner always
  // has one, so the card is never empty.
  const build = horseBuild(horse);
  const facts: [string, string][] = [
    horse.barn_name && horse.barn_name !== horse.name ? ["Barn name", horse.barn_name] : null,
    build ? ["Color & sex", build] : null,
    horse.height_hands === null ? null : ["Height", `${formatHands(horse.height_hands)}h`],
    horse.breed ? ["Breed", horse.breed] : null,
    horse.dob ? ["Born", formatBorn(horse.dob, barn.timezone)] : null,
    ["Owner", horse.owner_family_id ? (families.get(horse.owner_family_id) ?? "Owned") : "Barn horse"],
    horse.active ? null : ["Status", "Retired"],
  ].filter((f): f is [string, string] => f !== null);

  return (
    <TabPage
      title={horse.name}
      back="/manage/horses"
      subject={{ name: horse.name, meta: horse.breed ?? undefined, photoUrl: photoSrc }}
      density="airy"
    >
      {featureEnabled("media") && (
        <section aria-label="Photo" className="flex items-center gap-4">
          <PhotoUploadForm
            action={uploadHorsePhoto}
            fields={{ horse_id: horse.id }}
            displayName={horse.name}
            src={photoSrc}
            label="Horse photo"
            size="xl"
          />
        </section>
      )}

      <Card className="p-4">
        <FactList facts={facts} />
        {horse.notes && (
          <p className="mt-3 whitespace-pre-wrap border-t border-line pt-3 text-caption text-ink">
            {horse.notes}
          </p>
        )}
      </Card>

      <SheetTrigger label="Edit details" title={`Edit ${horse.name}`}>
        <HorseForm horse={horse} families={[...families].map(([fid, name]) => ({ id: fid, name }))} />
      </SheetTrigger>

      <section className="flex flex-col gap-3">
        <SectionHeader
          title="Riders"
          count={riders.length === 0 ? "Nobody assigned" : `${riders.length} assigned`}
        />

        {riders.map((rider) => (
          <Card key={rider.id} className="flex min-h-14 items-center gap-3 p-4">
            <span className="min-w-0 flex-1 text-body font-medium text-ink">{rider.name}</span>
            <form action={unassignRider}>
              <input type="hidden" name="horse_id" value={horse.id} />
              <input type="hidden" name="rider_id" value={rider.id} />
              <Button type="submit" variant="secondary">
                Remove
              </Button>
            </form>
          </Card>
        ))}

        {/* With no riders in the barn at all, the form's "every rider is
            already assigned" would be false; say what is true instead. */}
        {allRiders.length === 0 ? (
          <EmptyState title="No riders yet" />
        ) : (
          <Card className="p-4">
            <AssignRiderForm
              horseId={horse.id}
              riders={unassigned.map((r) => ({ id: r.id, name: r.name }))}
            />
          </Card>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <SectionHeader
          title="Feed chart"
          count={activePlans.length === 0 ? "Not set up" : `${activePlans.length} meals`}
        />

        {activePlans.length === 0 && (
          <EmptyState title="No feed chart yet" />
        )}

        {activePlans.map((plan) => (
          // Keyed by meal (one active plan each), not by plan: an edit makes a new
          // plan, and the form must stay mounted to close and say it saved.
          <Card key={plan.meal} className="p-4">
            <h3 className="font-display text-heading text-ink">{MEAL_LABELS[plan.meal]}</h3>
            <p className="mt-1 text-caption text-ink">{plan.description}</p>
            {plan.supplements && (
              <p className="mt-1 text-caption text-muted">
                <span className="font-medium text-ink">Supplements:</span> {plan.supplements}
              </p>
            )}
            {plan.special_instructions && (
              <Sunk tone="gold" className="mt-2">
                <p className="text-caption font-medium">{plan.special_instructions}</p>
              </Sunk>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <SheetTrigger label="Edit" title={`${MEAL_LABELS[plan.meal]} feed`} fresh>
                <FeedPlanForm horseId={horse.id} plan={plan} />
              </SheetTrigger>
              <form action={retireFeedPlan}>
                <input type="hidden" name="id" value={plan.id} />
                <input type="hidden" name="horse_id" value={horse.id} />
                <Button type="submit" variant="secondary" arrow={false}>
                  Retire this meal
                </Button>
              </form>
            </div>
          </Card>
        ))}

        {/* Only meals with no plan; one that has a plan is changed with its Edit. */}
        {openMeals.length > 0 && (
          <SheetTrigger label="Add meal" title="Feed chart" fresh>
            <FeedPlanForm horseId={horse.id} meals={openMeals} />
          </SheetTrigger>
        )}

        {retiredPlans.length > 0 && (
          <details className="rounded-card border border-line bg-surface p-4">
            <summary className="flex min-h-11 cursor-pointer items-center font-display text-heading text-ink">
              Previous feed charts ({retiredPlans.length})
            </summary>
            <ul className="mt-3 flex flex-col gap-2">
              {retiredPlans.map((plan) => (
                <li key={plan.id} className="text-caption text-muted">
                  <span className="font-medium text-ink">{MEAL_LABELS[plan.meal]}:</span>{" "}
                  {plan.description}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      {careOn && (
        <section className="flex flex-col gap-3">
          <SectionHeader
            title="Care history"
            count={care.length === 0 ? "Nothing logged" : `${care.length} records`}
          />

          <SheetTrigger label="Log care" title="Log care" variant="primary">
            <CareLogForm horseId={horse.id} today={barnToday()} />
          </SheetTrigger>

          {care.length === 0 ? (
            <EmptyState title="No care logged" />
          ) : (
            <CareTimeline events={care} today={barnToday()} loggerNames={loggers} />
          )}
        </section>
      )}

      {/* Training sits under Care because they answer the same question about
          the same animal — what has been done to it and with it. Renders empty
          until migration 0020 is applied; listTrainingLogs returns [] on a
          missing table rather than taking the page down. */}
      <section className="flex flex-col gap-3">
        <SectionHeader
          title="Training"
          count={training.length === 0 ? "Nothing logged" : `${training.length} sessions`}
        />

        <SheetTrigger label="Log training" title="Log training">
          <TrainingLogForm horseId={horse.id} today={barnToday()} />
        </SheetTrigger>

        {training.length === 0 ? (
          <EmptyState title="No sessions logged" />
        ) : (
          <TrainingTimeline logs={training} loggerNames={loggers} />
        )}
      </section>

      {documentsOn && (
        <section className="flex flex-col gap-3">
          <SectionHeader
            title="Documents"
            count={documents.length === 0 ? "None yet" : `${documents.length}`}
          />

          {documents.length === 0 ? (
            <EmptyState title="No documents on file" />
          ) : (
            <DocumentList documents={documents} horseId={horse.id} canDelete />
          )}

          <Card className="p-4">
            <DocumentUploadForm horseId={horse.id} />
          </Card>
        </section>
      )}

      {/* Destructive, and last — separated from everything else on the screen.
          The app's one delete pattern (ConfirmDelete): the first tap only asks
          "Delete <name>? This cannot be undone.", Keep is first and focused.
          It was a bare submit, so one tap deleted the horse. */}
      <ConfirmDeleteForm action={deleteHorse} fields={{ id: horse.id }} name={horse.name} />
    </TabPage>
  );
}
