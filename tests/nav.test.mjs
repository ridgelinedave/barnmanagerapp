#!/usr/bin/env node
/**
 * Navigation and the gate — the sidebar can only offer what the gate allows.
 *
 * The desktop sidebar has no five-destination limit, which is exactly what
 * makes it dangerous: a long list is easy to get wrong in two directions.
 *   A DEAD LINK — a destination shown to a role the gate refuses. The row is
 *     there, it is tapped, and the screen bounces to Home.
 *   AN UNREACHABLE SCREEN — a destination the gate allows but nothing links
 *     to. This happened for real once: removing the Manage tab would have cut
 *     admin off from all of /manage/*, because the gate was inferred from the
 *     tab list (see ROLE_PATHS in lib/nav.ts).
 *
 * This proves, for every role, under every feature-flag state that matters:
 *   1. every link the sidebar renders is accepted by roleCanAccess;
 *   2. no destination is rendered for a role the gate denies;
 *   3. no registry entry names a role the gate would refuse (so the filter is
 *      a guard, not the thing quietly hiding a mistake);
 *   4. every href points at a page that exists;
 *   5. every /manage screen is reachable from the admin sidebar;
 *   6. exactly one link is current on any page, and it is the right one.
 *
 * No database, no network. Imports lib/nav.ts directly, which is why that
 * module has type-only imports.
 *
 * Run:  npm run test:nav
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BARN_GROUPS,
  LESSONS_GROUP,
  SETTINGS_ADMIN_GROUP,
  SETTINGS_YOURS_GROUP,
  TABS_BY_ROLE,
  currentHref,
  pathOf,
  roleCanAccess,
  sidebarFor,
  visibleEntries,
} from "../lib/nav.ts";

let passed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const ROLES = ["parent", "staff", "admin"];
const APP = new URL("../app/(app)/", import.meta.url);

/** Every flag on (the widest sidebar) and every flag off (the narrowest). */
const FLAG_STATES = [
  ["all flags on", () => true],
  ["all flags off", () => false],
];

const REGISTRY = [...BARN_GROUPS, LESSONS_GROUP, SETTINGS_ADMIN_GROUP, SETTINGS_YOURS_GROUP].flatMap(
  (group) => group.entries,
);

const sidebarHrefs = (model) => [
  ...model.sections.flatMap((section) => section.links.map((link) => link.href)),
  ...model.footer.map((link) => link.href),
];

/** True when app/(app)/<path>/page.tsx exists. Dynamic segments are not linked. */
function pageExists(path) {
  const dir = join(APP.pathname.replace(/^\/([A-Za-z]:)/, "$1"), ...path.split("/").filter(Boolean));
  return existsSync(join(dir, "page.tsx"));
}

for (const [label, isEnabled] of FLAG_STATES) {
  console.log(`\nwhat the sidebar renders is what the gate allows — ${label}\n`);

  for (const role of ROLES) {
    const hrefs = sidebarHrefs(sidebarFor(role, isEnabled));

    // Positive control: the sidebar is not vacuously empty, or every
    // "accepted by the gate" below would pass for nothing.
    check(`${role}: the sidebar renders links at all`, hrefs.length > 0, `got ${hrefs.length}`);

    const refused = hrefs.filter((href) => !roleCanAccess(role, pathOf(href)));
    check(
      `${role}: every rendered link is accepted by roleCanAccess (${hrefs.length} links)`,
      refused.length === 0,
      refused.join(", "),
    );

    check(
      `${role}: no link is rendered twice`,
      new Set(hrefs).size === hrefs.length,
      hrefs.filter((h, i) => hrefs.indexOf(h) !== i).join(", "),
    );

    // The deny half, checked against the REGISTRY rather than the output: a
    // destination the gate refuses this role must be absent from the output.
    const denied = REGISTRY.filter((entry) => !roleCanAccess(role, pathOf(entry.href)));
    const leaked = denied.filter((entry) => hrefs.includes(entry.href));
    check(
      `${role}: none of the ${denied.length} destinations the gate denies is rendered`,
      leaked.length === 0,
      leaked.map((entry) => entry.href).join(", "),
    );
  }
}

console.log("\nthe registry never names a role the gate would refuse\n");
for (const entry of REGISTRY) {
  const wrong = entry.roles.filter((role) => !roleCanAccess(role, pathOf(entry.href)));
  check(
    `${entry.href} (${entry.title}) — shown to ${entry.roles.join(", ")}`,
    wrong.length === 0,
    `gate refuses ${wrong.join(", ")}`,
  );
}
for (const role of ROLES) {
  for (const tab of TABS_BY_ROLE[role]) {
    check(`${role}: tab ${tab.href} is accepted by the gate`, roleCanAccess(role, tab.href));
  }
}

