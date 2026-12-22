import { redirect } from "next/navigation";
import { riderPhotoUrls } from "@/lib/media";
import { PhotoUploadForm } from "@/components/PhotoUploadForm";
import { uploadRiderPhoto } from "@/app/(app)/media-actions";
import { TabPage } from "@/components/TabPage";
import { Avatar } from "@/components/ui/ListRow";
import { SheetTrigger } from "@/components/ui/Sheet";
import {
  Callout,
  Card,
  Chip,
  ChipRow,
  EmptyState,
  SectionHeader,
  Sunk,
} from "@/components/ui/primitives";
import {
  FamilyForm,
  LevelForm,
  LevelOrder,
  PermissionRow,
  PersonSheetBody,
  RiderForm,
  StudentForm,
} from "@/components/TeamAdmin";
import { InviteForm, InviteRow, InviteTableActions } from "@/components/InviteAdmin";
import {
  DESKTOP_ONLY,
  DataTable,
  MOBILE_ONLY,
  parseSort,
  sortHrefFor,
  sortRows,
  type Row,
} from "@/components/ui/DataTable";
import { INVITE_STATUS_LABELS } from "@/lib/invites";
import { requireTab } from "@/lib/guard";
import { LessonsEndForm } from "@/components/LessonsEndForm";
import { DeleteWithImpact } from "@/components/DeleteWithImpact";
import { deleteFamily, deleteRider, familyDeleteImpact, riderDeleteImpact } from "./delete-actions";
import { lastZonedDay, noticeDate } from "@/lib/academy-access";
import { listTags, tagNamesByProfile } from "@/lib/tags";
import Link from "next/link";
import {
  inviteHorses,
  isBoarderFamily,
  listFamilies,
  listFamiliesWithRiders,
  listHorsesForInvites,
  listInvites,
  listLevels,
  listTeam,
} from "@/lib/team";
import { ageGroupFor, barnToday, formatBarnDateFull } from "@/lib/dates";
import { inviteStatus } from "@/lib/invites";
import { barn, featureEnabled } from "@/config/barn";
import { mediaReleaseOf } from "@/lib/paperwork-defs";
import type { Role } from "@/lib/types";

export const metadata = { title: "Team and access" };

const ROLE_LABELS: Record<Role, string> = { admin: "Admin", staff: "Staff", parent: "Client" };
const ROLE_TONES = { admin: "gold", staff: "forest", parent: "neutral" } as const;

/**
 * The Team panel — people, families and riders, levels.
 *
 * ADMIN ONLY, and gated twice on purpose. `requireTab('/manage')` bounces
 * anyone whose tab bar has no Manage tab, which today is everyone but an
 * admin; the explicit role check below survives that list changing. Neither is
 * the security boundary — the admin-only RLS policies on profiles, families,
 * riders and levels are, and this screen adds no new ones.
 *
 * This slice is deliberately about people who ALREADY have a login (or none at
 * all, in the case of riders). Inviting and provisioning new logins is its own
 * slice, because it touches auth rather than these four tables.
 */
