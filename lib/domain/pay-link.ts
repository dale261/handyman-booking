/**
 * The owner's pay link: the web address of a payment page his bank gives him
 * (4Front Credit Union's pay link). He pastes it under Rates. While one is saved,
 * customers get a Pay button that opens it, and PayPal is hidden.
 *
 * The page it opens belongs to the bank, not to this app. Nothing comes back from it,
 * so a payment made there is recorded by the owner with "Mark card paid".
 */

export type PayLinkCheck = { ok: true; url: string } | { ok: false; error: string };

const NOT_A_LINK = "That doesn't look like a web address. Paste the pay link exactly as 4Front shows it.";

/**
 * Read what the owner pasted. Blank is fine and means "no pay link".
 * Only an https address is accepted, because customers are sent to it to pay.
 */
export function parsePayLink(raw: unknown): PayLinkCheck {
  const typed = String(raw ?? "").trim();
  if (!typed) return { ok: true, url: "" };
  if (typed.length > 500 || /\s/.test(typed)) return { ok: false, error: NOT_A_LINK };
  if (/^http:\/\//i.test(typed)) return { ok: false, error: "The pay link has to start with https://." };
  // A link pasted without its "https://" still works; anything else in front of it is not a web address.
  const withScheme = typed.includes("://") ? typed : `https://${typed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, error: NOT_A_LINK };
  }
  if (url.protocol !== "https:") return { ok: false, error: "The pay link has to start with https://." };
  if (url.username || url.password || !url.hostname.includes(".")) return { ok: false, error: NOT_A_LINK };
  return { ok: true, url: url.toString() };
}

/** For saved settings: a link that doesn't pass is dropped, so customers are never sent to it. */
export function cleanPayLink(raw: unknown): string {
  const check = parsePayLink(raw);
  return check.ok ? check.url : "";
}

/** The site a pay link opens, such as "pay.example.com", so the owner can see where the button goes. */
export function payLinkHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