console.log("\nevery link points at a page that exists\n");
{
  const everyHref = new Set([
    ...REGISTRY.map((entry) => pathOf(entry.href)),
    ...ROLES.flatMap((role) => sidebarHrefs(sidebarFor(role, () => true)).map(pathOf)),
  ]);
  for (const path of [...everyHref].sort()) {
    check(`${path} has a page.tsx`, pageExists(path));
  }
}

console.log("\nevery management screen is one click from the admin sidebar\n");
{
  const admin = new Set(sidebarHrefs(sidebarFor("admin", () => true)));
  const manageDir = join(APP.pathname.replace(/^\/([A-Za-z]:)/, "$1"), "manage");
  // A page that only redirects is an old address, not a screen — it has no
  // sidebar row of its own (e.g. /manage/lesson-templates → /lessons).
  const isRedirectOnly = (file) => {
    const source = readFileSync(file, "utf8");
    return /\bredirect\(/.test(source) && !/<TabPage\b/.test(source);
  };
  const screens = readdirSync(manageDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(manageDir, d.name, "page.tsx")))
    .filter((d) => !isRedirectOnly(join(manageDir, d.name, "page.tsx")))
    .map((d) => `/manage/${d.name}`);

  check("control: there are /manage screens to look for", screens.length > 0, `found ${screens.length}`);
  for (const screen of screens) {
    check(`${screen} is in the admin sidebar`, admin.has(screen));
  }

  // THE STAFF BOUNDARY, at the gate (2026-10-20): a client (role 'parent')
  // and a boarder (the same login) are refused every /manage screen, and
  // staff are too. Positive control first: admin is admitted to each.
  for (const screen of screens) {
    check(`control: admin is admitted to ${screen}`, roleCanAccess("admin", screen));
    check(`client is refused ${screen}`, !roleCanAccess("parent", screen));
    check(`staff is refused ${screen}`, !roleCanAccess("staff", screen));
  }
  for (const path of ["/tasks", "/clock"]) {
    check(`control: staff is admitted to ${path}`, roleCanAccess("staff", path));
    check(`client is refused ${path}`, !roleCanAccess("parent", path));
  }

  // And the other direction: nobody else is offered a management screen.
  for (const role of ["parent", "staff"]) {
    const manage = sidebarHrefs(sidebarFor(role, () => true)).filter((h) => h.startsWith("/manage"));
    check(`${role} is offered no /manage screen`, manage.length === 0, manage.join(", "));
  }
}

console.log("\nevery page guards on the route it lives at\n");
{
  // The gap the feed board fell through: /tasks/feed guarded itself with
  // requireTab("/tasks"). Every link to it was accepted by the gate, so every
  // check above passed — but /tasks is staff-only, so the page bounced admin
  // to Home. A page's own guard must admit exactly the roles the gate admits
  // for the route the page is served at, no more and no fewer.
  const root = APP.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const pages = [];
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else if (d.name === "page.tsx") pages.push(full);
    }
  };
  walk(root);

  /** app/(app)/tasks/feed/[horseId]/page.tsx → /tasks/feed/x */
  const routeOf = (file) =>
    "/" +
    file
      .slice(root.length)
      .split(/[\\/]/)
      .filter((seg) => seg && seg !== "page.tsx" && !/^\(.*\)$/.test(seg))
      .map((seg) => (/^\[.*\]$/.test(seg) ? "x" : seg))
      .join("/");

  const guarded = pages
    .map((file) => {
      const calls = [...readFileSync(file, "utf8").matchAll(/requireTab\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]);
      return { file, route: routeOf(file), calls };
    })
    .filter((page) => page.calls.length > 0);

  // Positive control: the walk found guarded pages, including the one that broke.
  check("control: guarded pages were found", guarded.length > 10, `found ${guarded.length}`);
  check(
    "control: the feed board is among them",
    guarded.some((page) => page.route === "/tasks/feed"),
  );

  for (const page of guarded) {
    for (const prefix of page.calls) {
      const mismatched = ROLES.filter(
        (role) => roleCanAccess(role, prefix) !== roleCanAccess(role, page.route),
      );
      check(
        `${page.route} guards with requireTab("${prefix}")`,
        mismatched.length === 0,
        mismatched
          .map((role) => `${role}: route ${roleCanAccess(role, page.route) ? "allows" : "denies"}, guard ${roleCanAccess(role, prefix) ? "allows" : "denies"}`)
          .join("; "),
      );
    }
  }
}

