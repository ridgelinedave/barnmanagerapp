#!/usr/bin/env node
/**
 * DEMO DATA — realistic content so the app looks lived-in for a walkthrough.
 *
 *   npm run demo:seed
 *
 * This is NOT the test fixture seed. `db:seed` owns the three fixture users and
 * everything the policy suite asserts against; this script must never touch
 * those rows, because the suite's expectations are exact ("parent sees exactly
 * 1 rider") and a stray demo rider would turn it red for the wrong reason.
 *
 * The boundary is kept by naming: every row created here is prefixed DEMO_TAG
 * and the script only ever writes rows it can identify as its own. Re-running
 * is safe — it upserts by that name and creates nothing twice.
 *
 * Only builds what is behind a flag that is currently ON. clockIn is off
 * pending David's audit, so no punches are created.
 *
 * To remove it all again:  npm run demo:seed -- --clean
 */
import { createClient } from "@supabase/supabase-js";
import { refuseProduction } from "../../scripts/lib/db-target.mjs";

// Walkthrough data belongs in the test project, never the barn's live database.
refuseProduction("demo:seed");

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error("Missing env. Run via `npm run demo:seed`.");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

/** Every demo row carries this so it can be found and removed again. */
const DEMO_TAG = "[demo]";
const clean = process.argv.includes("--clean");

const fail = (message, error) => {
  console.error(`\n✗ ${message}`);
  if (error) console.error(error.message ?? error);
  process.exit(1);
};

const isoDate = (offsetDays = 0) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
};

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------
async function removeDemoData() {
  // EVERY delete here is keyed to the DEMO_TAG. Nothing is removed by
  // "everything of this type" — the fixture rows the policy suite depends on
  // live in the same tables, and a broad delete would take them with it.
  //
  // FK cascades do most of the work: removing an instance takes its bookings
  // and offers, and removing a family takes its riders.
  const removed = {};

  const del = async (table, column) => {
    const { data, error } = await supabase
      .from(table)
      .delete()
      .like(column, `${DEMO_TAG}%`)
      .select("id");
    if (error && !/schema cache|does not exist/i.test(error.message)) {
      fail(`Could not clear demo rows from ${table}`, error);
    }
    removed[table] = data?.length ?? 0;
  };

  await del("lesson_instances", "notes");
  await del("tasks", "title");
  await del("task_templates", "title");
  await del("announcements", "title");
  await del("events", "title");
  // show_entries and show_results cascade from shows.
  await del("shows", "name");
  await del("supply_items", "name");
  await del("water_sources", "name");
  await del("maintenance_requests", "title");
  // blanket_plans and turnout_plans cascade from horses.
  // care_events, feed_plans and training_logs cascade from horses;
  // submissions from templates.
  await del("form_templates", "name");
  await del("horses", "name");
  await del("families", "name"); // riders cascade

  // Demo staff have auth users of their own, so they need removing on both
  // sides — a profile deleted without its login leaves an account that can
  // sign in and reach nothing.
  const { data: demoStaff } = await supabase
    .from("profiles")
    .select("id, user_id")
    .like("full_name", `${DEMO_TAG}%`);
  for (const person of demoStaff ?? []) {
    await supabase.from("profiles").delete().eq("id", person.id);
    await supabase.auth.admin.deleteUser(person.user_id).catch(() => {});
  }
  removed.profiles = demoStaff?.length ?? 0;

  for (const [table, count] of Object.entries(removed)) {
    console.log(`  ${table.padEnd(18)} ${count} removed`);
  }
}

