#!/usr/bin/env node
/**
 * The waiver setting's check (lib/waiver-link.ts): what the admin may save as
 * the waiver link and the line shown before it. The database refuses a
 * non-https link on its own (0033's check constraint, proven by the RLS
 * suite); this pins the readable refusal in front of it.
 *
 * No database, no network. lib/waiver-link.ts has no imports, so it loads
 * here directly.
 *
 * Run:  npm run test:waiver
 */
import { checkWaiverLink, WAIVER_LINE_MAX, WAIVER_URL_MAX } from "../lib/waiver-link.ts";

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) passed++;
  else {
    failed++;
    console.log(`  FAIL  ${name}`);
  }
}

const LINE = "Signed on the provider's site.";
const accepts = (url, line = LINE) => checkWaiverLink(url, line).ok === true;

// Positive controls first: a real https link is accepted and comes back intact.
const good = checkWaiverLink("  https://esignatures.com/signl/abc-123  ", `  ${LINE}  `);
check("an https link is accepted", good.ok === true);
check("it is trimmed", good.ok && good.value.url === "https://esignatures.com/signl/abc-123");
check("the line is trimmed", good.ok && good.value.line === LINE);
check("a query string is kept", accepts("https://example.com/sign?doc=1&x=2"));
check("an upper-case scheme is accepted", accepts("HTTPS://example.com/a"));
check("and stored lower-case, as the database requires", (() => {
  const r = checkWaiverLink("HTTPS://example.com/a", LINE);
  return r.ok && r.value.url.startsWith("https://");
})());
check("the line's inner whitespace is collapsed", (() => {
  const r = checkWaiverLink("https://example.com", "Signed\n\n  there.");
  return r.ok && r.value.line === "Signed there.";
})());

// Refusals.
check("empty link refused", !accepts(""));
check("blank link refused", !accepts("   "));
check("http refused", !accepts("http://example.com/sign"));
check("javascript: refused", !accepts("javascript:alert(1)"));
check("data: refused", !accepts("data:text/html,hi"));
check("protocol-relative refused", !accepts("//example.com/sign"));
check("no scheme refused", !accepts("example.com/sign"));
check("inner space refused", !accepts("https://example.com/a b"));
check("host without a dot refused", !accepts("https://localhost/sign"));
check("trailing-dot host refused", !accepts("https://example./sign"));
check("credentials refused", !accepts("https://user:pass@example.com/sign"));
check("username alone refused", !accepts("https://user@example.com/sign"));
check("over-long link refused", !accepts(`https://example.com/${"a".repeat(WAIVER_URL_MAX)}`));
check("empty line refused", !accepts("https://example.com", "   "));
check("over-long line refused", !accepts("https://example.com", "a".repeat(WAIVER_LINE_MAX + 1)));
check("a line at the limit is accepted", accepts("https://example.com", "a".repeat(WAIVER_LINE_MAX)));

// Every refusal says why.
const refusal = checkWaiverLink("http://example.com", LINE);
check("a refusal carries a message", refusal.ok === false && typeof refusal.error === "string" && refusal.error.length > 0);

console.log(`\nwaiver link: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
