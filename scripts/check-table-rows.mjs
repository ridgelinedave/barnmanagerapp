/**
 * Static guard for clickable table rows (runs in `verify`, no server).
 *
 * A stretched link over a positioned <tr> opens the LAST row in Safari: WebKit
 * does not make a table row a containing block (fixed 2026-12-02). Row links
 * go through TableRowLink instead. This fails the build if the pattern comes
 * back anywhere — a `relative` table row, or an absolutely positioned
 * ::after/::before (a stretched link) in a file that renders a table row.
 * The behavioural proof is `npm run test:tables`, in WebKit.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const problems = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(tsx|jsx)$/.test(name)) inspect(path);
  }
}

function inspect(path) {
  const text = readFileSync(path, "utf8");
  const file = relative(ROOT, path);
  const rendersRow = /<tr\b/.test(text) || /TableRowLink/.test(text);
  // A <tr> tag (it may span lines) whose classes position it.
  for (const m of text.matchAll(/<tr\b[^>]*?>/gs)) {
    if (/\b(relative|absolute|sticky)\b/.test(m[0])) {
      problems.push(`${file}:${text.slice(0, m.index).split("\n").length} a positioned <tr>`);
    }
  }
  text.split("\n").forEach((line, i) => {
    if (rendersRow && /\b(after|before):(absolute|inset-0)\b/.test(line)) problems.push(`${file}:${i + 1} a stretched ::after/::before in a table`);
  });
}

for (const dir of ["app", "components"]) walk(join(ROOT, dir));

const table = readFileSync(join(ROOT, "components/ui/DataTable.tsx"), "utf8");
if (!/<TableRowLink\b/.test(table)) problems.push("components/ui/DataTable.tsx no longer renders linked rows through TableRowLink");

if (problems.length) {
  console.error("✗ Table rows: a pattern that breaks row clicks in Safari is back:");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log("✓ Table rows: no positioned rows or stretched links; DataTable uses TableRowLink.");