// ---------------------------------------------------------------------------
async function main() {
  console.log(`${clean ? "Removing" : "Seeding"} demo data on the test project\n`); // never print a URL or key

  if (clean) {
    await removeDemoData();
    console.log("✓ Demo data removed.");
    return;
  }

  // --- the admin who "posts" everything -------------------------------------
  const { data: adminProfile } = await supabase
    .from("profiles")
    .select("id, full_name")
    .eq("role", "admin")
    .limit(1)
    .maybeSingle();
  if (!adminProfile) fail("No admin profile found. Run `npm run db:seed` first.");

  const { data: staffProfiles } = await supabase
    .from("profiles")
    .select("id, full_name")
    .eq("role", "staff");
  const staffId = staffProfiles?.[0]?.id ?? null;

  const { data: levels } = await supabase.from("levels").select("id, name").order("sort");
  const levelByName = new Map((levels ?? []).map((l) => [l.name, l.id]));

  // --- demo families and riders ---------------------------------------------
  const FAMILIES = [
    {
      name: `${DEMO_TAG} Whitfield`,
      riders: [
        ["Ava Whitfield", "Training", "2011-04-18"],
        ["Beau Whitfield", "Intro", "2015-09-02"],
      ],
    },
    { name: `${DEMO_TAG} Marchetti`, riders: [["Luca Marchetti", "First", "2009-06-30"]] },
    { name: `${DEMO_TAG} Okonkwo`, riders: [["Ada Okonkwo", "Training", "2012-01-22"]] },
    { name: `${DEMO_TAG} Sørensen`, riders: [["Freya Sørensen", "Intro", "2014-11-07"]] },
    { name: `${DEMO_TAG} Harper`, riders: [["Rowan Harper", "Second", "2007-03-14"]] },
    { name: `${DEMO_TAG} Delgado`, riders: [["Mateo Delgado", "First", "2010-08-25"]] },
  ];

  const demoRiders = [];
  const familyIdByName = new Map();
  for (const family of FAMILIES) {
    const { data: existing } = await supabase
      .from("families")
      .select("id")
      .eq("name", family.name)
      .maybeSingle();

    let familyId = existing?.id;
    if (!familyId) {
      const { data, error } = await supabase
        .from("families")
        .insert({ name: family.name, notes: "Demo data — safe to delete." })
        .select()
        .single();
      if (error) fail(`Could not create family ${family.name}`, error);
      familyId = data.id;
    }

    familyIdByName.set(family.name, familyId);

    for (const [riderName, levelName, dob] of family.riders) {
      const { data: rider } = await supabase
        .from("riders")
        .select("id")
        .eq("family_id", familyId)
        .eq("name", riderName)
        .maybeSingle();

      if (rider) {
        demoRiders.push(rider.id);
        continue;
      }
      const { data, error } = await supabase
        .from("riders")
        .insert({
          family_id: familyId,
          name: riderName,
          level_id: levelByName.get(levelName) ?? null,
          // Real dates of birth so the age groups on the Team panel render —
          // age is derived, never stored, so a fixed date is the only way to
          // make that column show anything.
          dob,
          active: true,
        })
        .select()
        .single();
      if (error) fail(`Could not create rider ${riderName}`, error);
      demoRiders.push(data.id);
    }
  }
  console.log(`  families      ${FAMILIES.length} with ${demoRiders.length} riders`);

  // --- horses, with their feed charts ----------------------------------------
  //
  // Colour, sex and height are real columns as of migration 0019, so they are
  // seeded as data rather than smuggled into `breed` and `notes` the way this
  // block did before it landed. The feed board's "Bay gelding · 16.2h" is now
  // composed from three fields that can be sorted and validated.
  const HORSES = [
    {
      name: "Winston",
      colour: "Bay",
      sex: "gelding",
      height: 16.2,
      breed: "Thoroughbred",
      family: `${DEMO_TAG} Harper`,
      am: { description: "2 flakes timothy", supplements: "SmartVite · MSM", note: "Soak grain 10 min." },
      pm: { description: "2 flakes timothy", supplements: "SmartVite", note: "Muzzle on turnout after evening feed." },
    },
    {
      name: "Dakota",
      colour: "Chestnut",
      sex: "mare",
      height: 15.3,
      breed: "Quarter Horse",
      family: `${DEMO_TAG} Whitfield`,
      am: { description: "2 flakes orchard", supplements: "Vitamin E", note: "" },
      pm: { description: "2 flakes orchard", supplements: "", note: "Slow feeder net." },
    },
    {
      name: "Miller",
      colour: "Grey",
      sex: "gelding",
      height: 16.1,
      breed: "Connemara",
      family: null,
      am: { description: "3 flakes timothy", supplements: "Joint supplement", note: "Morning feed only." },
      pm: null,
    },
    {
      name: "Juno",
      colour: "Bay",
      sex: "mare",
      height: 15.2,
      breed: "Warmblood",
      family: `${DEMO_TAG} Marchetti`,
      am: { description: "2 flakes alfalfa mix", supplements: "SmartVite", note: "" },
      pm: { description: "2 flakes alfalfa mix", supplements: "SmartVite · Biotin", note: "" },
    },
    {
      name: "Remy",
      colour: "Palomino",
      sex: "gelding",
      // A whole number, so the display drops the decimal: "14h", not "14.0h".
      height: 14,
      breed: "Welsh Cob",
      family: `${DEMO_TAG} Sørensen`,
      am: { description: "1 flake timothy", supplements: "", note: "Small feeds — easy keeper." },
      pm: { description: "1 flake timothy", supplements: "Magnesium", note: "" },
    },
    {
      name: "Sable",
      colour: "Black",
      sex: "mare",
      height: 16,
      breed: "Friesian cross",
      family: null,
      am: { description: "2 flakes orchard", supplements: "Omega oil", note: "" },
      pm: { description: "2 flakes orchard", supplements: "Omega oil", note: "Feed alone — bolts." },
    },
  ];

  const horseIds = [];
  for (const horse of HORSES) {
    const tagged = `${DEMO_TAG} ${horse.name}`;
    let { data: existing } = await supabase
      .from("horses")
      .select("id")
      .eq("name", tagged)
      .maybeSingle();

    if (!existing) {
      const { data, error } = await supabase
        .from("horses")
        .insert({
          name: tagged,
          barn_name: horse.name,
          colour: horse.colour,
          sex: horse.sex,
          height_hands: horse.height,
          breed: horse.breed,
          owner_family_id: horse.family ? (familyIdByName.get(horse.family) ?? null) : null,
          notes: "Demo horse, safe to delete.",
          active: true,
        })
        .select()
        .single();
      if (error) fail(`Could not create horse ${horse.name}`, error);
      existing = data;
    }
    horseIds.push({ id: existing.id, spec: horse });

    for (const meal of ["am", "pm"]) {
      const plan = horse[meal];
      if (!plan) continue;
      const { data: already } = await supabase
        .from("feed_plans")
        .select("id")
        .eq("horse_id", existing.id)
        .eq("meal", meal)
        .eq("active", true)
        .maybeSingle();
      if (already) continue;

      const { error } = await supabase.from("feed_plans").insert({
        horse_id: existing.id,
        meal,
        description: plan.description,
        supplements: plan.supplements,
        special_instructions: plan.note,
        active: true,
      });
      if (error) fail(`Could not create the ${meal} feed plan for ${horse.name}`, error);
    }
  }
  console.log(`  horses        ${horseIds.length} with feed charts`);

  // --- who rides what --------------------------------------------------------
  let assigned = 0;
  for (const [index, rider] of demoRiders.entries()) {
    const horse = horseIds[index % horseIds.length];
    const { data: already } = await supabase
      .from("horse_riders")
      .select("id")
      .eq("horse_id", horse.id)
      .eq("rider_id", rider)
      .maybeSingle();
    if (already) continue;
    const { error } = await supabase
      .from("horse_riders")
      .insert({ horse_id: horse.id, rider_id: rider });
    if (!error) assigned++;
  }
  console.log(`  horse_riders  ${assigned} assignments`);

  // --- care events, some overdue so the due-soon screen has teeth ------------
  // Due dates are spread across the CALENDAR WINDOW (this month and the next
  // few) rather than a year out, so the grid has something on it. Two are
  // deliberately overdue — the due-soon screen needs teeth, and an overdue
  // Coggins is exactly what a barn wants to see on a calendar.
  const CARE = [
    { type: "farrier", description: "Reset, front shoes", performed: -38, due: -4 },
    { type: "deworm", description: "Ivermectin", performed: -95, due: -12 },
    { type: "vaccine", description: "Spring 5-way booster", performed: -160, due: 6 },
    { type: "coggins", description: "Annual Coggins", performed: -320, due: 13 },
    { type: "dental", description: "Float", performed: -300, due: 21 },
    { type: "vet", description: "Lameness recheck", performed: -21, due: 34 },
  ];

  let careCount = 0;
  for (const [index, horse] of horseIds.entries()) {
    const care = CARE[index % CARE.length];
    const performed = isoDate(care.performed);
    const { data: already } = await supabase
      .from("care_events")
      .select("id")
      .eq("horse_id", horse.id)
      .eq("performed_at", performed)
      .maybeSingle();
    if (already) continue;

    const { error } = await supabase.from("care_events").insert({
      horse_id: horse.id,
      type: care.type,
      description: care.description,
      performed_at: performed,
      due_next: care.due === null ? null : isoDate(care.due),
    });
    if (!error) careCount++;
  }
  console.log(`  care_events   ${careCount} (2 overdue)`);

  // --- training logs ---------------------------------------------------------
  // Skipped silently until migration 0020 is applied — the demo seed should not
  // fail on a table that is deliberately still awaiting audit.
  const TRAINING = [
    { discipline: "flatwork", focus: "Shoulder-in both reins", minutes: 45, ago: 1, notes: "Softer left than last week." },
    { discipline: "jumping", focus: "Grid work, 2'6\"", minutes: 50, ago: 3, notes: "" },
    { discipline: "hacking", focus: "Hill work out back", minutes: 60, ago: 5, notes: "Good forward walk." },
    { discipline: "groundwork", focus: "Long-lining", minutes: 30, ago: 8, notes: "" },
    { discipline: "dressage", focus: "Training level test 3", minutes: 40, ago: 11, notes: "Trot lengthenings coming." },
    { discipline: "lunging", focus: "Side reins, 20m", minutes: 25, ago: 14, notes: "" },
    { discipline: "conditioning", focus: "Trot sets", minutes: 35, ago: 18, notes: "" },
  ];

  let trainingCount = 0;
  let trainingSkipped = false;
  for (const [index, horse] of horseIds.entries()) {
    // Two sessions per horse, offset so the timelines are not identical.
    for (const offset of [0, 1]) {
      const t = TRAINING[(index * 2 + offset) % TRAINING.length];
      const performed = isoDate(-t.ago - index);

      const { data: already, error: readError } = await supabase
        .from("training_logs")
        .select("id")
        .eq("horse_id", horse.id)
        .eq("performed_at", performed)
        .maybeSingle();

      if (readError && /schema cache|does not exist/i.test(readError.message)) {
        trainingSkipped = true;
        break;
      }
      if (already) continue;

      const { error } = await supabase.from("training_logs").insert({
        horse_id: horse.id,
        performed_at: performed,
        discipline: t.discipline,
        focus: t.focus,
        notes: t.notes,
        duration_min: t.minutes,
      });
      if (!error) trainingCount++;
    }
    if (trainingSkipped) break;
  }
  console.log(
    trainingSkipped
      ? `  training_logs skipped — migration 0020 not applied yet`
      : `  training_logs ${trainingCount}`,
  );

  // --- onboarding forms ------------------------------------------------------
  const FORM_TEMPLATES = [
    {
      name: `${DEMO_TAG} Liability waiver`,
      description: "Required before a rider's first lesson.",
      applies_to: "rider",
      required: true,
      schema: [
        { key: "guardian", label: "Parent or guardian name", type: "text", required: true },
        { key: "understood", label: "I have read and accept the risks", type: "checkbox", required: true },
      ],
    },
    {
      name: `${DEMO_TAG} Emergency contact`,
      description: "Who we call, and who can make decisions.",
      applies_to: "family",
      required: true,
      schema: [
        { key: "contact", label: "Emergency contact name", type: "text", required: true },
        { key: "phone", label: "Phone", type: "text", required: true },
        { key: "vet", label: "Preferred vet", type: "text" },
      ],
    },
    {
      name: `${DEMO_TAG} Photo permission`,
      description: "Whether we can post your rider's photo.",
      applies_to: "family",
      required: false,
      schema: [{ key: "allow", label: "Photos may be shared", type: "checkbox" }],
    },
  ];

  const templateIds = [];
  for (const template of FORM_TEMPLATES) {
    let { data: existing } = await supabase
      .from("form_templates")
      .select("id")
      .eq("name", template.name)
      .maybeSingle();
    if (!existing) {
      const { data, error } = await supabase
        .from("form_templates")
        .insert({ ...template, active: true })
        .select()
        .single();
      if (error) fail(`Could not create form template ${template.name}`, error);
      existing = data;
    }
    templateIds.push({ id: existing.id, appliesTo: template.applies_to });
  }

  // A realistic mix: some signed, some still owed, so both sides of the
  // dashboard have something in them.
  let submissions = 0;
  const demoFamilyIds = [...familyIdByName.values()];
  for (const [index, familyId] of demoFamilyIds.entries()) {
    for (const template of templateIds) {
      const { data: already } = await supabase
        .from("form_submissions")
        .select("id")
        .eq("template_id", template.id)
        .eq("family_id", familyId)
        .is("rider_id", null)
        .maybeSingle();
      if (already) continue;

      // Roughly two thirds signed.
      const signed = (index + template.id.charCodeAt(0)) % 3 !== 0;
      const { error } = await supabase.from("form_submissions").insert({
        template_id: template.id,
        family_id: familyId,
        rider_id: null,
        data: signed ? { guardian: "Demo Parent", contact: "Demo Parent", phone: "555-0142" } : {},
        signed_name: signed ? "Demo Parent" : null,
        signed_at: signed ? new Date().toISOString() : null,
        status: signed ? "complete" : "pending",
      });
      if (!error) submissions++;
    }
  }
  console.log(`  forms         ${templateIds.length} templates, ${submissions} submissions`);

  // --- demo staff -------------------------------------------------------------
  // Real auth users, because a profile cannot exist without one. Removed on
  // --clean from both sides.
  const STAFF = [
    { name: "Nora Whitlock", email: "demo.nora@example.com", flags: { manage_horses: true } },
    { name: "Cal Rivers", email: "demo.cal@example.com", flags: { manage_schedule: true } },
  ];

  let staffCreated = 0;
  for (const person of STAFF) {
    const tagged = `${DEMO_TAG} ${person.name}`;
    const { data: already } = await supabase
      .from("profiles")
      .select("id")
      .eq("full_name", tagged)
      .maybeSingle();
    if (already) continue;

    const { data: created, error: userError } = await supabase.auth.admin.createUser({
      email: person.email,
      password: `demo-${Math.random().toString(36).slice(2, 10)}`,
      email_confirm: true,
      user_metadata: { full_name: tagged },
    });
    if (userError) continue; // already exists from a previous run

    const { error } = await supabase.from("profiles").insert({
      user_id: created.user.id,
      role: "staff",
      full_name: tagged,
      phone: "555-0175",
      ...person.flags,
    });
    if (!error) staffCreated++;
  }
  console.log(`  staff         ${staffCreated} created`);

  // --- announcements ---------------------------------------------------------
  const ANNOUNCEMENTS = [
    {
      title: `${DEMO_TAG} Arena footing refreshed`,
      body_md:
        "The outdoor arena was dragged and watered this week. It's riding beautifully — come use it.",
      audience: "all",
      pinned: true,
    },
    {
      title: `${DEMO_TAG} Winter blanket check`,
      body_md: "Please make sure your horse's blankets are labelled before the cold snap.",
      audience: "all",
      pinned: false,
    },
    {
      title: `${DEMO_TAG} Staff: new feed order day`,
      body_md: "Feed orders now go in on Wednesdays. Let me know Tuesday if you're short.",
      audience: "staff",
      pinned: false,
    },
  ];

  for (const a of ANNOUNCEMENTS) {
    const { data: existing } = await supabase
      .from("announcements")
      .select("id")
      .eq("title", a.title)
      .maybeSingle();
    if (existing) continue;
    // notify=false: demo data should not fill everyone's bell.
    const { error } = await supabase
      .from("announcements")
      .insert({ ...a, notify: false, author: adminProfile.id });
    if (error) fail(`Could not create announcement ${a.title}`, error);
  }
  console.log(`  announcements ${ANNOUNCEMENTS.length}`);

  // --- barn events -----------------------------------------------------------
  // Spread across the calendar window so the month grid is populated. Times are
  // barn-local wall clock converted to an instant, the same way the app does it.
  // Titles must be UNIQUE: the dedupe below is by title, so two events called
  // the same thing silently collapse into one.
  const EVENTS = [
    { type: "farrier", title: "Farrier day — front shoes", days: 3, hour: 8, location: "Main barn", visibility: "all" },
    { type: "clinic", title: "Dressage clinic — Anne Fielding", days: 9, hour: 9, location: "Outdoor arena", visibility: "all" },
    { type: "vet", title: "Spring shots and Coggins pulls", days: 14, hour: 10, location: "Main barn", visibility: "all" },
    { type: "show", title: "Schooling show at Tryon", days: 19, hour: 7, location: "Tryon International", visibility: "all" },
    { type: "closure", title: "Barn closed — staff training", days: 24, hour: 0, location: "", visibility: "all" },
    { type: "other", title: "Tack room deep clean", days: 27, hour: 13, location: "Tack room", visibility: "staff" },
    { type: "farrier", title: "Farrier day — full set", days: 31, hour: 8, location: "Main barn", visibility: "all" },
    { type: "clinic", title: "Jumping clinic — grids", days: 38, hour: 9, location: "Outdoor arena", visibility: "all" },
  ];

  let eventCount = 0;
  for (const e of EVENTS) {
    const title = `${DEMO_TAG} ${e.title}`;
    const { data: existing } = await supabase
      .from("events")
      .select("id")
      .eq("title", title)
      .maybeSingle();
    if (existing) continue;

    // isoDate() gives the barn-local day; the hour is appended and the whole
    // thing read as an instant. Good enough for demo data — the app's own
    // barnLocalToUtc() is the real conversion for anything user-entered.
    const day = isoDate(e.days);
    const startAt = new Date(`${day}T${String(e.hour).padStart(2, "0")}:00:00-04:00`).toISOString();
    const endAt = new Date(new Date(startAt).getTime() + 2 * 3600 * 1000).toISOString();

    const { error } = await supabase.from("events").insert({
      type: e.type,
      title,
      description: "",
      start_at: startAt,
      end_at: e.hour === 0 ? null : endAt,
      location: e.location,
      visibility: e.visibility,
    });
    if (!error) eventCount++;
  }
  console.log(`  events        ${eventCount}`);


  // --- shows -----------------------------------------------------------------
  // Fixed calendar dates rather than offsets from today: these are real
  // fixtures on the 2026 calendar and David reviews them by name and date.
  const SHOWS = [
    {
      name: `${DEMO_TAG} Tryon International`,
      location: "Mill Spring, NC",
      start_date: "2026-08-22",
      end_date: "2026-08-24",
      description: "Three days at TIEC. Stalls booked Friday morning; haul-in from 7am.",
      pinned: true,
    },
    {
      name: `${DEMO_TAG} Stableview`,
      location: "Aiken, SC",
      start_date: "2026-09-05",
      end_date: "2026-09-07",
      description: "Entries close two weeks out. Let Belle know if you want a stall.",
      pinned: false,
    },
  ];

  const showIdByName = new Map();
  let showsSkipped = false;
  for (const show of SHOWS) {
    const { data: existing } = await supabase
      .from("shows")
      .select("id")
      .eq("name", show.name)
      .maybeSingle();
    if (existing) {
      showIdByName.set(show.name, existing.id);
      continue;
    }
    const { data, error } = await supabase.from("shows").insert(show).select("id").single();
    if (error) {
      // 0021 not applied on this database — say so rather than dying.
      if (/does not exist|schema cache/i.test(error.message)) {
        showsSkipped = true;
        break;
      }
      fail(`Could not create show ${show.name}`, error);
    }
    showIdByName.set(show.name, data.id);
  }

  if (showsSkipped) {
    console.log("  shows         skipped — migration 0021 not applied yet");
  } else {
    const tryon = showIdByName.get(`${DEMO_TAG} Tryon International`);
    const stableview = showIdByName.get(`${DEMO_TAG} Stableview`);

    // Ride times are barn-local wall clock turned into an instant, the same way
    // the events above are built. Stableview has none on purpose: it is the
    // "entries open" case the next-up list has to render.
    const at = (day, hour, minute) =>
      new Date(
        `${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00-04:00`,
      ).toISOString();

    const ENTRIES = [
      { show: tryon, rider: 0, horse: 0, classes: "Training Level Test 2 & 3", ride_time: at("2026-08-22", 8, 40) },
      { show: tryon, rider: 2, horse: 1, classes: "First Level Test 1", ride_time: at("2026-08-22", 9, 15) },
      { show: tryon, rider: 3, horse: 2, classes: "Training Level Test 2", ride_time: at("2026-08-23", 10, 5) },
      { show: tryon, rider: 5, horse: 3, classes: "Second Level Test 1", ride_time: at("2026-08-23", 13, 30) },
      { show: stableview, rider: 4, horse: 4, classes: "Intro A & B", ride_time: null },
      { show: stableview, rider: 6, horse: 0, classes: "First Level Test 2", ride_time: null },
    ];

    // Pre-check then insert, NOT upsert. The uniqueness on this table is two
    // PARTIAL indexes (horse_id null / not null), and ON CONFLICT cannot infer
    // a partial index from a column list — it fails with 42P10. Re-running is
    // still safe; the check is what makes it so.
    let entryCount = 0;
    for (const e of ENTRIES) {
      if (!e.show || !demoRiders[e.rider]) continue;
      const horse = horseIds[e.horse % horseIds.length];
      const riderId = demoRiders[e.rider];

      const { data: already } = await supabase
        .from("show_entries")
        .select("id")
        .eq("show_id", e.show)
        .eq("rider_id", riderId)
        .maybeSingle();
      if (already) continue;

      const { error } = await supabase.from("show_entries").insert({
        show_id: e.show,
        rider_id: riderId,
        horse_id: horse?.id ?? null,
        classes: e.classes,
        ride_time: e.ride_time,
      });
      // Loud, not silent. A swallowed error here is how this seeded two shows
      // and zero riders on the first run and still printed a success line.
      if (error) fail(`Could not create show entry for rider ${riderId}`, error);
      entryCount++;
    }

    // Results on Tryon only. One rider is deliberately unplaced — withdrawn is
    // a real outcome, and the detail screen has a branch for it that would
    // otherwise never be exercised.
    const RESULTS = [
      { rider: 3, placing: 1, score: 71.2, class: "Training Level Test 2" },
      { rider: 0, placing: 2, score: 68.75, class: "Training Level Test 3" },
      { rider: 2, placing: 5, score: 64.1, class: "First Level Test 1" },
      { rider: 5, placing: null, score: null, class: "Second Level Test 1 — withdrawn" },
    ];

    let resultCount = 0;
    if (tryon) {
      for (const r of RESULTS) {
        if (!demoRiders[r.rider]) continue;
        const { error } = await supabase.from("show_results").upsert(
          {
            show_id: tryon,
            rider_id: demoRiders[r.rider],
            placing: r.placing,
            score: r.score,
            class: r.class,
          },
          { onConflict: "show_id,rider_id,class", ignoreDuplicates: true },
        );
        if (error) fail(`Could not create show result for rider ${demoRiders[r.rider]}`, error);
        resultCount++;
      }
    }

    console.log(
      `  shows         ${showIdByName.size} with ${entryCount} entries, ${resultCount} results`,
    );
  }


  // --- barn ops (0022) --------------------------------------------------------
  // Enough to make the five Barn screens read as lived-in: something below its
  // reorder line, a trough nobody has touched, a horse with no plan.
  //
  // Written through the service role, so the insert guards see auth.uid() as
  // null and return early — requested_by and raised_by stay null, which is
  // correct for rows nobody actually typed.
  let barnOpsSkipped = false;

  const SUPPLIES = [
    // scope=barn. One of these is deliberately at its threshold so the
    // "running low" flag has something to catch.
    { name: `${DEMO_TAG} Shavings`, category: "Bedding", scope: "barn", quantity: 4, unit: "bales", reorder_threshold: 6, status: "needed", notes: "Down to the last pallet." },
    { name: `${DEMO_TAG} Timothy hay`, category: "Forage", scope: "barn", quantity: 40, unit: "bales", reorder_threshold: 15, status: "received", notes: "" },
    { name: `${DEMO_TAG} Fly spray`, category: "Grooming", scope: "barn", quantity: 2, unit: "bottles", reorder_threshold: 3, status: "ordered", notes: "Ordered Tuesday." },
    { name: `${DEMO_TAG} Shavings fork`, category: "Tools", scope: "barn", quantity: null, unit: "", reorder_threshold: null, status: "needed", notes: "The blue one snapped." },
  ];

  const BOARDER_SUPPLIES = [
    { name: `${DEMO_TAG} Senior feed`, category: "Feed", quantity: 1, unit: "bag", notes: "Down to the last scoop." },
    { name: `${DEMO_TAG} Joint supplement`, category: "Supplements", quantity: null, unit: "", notes: "Two weeks left in the tub." },
  ];

  let supplyCount = 0;
  for (const item of SUPPLIES) {
    const { data: existing } = await supabase
      .from("supply_items")
      .select("id")
      .eq("name", item.name)
      .maybeSingle();
    if (existing) continue;
    const { error } = await supabase.from("supply_items").insert(item);
    if (error) {
      if (/does not exist|schema cache/i.test(error.message)) { barnOpsSkipped = true; break; }
      fail(`Could not create supply item ${item.name}`, error);
    }
    supplyCount++;
  }

  if (barnOpsSkipped) {
    console.log("  barn ops      skipped — migration 0022 not applied yet");
  } else {
    // Boarder items hang off a real demo family, and optionally their horse.
    //
    // EXCEPT THE FIRST ONE, which is deliberately addressed to a family that
    // has an actual PARENT LOGIN. The demo families have no auth users, so a
    // boarder item pointed at one is correct but invisible: enqueue finds no
    // recipient and nothing ever arrives to look at. Reviewing the feature
    // end to end needs at least one item somebody can actually sign in and
    // see, so the first is aimed at whichever family really has a parent.
    const demoFamilyId = familyIdByName.get(`${DEMO_TAG} Whitfield`) ?? null;

    const { data: realParent } = await supabase
      .from("profiles")
      .select("family_id")
      .eq("role", "parent")
      .not("family_id", "is", null)
      .limit(1)
      .maybeSingle();
    const notifiableFamilyId = realParent?.family_id ?? demoFamilyId;
    const boarderFamilyId = demoFamilyId;
    for (const [index, item] of BOARDER_SUPPLIES.entries()) {
      if (!boarderFamilyId) break;
      const { data: existing } = await supabase
        .from("supply_items")
        .select("id")
        .eq("name", item.name)
        .maybeSingle();
      if (existing) continue;
      const horse = horseIds[index % horseIds.length];
      const { error } = await supabase.from("supply_items").insert({
        ...item,
        scope: "boarder",
        status: "needed",
        reorder_threshold: null,
        family_id: index === 0 ? notifiableFamilyId : boarderFamilyId,
        // Only attach a horse when the item stays with a demo family — the
        // fixture family does not own the demo horses, and a horse from
        // another household on their row would read as a mistake.
        horse_id: index === 0 ? null : (horse?.id ?? null),
      });
      if (error) fail(`Could not create boarder supply ${item.name}`, error);
      supplyCount++;
    }

    // --- water sources. One has never been checked, which counts as overdue.
    const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const WATER = [
      { name: `${DEMO_TAG} Big field trough`, location: "North pasture", last_checked_at: daysAgo(4), reminder_interval_days: 2, notes: "Float sticks in the cold." },
      { name: `${DEMO_TAG} Barn aisle buckets`, location: "Main barn", last_checked_at: daysAgo(0), reminder_interval_days: 1, notes: "" },
      { name: `${DEMO_TAG} Back paddock tub`, location: "Back paddock", last_checked_at: null, reminder_interval_days: 3, notes: "New tub, not on the round yet." },
    ];

    let waterCount = 0;
    for (const source of WATER) {
      const { data: existing } = await supabase
        .from("water_sources")
        .select("id")
        .eq("name", source.name)
        .maybeSingle();
      if (existing) continue;
      const { error } = await supabase.from("water_sources").insert(source);
      if (error) fail(`Could not create water source ${source.name}`, error);
      waterCount++;
    }

    // --- blanket and turnout plans on the first two horses only, so the
    // "no plan yet" half of both boards has something in it too.
    let planCount = 0;
    const BLANKETS = [
      {
        blanket_rules: [
          { min_f: null, max_f: 35, layer: "Heavy blanket" },
          { min_f: 35, max_f: 50, layer: "Medium blanket" },
          { min_f: 50, max_f: null, layer: "Nothing" },
        ],
        fly_mask: true, fly_sheet: false, fly_spray: true,
        notes: "Rubs at the shoulder — check under the blanket.",
      },
      {
        blanket_rules: [
          { min_f: null, max_f: 40, layer: "Medium blanket" },
          { min_f: 40, max_f: null, layer: "Sheet only if wet" },
        ],
        fly_mask: true, fly_sheet: true, fly_spray: false,
        notes: "",
      },
    ];
    const TURNOUTS = [
      { paddock: "North pasture", turnout_group: "Geldings", pattern: "daily", notes: "" },
      { paddock: "Small paddock", turnout_group: "On his own", pattern: "am", notes: "Comes in before the afternoon heat." },
    ];

    for (const [index, plan] of BLANKETS.entries()) {
      const horse = horseIds[index];
      if (!horse) break;
      const { error } = await supabase
        .from("blanket_plans")
        .upsert({ horse_id: horse.id, ...plan }, { onConflict: "horse_id" });
      if (error) fail("Could not create a blanket plan", error);
      planCount++;
    }
    for (const [index, plan] of TURNOUTS.entries()) {
      const horse = horseIds[index];
      if (!horse) break;
      const { error } = await supabase
        .from("turnout_plans")
        .upsert({ horse_id: horse.id, ...plan }, { onConflict: "horse_id" });
      if (error) fail("Could not create a turnout plan", error);
      planCount++;
    }

    // --- maintenance. One urgent and open, one already being worked on.
    const MAINTENANCE = [
      { title: `${DEMO_TAG} Arena gate latch broken`, description: "Latch does not catch — gate swings open in the wind.", priority: "high", status: "open" },
      { title: `${DEMO_TAG} Wash stall light out`, description: "Bulb or ballast, not sure which.", priority: "normal", status: "in_progress" },
    ];

    let maintCount = 0;
    for (const request of MAINTENANCE) {
      const { data: existing } = await supabase
        .from("maintenance_requests")
        .select("id")
        .eq("title", request.title)
        .maybeSingle();
      if (existing) continue;
      // status is pinned to 'open' by the guard for a signed-in caller; the
      // service role skips the guard, so the in-progress one lands as written.
      const { error } = await supabase.from("maintenance_requests").insert(request);
      if (error) fail(`Could not create maintenance request ${request.title}`, error);
      maintCount++;
    }

    // Send the notices the app would have sent. The server action does this
    // on insert; the seed writes rows directly, so without this the boarder
    // items exist and the bell stays empty. Idempotent, so re-seeding cannot
    // double-notify.
    const { data: notified, error: notifyError } = await supabase.rpc(
      "enqueue_boarder_supply_notices",
    );
    if (notifyError) {
      console.log(`  barn ops      notices not sent — ${notifyError.message}`);
    }

    console.log(
      `  barn ops      ${supplyCount} supplies, ${waterCount} troughs, ${planCount} plans, ${maintCount} requests, ${notified ?? 0} notices`,
    );
  }

  // --- tasks -----------------------------------------------------------------
  const TASK_TEMPLATES = [
    { title: `${DEMO_TAG} Morning feed`, recurrence: "daily", weekday: null },
    { title: `${DEMO_TAG} Turn out geldings`, recurrence: "daily", weekday: null },
    { title: `${DEMO_TAG} Scrub water troughs`, recurrence: "weekly", weekday: 3 },
    { title: `${DEMO_TAG} Sweep the aisle`, recurrence: "weekday", weekday: null },
  ];

  for (const t of TASK_TEMPLATES) {
    const { data: existing } = await supabase
      .from("task_templates")
      .select("id")
      .eq("title", t.title)
      .maybeSingle();
    if (existing) continue;
    const { error } = await supabase
      .from("task_templates")
      .insert({ ...t, description: "", default_assignee: staffId, active: true });
    if (error) fail(`Could not create task template ${t.title}`, error);
  }

  // Today's tasks, a couple already done so the screen isn't a wall of open work.
  const today = isoDate(0);
  const { data: demoTemplates } = await supabase
    .from("task_templates")
    .select("id, title")
    .like("title", `${DEMO_TAG}%`);

  let doneCount = 0;
  for (const [index, template] of (demoTemplates ?? []).entries()) {
    const { data: existing } = await supabase
      .from("tasks")
      .select("id")
      .eq("template_id", template.id)
      .eq("date", today)
      .maybeSingle();
    if (existing) continue;

    const done = index < 2;
    if (done) doneCount++;
    const { error } = await supabase.from("tasks").insert({
      template_id: template.id,
      title: template.title,
      description: "",
      date: today,
      assignee: staffId,
      status: done ? "done" : "open",
      completed_at: done ? new Date().toISOString() : null,
      completed_by: done ? staffId : null,
    });
    if (error) fail(`Could not create task ${template.title}`, error);
  }
  console.log(`  tasks         ${demoTemplates?.length ?? 0} templates, today's generated (${doneCount} done)`);

  // --- lessons ---------------------------------------------------------------
  // Six weeks of instances, tagged in `notes` so teardown can find them.
  const SLOTS = [
    { weekday: 1, start: "16:00:00", type: "private", seats: 1, level: "Training" },
    { weekday: 2, start: "17:00:00", type: "group", seats: 4, level: "Intro" },
    { weekday: 4, start: "16:00:00", type: "private", seats: 1, level: "First" },
    { weekday: 6, start: "10:00:00", type: "group", seats: 4, level: "Training" },
  ];

  const instanceIds = [];
  // 45 days, so the month grid and the next month both have lessons on them.
  for (let offset = 0; offset < 45; offset++) {
    const date = isoDate(offset);
    const isoDow = ((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
    for (const slot of SLOTS) {
      if (slot.weekday !== isoDow) continue;

      const { data: existing } = await supabase
        .from("lesson_instances")
        .select("id")
        .eq("date", date)
        .eq("start_time", slot.start)
        .like("notes", `${DEMO_TAG}%`)
        .maybeSingle();
      if (existing) {
        instanceIds.push(existing.id);
        continue;
      }

      const { data, error } = await supabase
        .from("lesson_instances")
        .insert({
          template_id: null,
          date,
          start_time: slot.start,
          duration_min: slot.type === "private" ? 45 : 60,
          type: slot.type,
          instructor_id: adminProfile.id,
          status: "scheduled",
          level_id: levelByName.get(slot.level) ?? null,
          max_riders: slot.seats,
          notes: `${DEMO_TAG} sample lesson`,
        })
        .select()
        .single();
      if (error) fail("Could not create a demo lesson", error);
      instanceIds.push(data.id);
    }
  }

  // Book riders into most of them, leaving one seat free for the offer below.
  let booked = 0;
  for (const [index, instanceId] of instanceIds.entries()) {
    const rider = demoRiders[index % demoRiders.length];
    const { data: existing } = await supabase
      .from("lesson_riders")
      .select("id")
      .eq("instance_id", instanceId)
      .eq("rider_id", rider)
      .maybeSingle();
    if (existing) continue;
    const { error } = await supabase
      .from("lesson_riders")
      .insert({ instance_id: instanceId, rider_id: rider, status: "booked" });
    if (!error) booked++;
  }
  console.log(`  lessons       ${instanceIds.length} instances, ${booked} riders booked`);

  // One open backfill offer, so the parent view has something live in it.
  if (instanceIds.length > 0) {
    const target = instanceIds[instanceIds.length - 1];
    // Free the seat first, so the offer is genuinely fillable.
    await supabase.from("lesson_riders").delete().eq("instance_id", target);

    const candidate = demoRiders[0];
    const { data: existing } = await supabase
      .from("backfill_offers")
      .select("id")
      .eq("instance_id", target)
      .eq("rider_id", candidate)
      .maybeSingle();

    if (!existing) {
      const { error } = await supabase.from("backfill_offers").insert({
        instance_id: target,
        rider_id: candidate,
        offered_by: adminProfile.id,
        status: "sent",
      });
      if (error) fail("Could not create the demo backfill offer", error);
    }
    console.log(`  backfill      1 open offer`);
  }

  console.log(`\n✓ Demo data seeded. Everything is prefixed "${DEMO_TAG}".`);
  console.log(`  Remove it with:  npm run demo:seed -- --clean`);
  console.log(`  Fixture users and the policy suite are untouched.`);
}

main().catch((error) => fail("Demo seed failed", error));