export default async function ManageTeamPage({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string; dir?: string }>;
}) {
  const role = await requireTab("/manage");
  if (role !== "admin") redirect("/home");
  const params = await searchParams;
  const sortState = parseSort(params, ["name", "role", "family"], { key: "role", dir: "asc" });

  const [team, families, familiesWithRiders, levels, invites, tagsByPerson, allTags, horses, horsesByInvite] =
    await Promise.all([
      listTeam(),
      listFamilies(),
      listFamiliesWithRiders(),
      listLevels(),
      listInvites(),
      tagNamesByProfile(),
      listTags(),
      listHorsesForInvites(),
      inviteHorses(),
    ]);
  // "Boarder" is derived, never stored: a client whose family owns a horse
  // and has no riders (CLAUDE.md). The role stays `parent`.
  const ridersByFamily = new Map(familiesWithRiders.map((f) => [f.id, f.riders.length]));
  const roleLabel = (person: { role: Role; family_id: string | null }) =>
    person.role === "parent" && isBoarderFamily(person.family_id, horses, ridersByFamily)
      ? "Boarder"
      : ROLE_LABELS[person.role];
  // Every tag, for the invite form's "they get these on accepting".
  const tagList = allTags.map((t) => ({ id: t.id, name: t.name }));
  // A person's tags (Settings → Tags), each linking to the tag's page.
  const tagLinks = (personId: string) => {
    const tags = tagsByPerson.get(personId) ?? [];
    if (tags.length === 0) return null;
    return (
      <span className="flex flex-wrap gap-x-2 gap-y-1">
        {tags.map((t) => (
          <Link key={t.id} href={`/manage/tags/${t.id}`} className="text-label text-accent-text underline underline-offset-2">
            {t.name}
          </Link>
        ))}
      </span>
    );
  };
  // A client login with no family and no tag really does see an empty app; one
  // with a tag sees the courses it opens (a Circle member, say).
  const looksEmpty = (person: { id: string; role: Role; family_id: string | null }) =>
    person.role === "parent" && !person.family_id && !tagsByPerson.has(person.id);
  const riderPhotos = await riderPhotoUrls(familiesWithRiders.flatMap((f) => f.riders));

  const admins = team.filter((person) => person.role === "admin").length;
  const levelName = new Map(levels.map((level) => [level.id, level.name]));
  const familyName = new Map(families.map((family) => [family.id, family.name]));

  // An accepted invite has become a person in the People section above; keeping
  // it in the list would show the same human twice, one of them as paperwork.
  const openInvites = invites.filter((invite) => inviteStatus(invite) !== "accepted");

  // Admin, staff, parent — the order the screen already lists them in.
  const ROLE_ORDER: Record<Role, number> = { admin: 0, staff: 1, parent: 2 };

  const peopleRows: Row[] = team.map((person) => {
    const name = person.full_name ?? "Unnamed";
    return {
      key: person.id,
      sort: { name, role: ROLE_ORDER[person.role], family: person.familyName },
      cells: {
        name,
        role: (
          <Chip
            value={roleLabel(person)}
            tone={ROLE_TONES[person.role]}
            icon={person.role === "parent" ? undefined : "check"}
          />
        ),
        phone: person.phone ?? "—",
        tags: tagLinks(person.id) ?? "—",
        family:
          looksEmpty(person) ? (
            <Chip value="No family linked" icon="alert" tone="danger" />
          ) : (
            (person.familyName ?? "—")
          ),
        permissions: <PermissionRow person={person} />,
        actions: (
          <SheetTrigger label="Edit" title={name} size="sm">
            <PersonSheetBody person={person} families={families} isOnlyAdmin={admins <= 1} />
          </SheetTrigger>
        ),
      },
    };
  });

  const inviteRows: Row[] = openInvites.map((invite) => {
    const status = inviteStatus(invite);
    return {
      key: invite.id,
      muted: status !== "pending",
      cells: {
        name: invite.full_name,
        role: horsesByInvite.has(invite.id) ? "Boarder" : ROLE_LABELS[invite.role],
        family: invite.family_id ? (familyName.get(invite.family_id) ?? "—") : "—",
        email: invite.email ?? "—",
        status: (
          <Chip
            value={INVITE_STATUS_LABELS[status]}
            tone={status === "pending" ? "gold" : "neutral"}
            icon={status === "pending" ? "clock" : "alert"}
          />
        ),
        expires: new Date(invite.expires_at).toLocaleDateString(),
        actions: <InviteTableActions invite={invite} barnName={barn.name} />,
      },
    };
  });

  return (
    <TabPage density="tight"
      title="Team and access"
      back="/more"
      layout="wide"
      action={
        featureEnabled("invites") ? (
          <div className="hidden lg:block">
            <SheetTrigger label="Invite" title="New invite" variant="primary">
              <InviteForm families={families} tags={tagList} horses={horses} />
            </SheetTrigger>
          </div>
        ) : undefined
      }
    >
      {/* ------------------------------------------------------------------ */}
      {/* A — People                                                          */}
      {/* ------------------------------------------------------------------ */}
      <section className="flex flex-col gap-3">
        <SectionHeader title="People" count={`${team.length}`} />

        {admins === 1 && (
          <Callout tone="gold" icon="alert">
            One admin. If that login is lost, nobody can restore it.
          </Callout>
        )}

        {team.length === 0 ? (
          <EmptyState title="No accounts yet" />
        ) : (
          <>
          <div className={DESKTOP_ONLY}>
            <DataTable
              caption="People with a login"
              columns={[
                { key: "name", label: "Name", sortable: true },
                { key: "role", label: "Role", sortable: true },
                { key: "phone", label: "Phone", className: "whitespace-nowrap tabular-nums" },
                { key: "family", label: "Family", sortable: true },
                { key: "permissions", label: "Permissions" },
                { key: "tags", label: "Tags" },
                { key: "actions", label: "Actions", hideLabel: true, className: "w-px" },
              ]}
              rows={sortRows(peopleRows, sortState.key, sortState.dir)}
              sort={{ ...sortState, href: sortHrefFor("/manage/team", params) }}
            />
          </div>
          <div className={`flex flex-col gap-3 ${MOBILE_ONLY}`}>
          {team.map((person) => {
            const name = person.full_name ?? "Unnamed";
            const facts = [person.phone, person.familyName].filter(Boolean).join(" · ");

            return (
              <Card key={person.id} className="flex flex-col gap-3 p-4">
                <div className="flex items-center gap-3">
                  <Avatar name={name} />
                  <div className="min-w-0 flex-1">
                    <h3 className="font-display text-heading leading-snug text-ink">{name}</h3>
                    {facts && <p className="mt-0.5 text-caption text-muted">{facts}</p>}
                  </div>
                  <Chip
                    value={roleLabel(person)}
                    tone={ROLE_TONES[person.role]}
                    icon={person.role === "parent" ? undefined : "check"}
                  />
                </div>

                {/* A parent whose family has never been set can see nothing at
                    all — worth saying on the card, not just in the edit sheet. */}
                {looksEmpty(person) && (
                  <Callout tone="gold" icon="alert">
                    No family linked. This login sees an empty app.
                  </Callout>
                )}

                <PermissionRow person={person} />
                {tagLinks(person.id)}

                <SheetTrigger label="Edit" title={name}>
                  <PersonSheetBody
                    person={person}
                    families={families}
                    isOnlyAdmin={admins <= 1}
                  />
                </SheetTrigger>
              </Card>
            );
          })}
          </div>
          </>
        )}
      </section>

      {/* ------------------------------------------------------------------ */}
      {/* A2 — Invites                                                        */}
      {/*                                                                     */}
      {/* Sits directly under People because it is the same list one step     */}
      {/* earlier: someone who will be on it once they've signed up.          */}
      {/* ------------------------------------------------------------------ */}
      {featureEnabled("invites") && (
        <section className="flex flex-col gap-3">
          <SectionHeader title="Invites" count={`${openInvites.length}`} />

          {openInvites.length === 0 ? (
            <EmptyState title="No open invites" />
          ) : (
            <>
              <div className={DESKTOP_ONLY}>
                <DataTable
                  caption="Open invites"
                  columns={[
                    { key: "name", label: "Name" },
                    { key: "role", label: "Role" },
                    { key: "family", label: "Family" },
                    { key: "email", label: "Email" },
                    { key: "status", label: "Status" },
                    { key: "expires", label: "Expires", numeric: true },
                    { key: "actions", label: "Actions", hideLabel: true, className: "w-px whitespace-nowrap" },
                  ]}
                  rows={inviteRows}
                />
              </div>
              <Card className={`flex flex-col gap-3 p-4 ${MOBILE_ONLY}`}>
                {openInvites.map((invite) => (
                  <InviteRow
                    key={invite.id}
                    invite={invite}
                    familyName={invite.family_id ? (familyName.get(invite.family_id) ?? null) : null}
                    barnName={barn.name}
                    horseNames={horsesByInvite.get(invite.id)}
                  />
                ))}
              </Card>
            </>
          )}

          <div className={MOBILE_ONLY}>
            <SheetTrigger label="Invite" title="New invite" variant="primary">
              <InviteForm families={families} tags={tagList} horses={horses} />
            </SheetTrigger>
          </div>
        </section>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* B — Families and riders                                             */}
      {/* ------------------------------------------------------------------ */}
      <section className="flex flex-col gap-3">
        <SectionHeader title="Families and riders" count={`${familiesWithRiders.length}`} />

        <SheetTrigger label="Add a student" title="New student">
          <StudentForm families={families} levels={levels} />
        </SheetTrigger>

        {familiesWithRiders.length === 0 ? (
          <EmptyState title="No families yet" />
        ) : (
          familiesWithRiders.map((family) => (
            <Card key={family.id} className="flex flex-col gap-3 p-4">
              <div className="flex items-baseline gap-3">
                <h3 className="min-w-0 flex-1 font-display text-heading leading-snug text-ink">
                  {family.name}
                </h3>
                <Chip
                  value={
                    family.riders.length === 1 ? "1 rider" : `${family.riders.length} riders`
                  }
                />
              </div>

              {family.notes && <p className="text-caption text-muted">{family.notes}</p>}

              {family.riders.length === 0 ? (
                <p className="text-caption text-muted">
                  No riders on this family yet.
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {family.riders.map((rider) => {
                    const group = ageGroupFor(rider.dob);
                    const level = rider.level_id ? levelName.get(rider.level_id) : null;

                    return (
                      <li key={rider.id}>
                        <Sunk className="flex flex-col gap-2">
                          <div className="flex items-center gap-3">
                            {featureEnabled("media") ? (
                              <PhotoUploadForm
                                action={uploadRiderPhoto}
                                fields={{ rider_id: rider.id }}
                                displayName={rider.name}
                                src={riderPhotos.get(rider.id) ?? null}
                                label="Rider photo"
                                size="md"
                              />
                            ) : (
                              <Avatar name={rider.name} src={riderPhotos.get(rider.id) ?? null} />
                            )}
                            <p
                              className={`min-w-0 flex-1 font-display text-heading leading-snug ${
                                rider.active ? "text-ink" : "text-muted"
                              }`}
                            >
                              {rider.name}
                            </p>
                          </div>

                          <ChipRow>
                            {/* Beside the photo it governs (0033). */}
                            {featureEnabled("studentPaperwork") && (
                              <Chip value={mediaReleaseOf(rider).label} tone={mediaReleaseOf(rider).tone} />
                            )}
                            {level ? (
                              <Chip label="Level" value={level} />
                            ) : (
                              <Chip value="No level set" icon="alert" tone="gold" />
                            )}
                            {group && <Chip label="Age" value={group} />}
                            {!rider.active && (
                              <Chip value="Not riding" icon="clock" tone="neutral" />
                            )}
                          </ChipRow>

                          {rider.dob && (
                            <p className="text-caption text-muted">
                              Born {formatBarnDateFull(rider.dob)}
                            </p>
                          )}

                          {/* Lessons end (0032): the Academy ends with them. */}
                          {featureEnabled("academyAccess") && (
                            <LessonsEndForm
                              riderId={rider.id}
                              riderName={rider.name}
                              endDay={rider.lessons_end_at ? lastZonedDay(rider.lessons_end_at, barn.timezone) : null}
                              defaultDay={noticeDate(barnToday(), barn.lessonNoticeDays)}
                              todayDay={barnToday()}
                            />
                          )}

                          <SheetTrigger label="Edit" title={rider.name}>
                            <div className="flex flex-col gap-6">
                              <RiderForm
                                familyId={family.id}
                                rider={rider}
                                levels={levels}
                              />
                              <div className="border-t border-line pt-4">
                                <DeleteWithImpact
                                  id={rider.id}
                                  name={rider.name}
                                  label="Delete rider"
                                  loadImpact={riderDeleteImpact}
                                  action={deleteRider}
                                />
                              </div>
                            </div>
                          </SheetTrigger>
                        </Sunk>
                      </li>
                    );
                  })}
                </ul>
              )}

              <div className="flex flex-col gap-2">
                <SheetTrigger
                  label="Add a rider"
                  title={`New rider — ${family.name}`}
                >
                  <RiderForm familyId={family.id} levels={levels} />
                </SheetTrigger>
                <SheetTrigger label="Edit family" title={family.name}>
                  <div className="flex flex-col gap-6">
                    <FamilyForm family={family} />
                    <div className="border-t border-line pt-4">
                      <DeleteWithImpact
                        id={family.id}
                        name={family.name}
                        label="Delete family"
                        loadImpact={familyDeleteImpact}
                        action={deleteFamily}
                      />
                    </div>
                  </div>
                </SheetTrigger>
              </div>
            </Card>
          ))
        )}

        <SheetTrigger label="Add a family" title="New family">
          <FamilyForm />
        </SheetTrigger>
      </section>

      {/* ------------------------------------------------------------------ */}
      {/* C — Levels                                                          */}
      {/* ------------------------------------------------------------------ */}
      <section className="flex flex-col gap-3">
        <SectionHeader title="Levels" count={`${levels.length}`} />

        {levels.length === 0 ? (
          <EmptyState title="No levels yet" />
        ) : (
          /*
           * NAME ON ITS OWN LINE, CONTROLS UNDER IT.
           *
           * These were one row: name, Rename, two nudge arrows. `SheetTrigger`
           * renders a `w-full` button, so in a flex row it claimed the whole
           * line and the arrows took a fixed 92px — which left the name a
           * sliver, and "Intermediate Dressage" arrived clipped to about four
           * characters at 390px and worse at 320px. Truncating the one piece of
           * data on the row to make room for two chrome controls is backwards.
           */
          <ul className="flex flex-col gap-2">
            {levels.map((level, index) => (
              <li
                key={level.id}
                className="flex flex-col gap-2.5 rounded-card border border-line bg-surface p-3"
              >
                <span className="font-display text-heading leading-snug text-ink">
                  {level.name}
                </span>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <SheetTrigger label="Rename" title={level.name}>
                      <LevelForm level={level} />
                    </SheetTrigger>
                  </div>
                  <LevelOrder
                    level={level}
                    isFirst={index === 0}
                    isLast={index === levels.length - 1}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}

        <SheetTrigger label="Add a level" title="New level">
          <LevelForm />
        </SheetTrigger>
      </section>

      {/* The age-group explainer that used to close this screen is gone. It
          listed the six bands and explained that they are derived from date of
          birth — true, and nobody needed telling twice: the rider form already
          says the date of birth sets the age group, and each rider card shows
          the band it produced. A paragraph of documentation at the foot of a
          working screen is the chatter the design master exists to remove. */}
    </TabPage>
  );
}