console.log("\nexactly one link is current, and it is the right one\n");
for (const role of ROLES) {
  const hrefs = sidebarHrefs(sidebarFor(role, () => true));
  const wrong = hrefs.filter((href) => currentHref(hrefs, pathOf(href)) !== href);
  check(`${role}: on each of its ${hrefs.length} pages, that page's own link is current`, wrong.length === 0, wrong.join(", "));
}
{
  const admin = sidebarHrefs(sidebarFor("admin", () => true));
  for (const [path, want] of [
    ["/manage/horses/abc-123", "/manage/horses"],
    ["/barn/water", "/barn/water"],
    ["/barn", "/barn"],
    ["/more", "/more"],
    ["/manage/announcements/new", "/manage/announcements"],
    ["/notifications", null],
  ]) {
    check(`admin on ${path} → ${want ?? "nothing"} is current`, currentHref(admin, path) === want, `got ${currentHref(admin, path)}`);
  }
}

console.log("\nhorse screens follow the horse (2026-12-02)\n");
{
  const HORSE_SCREENS = ["/more/horses", "/barn/blanketing", "/barn/turnout"];
  const on = () => true;
  const client = (ownsHorse) => sidebarHrefs(sidebarFor("parent", on, undefined, { ownsHorse }));
  // Positive control first: the rows exist and a client who owns a horse gets them.
  for (const href of HORSE_SCREENS) {
    check(`control: a client who owns a horse is shown ${href}`, client(true).includes(href));
  }
  for (const href of HORSE_SCREENS) {
    check(`a client whose family owns no horse is NOT shown ${href}`, !client(false).includes(href));
  }
  const landing = [...BARN_GROUPS, SETTINGS_YOURS_GROUP].flatMap((g) => visibleEntries(g, "parent", on, { ownsHorse: false }));
  check(
    "…nor on the Barn and More landing pages (My horses, Blanketing, Turnout, Your horses)",
    !landing.some((e) => HORSE_SCREENS.includes(e.href)),
    landing.map((e) => e.title).join(", "),
  );
  check("…and Supplies, which is not a horse screen, stays", landing.some((e) => e.href === "/barn/supplies"));
  for (const role of ["staff", "admin"]) {
    const hrefs = sidebarHrefs(sidebarFor(role, on, undefined, { ownsHorse: false }));
    check(`${role} keep Blanketing and Turnout whatever the flag says`, hrefs.includes("/barn/blanketing") && hrefs.includes("/barn/turnout"));
  }
}

console.log("\none horse list per role (2026-12-06)\n");
{
  const on = () => true;
  const admin = sidebarHrefs(sidebarFor("admin", on));
  const staff = sidebarHrefs(sidebarFor("staff", on));
  // Positive controls: the admin's own list is there, and staff keep the directory.
  check("control: the admin is shown Horses (/manage/horses)", admin.includes("/manage/horses"));
  check("control: staff are shown the Horse directory", staff.includes("/more/horses"));
  check("the admin is NOT shown the Horse directory as well", !admin.includes("/more/horses"));
  const rows = visibleEntries(SETTINGS_YOURS_GROUP, "admin", on);
  check("…nor on the admin's More landing page", !rows.some((e) => e.href === "/more/horses"), rows.map((e) => e.title).join(", "));
  // The redirect that replaces the row exists, in both directory pages.
  for (const file of ["app/(app)/more/horses/page.tsx", "app/(app)/more/horses/[id]/page.tsx"]) {
    const src = readFileSync(file, "utf8");
    check(`${file} sends an admin to /manage/horses`, /role === "admin"\) redirect\(`?["'`]?\/manage\/horses/.test(src));
  }
}

console.log("\nthe handbook in prep mode (2026-12-02)\n");
{
  const prepOnly = (flag) => flag === "studentPaperworkPrep";
  check("prep mode: the admin is shown the handbook", sidebarHrefs(sidebarFor("admin", prepOnly)).includes("/more/handbook"));
  for (const role of ["staff", "parent"]) {
    check(`prep mode: ${role} is NOT shown the handbook`, !sidebarHrefs(sidebarFor(role, prepOnly)).includes("/more/handbook"));
  }
  const full = (flag) => flag === "studentPaperwork" || flag === "studentPaperworkPrep";
  for (const role of ROLES) {
    check(`full feature: ${role} is shown the handbook`, sidebarHrefs(sidebarFor(role, full)).includes("/more/handbook"));
  }
}

console.log("\nstaff open Lessons on today (2026-12-02)\n");
{
  const first = visibleEntries(LESSONS_GROUP, "staff", () => true)[0];
  check("staff's first Lessons segment is Today (/lessons/today), not Shows", first?.href === "/lessons/today", first?.href);
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error("\nFailures:");
  for (const f of failures) console.error(`  - ${f.name}${f.detail ? ` (${f.detail})` : ""}`);
  process.exit(1);
}
console.log("The sidebar and the gate agree for every role.");
