/**
 * Clickable table rows, proven in WEBKIT (Safari's engine), not Chromium.
 *
 * The bug this guards (2026-12-02): a row was `<tr class="relative">` with the
 * name link's ::after stretched over it (`absolute inset-0`). WebKit does not
 * make a table row a containing block, so every row's overlay covered the
 * whole table and Safari opened the LAST row wherever you clicked. Chromium
 * never showed it — hence WebKit here.
 *
 * For every table with row links: click the first, a middle and the last row
 * — on a cell that is NOT the link, and once on the link itself — and assert
 * each opens ITS OWN record. Then that each row is still exactly one link
 * (keyboard and screen readers), and that nothing in the table is positioned.
 *
 * Needs the app running (`npm run build && npm run start`, or `npm run dev`)
 * and the fixture admin from `npm run db:seed`:
 *   TABLES_BASE_URL=http://localhost:3000 npm run test:tables
 * The static half (`npm run check:tables`, in verify) runs without a server.
 */
import { readFileSync } from "node:fs";
import { webkit } from "playwright";

const BASE = (process.env.TABLES_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const fx = JSON.parse(readFileSync(new URL("../supabase/seed/seed-output.json", import.meta.url), "utf8"));

/** Every screen whose DataTable rows carry an href. Add a screen here when you give a table row links. */
const TABLES = [
  { path: "/manage/horses", opens: /^\/manage\/horses\/[0-9a-f-]{36}$/ },
  // A row here is a due EVENT, and it opens the horse: two events on one horse
  // are two rows with the same link. That is right, not a bug.
  { path: "/manage/care", opens: /^\/manage\/horses\/[0-9a-f-]{36}$/, repeats: true },
];

let passed = 0;
const failed = [];
const skipped = [];
// A skip is NOT a pass (CLAUDE.md): it is counted and reported, and the run
// exits non-zero, so an empty table can never be mistaken for a proven one.
const skip = (name, reason) => {
  skipped.push(name);
  console.log(`  - SKIP ${name} — ${reason}`);
};
const check = (name, ok, detail = "") => {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed.push(name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const browser = await webkit.launch();
try {
  console.log(`WebKit ${browser.version()} against ${BASE}`);
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(`${BASE}/sign-in`, { waitUntil: "networkidle" });
  // WebKit under `next dev` drops what is typed before React hydrates the form
  // (the sign-in then fails with "missing email or phone"). Wait for React's
  // props on the submit button before filling anything.
  await page.waitForFunction(
    () => {
      const b = document.querySelector('button[type="submit"]');
      return Boolean(b && Object.keys(b).some((k) => k.startsWith("__reactProps")));
    },
    null,
    { timeout: 60000 },
  );
  await page.fill("#email", fx.users.admin.email);
  await page.fill("#password", fx.password);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith("/sign-in"), { timeout: 30000 });

  for (const table of TABLES) {
    console.log(`\n— ${table.path} —`);
    await page.goto(`${BASE}${table.path}`, { waitUntil: "networkidle" });
    // A linked row is one whose first cell holds a link — found the same way
    // whatever mechanism makes the row clickable.
    const ROW = "table tbody tr:has(> td:first-child a[href])";
    const rows = page.locator(ROW);
    const count = await rows.count();
    const hrefs = [];
    for (let i = 0; i < count; i++) hrefs.push(await rows.nth(i).locator("td").first().locator("a[href]").getAttribute("href"));

    // Positive control: the rows exist, are distinct, and are reachable.
    if (count === 0) {
      skip(table.path, "no linked rows on screen to click — give it data and run again");
      continue;
    }
    if (table.repeats) {
      // The control the click checks need: some row other than the last opens a
      // different record from the last, or "opened its own record" could not be
      // told apart from the Safari bug ("every row opened the LAST record").
      check(
        `${table.path}: rows link to their records, and not every row to the last one (${count} rows, ${new Set(hrefs).size} records)`,
        hrefs.every((h) => table.opens.test(h)) && hrefs.slice(0, -1).some((h) => h !== hrefs[count - 1]),
        JSON.stringify(hrefs),
      );
    } else {
      check(`${table.path}: every row links to a different record (${count} rows)`, new Set(hrefs).size === count && hrefs.every((h) => table.opens.test(h)), JSON.stringify(hrefs));
    }
    if (count < 3) skip(`${table.path}: first, middle AND last`, `only ${count} row(s); testing those`);

    // One link per row, and it is the row's own.
    const links = await page.evaluate((sel) =>
      [...document.querySelectorAll(sel)].map((tr) => ({
        row: tr.querySelector("td:first-child a[href]").getAttribute("href"),
        links: [...tr.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")),
        focusable: tr.querySelectorAll("a[href], button, input, select, textarea, [tabindex]:not([tabindex='-1'])").length,
      })),
      ROW,
    );
    check(`${table.path}: each row is exactly one link, to its own record, and one tab stop`, links.every((r) => r.links.length === 1 && r.links[0] === r.row && r.focusable === 1), JSON.stringify(links.filter((r) => r.links.length !== 1 || r.links[0] !== r.row || r.focusable !== 1)));

    // Nothing positioned: no relative row, no stretched ::after/::before.
    const positioned = await page.evaluate(() => {
      const out = [];
      for (const tr of document.querySelectorAll("table tr")) {
        if (getComputedStyle(tr).position !== "static") out.push(`tr ${getComputedStyle(tr).position}`);
        for (const el of tr.querySelectorAll("*")) {
          for (const pseudo of ["::after", "::before"]) {
            if (getComputedStyle(el, pseudo).position === "absolute") out.push(`${el.tagName}${pseudo}`);
          }
        }
      }
      return out;
    });
    check(`${table.path}: no positioned row and no stretched overlay`, positioned.length === 0, positioned.slice(0, 5).join(", "));

    const picks = [
      ["first", 0],
      ["middle", Math.floor(count / 2)],
      ["last", count - 1],
    ].filter(([, i], n, all) => all.findIndex(([, j]) => j === i) === n);
    for (const [which, index] of picks) {
      const want = hrefs[index];
      // Click a cell that is NOT the link — the row itself must answer.
      // A real click at the cell's centre, as a person would make it: whatever
      // is on top there gets it (Playwright's own click would refuse when an
      // overlay intercepts it, and hide which record that overlay opens).
      const cell = rows.nth(index).locator("td").nth(1);
      await cell.scrollIntoViewIfNeeded();
      const box = await cell.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForURL((u) => u.pathname !== table.path, { timeout: 15000 }).catch(() => {});
      const got = new URL(page.url()).pathname;
      check(`${table.path}: clicking the ${which} row (a plain cell) opens its own record`, got === want, `wanted ${want}, got ${got}`);
      await page.goto(`${BASE}${table.path}`, { waitUntil: "networkidle" });
    }

    // And the name link itself, on the middle row.
    const middle = Math.floor(count / 2);
    const link = rows.nth(middle).locator("td").first().locator("a");
    await link.scrollIntoViewIfNeeded();
    const linkBox = await link.boundingBox();
    await page.mouse.click(linkBox.x + Math.min(8, linkBox.width / 2), linkBox.y + linkBox.height / 2);
    await page.waitForURL((u) => u.pathname !== table.path, { timeout: 15000 }).catch(() => {});
    check(`${table.path}: clicking the middle row's name link opens its own record`, new URL(page.url()).pathname === hrefs[middle]);

    // Keyboard: Enter on the focused link opens that row.
    await page.goto(`${BASE}${table.path}`, { waitUntil: "networkidle" });
    await rows.nth(count - 1).locator("td").first().locator("a").focus();
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.pathname !== table.path, { timeout: 15000 }).catch(() => {});
    check(`${table.path}: Enter on the last row's link opens its own record`, new URL(page.url()).pathname === hrefs[count - 1]);
  }
} catch (error) {
  check("the WebKit table check ran to the end", false, error.stack);
} finally {
  await browser.close();
}

console.log(`\n${passed} passed, ${failed.length} failed, ${skipped.length} skipped`);
process.exit(failed.length ? 1 : skipped.length ? 2 : 0);
