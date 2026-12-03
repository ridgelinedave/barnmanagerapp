/**
 * The waiver setting: where the external waiver is signed, and the one line
 * a client reads before they leave the app for it. Pure: no imports, so
 * tests/waiver-link.test.mjs can load it directly.
 *
 * The database already refuses anything but `^https://[^[:space:]]+$` for an
 * external-signature template (0033). This is the same rule, checked first so
 * the admin gets a readable message, plus what the regex cannot say: that the
 * link parses, has a real host and carries no username or password.
 */

export const WAIVER_URL_MAX = 2000;
export const WAIVER_LINE_MAX = 300;

export type WaiverLinkInput = { url: string; line: string };
export type WaiverLinkResult = { ok: true; value: WaiverLinkInput } | { ok: false; error: string };

export function checkWaiverLink(rawUrl: string, rawLine: string): WaiverLinkResult {
  const url = rawUrl.trim();
  const line = rawLine.trim().replace(/\s+/g, " ");

  if (!url) return { ok: false, error: "Give the waiver link." };
  if (url.length > WAIVER_URL_MAX) return { ok: false, error: "That link is too long." };
  if (!/^https:\/\/\S+$/i.test(url)) return { ok: false, error: "The link must start with https://" };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: "That is not a working link." };
  }
  if (parsed.protocol !== "https:") return { ok: false, error: "The link must start with https://" };
  if (!parsed.hostname.includes(".") || parsed.hostname.endsWith(".")) {
    return { ok: false, error: "That is not a working link." };
  }
  if (parsed.username || parsed.password) return { ok: false, error: "The link cannot carry a username or password." };

  if (!line) return { ok: false, error: "Say how the waiver is signed." };
  if (line.length > WAIVER_LINE_MAX) return { ok: false, error: `Keep the line under ${WAIVER_LINE_MAX} characters.` };

  // Lower-case the scheme so the database's case-sensitive `^https://` agrees.
  return { ok: true, value: { url: url.replace(/^https:/i, "https:"), line } };
}
