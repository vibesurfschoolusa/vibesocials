/**
 * The workspace's report logo (18b): the limits and the sentences shared by
 * POST/DELETE /api/workspaces/logo and the Settings control. The server half
 * (reading the body, decoding and re-encoding) is src/server/workspaceLogo.ts.
 */

import { answerLostText } from "./answerLost";

/** Largest upload accepted, in bytes (1 MB). */
export const LOGO_MAX_BYTES = 1024 * 1024;
/** The stored PNG fits inside this box; a smaller picture is never enlarged. */
export const LOGO_MAX_WIDTH = 600;
export const LOGO_MAX_HEIGHT = 300;
/** Uploads and removals an owner may make per hour. */
export const LOGO_CHANGES_PER_HOUR = 10;

/** R56 pages-a-4 L1: the picker offers only PNG and JPEG, and every refusal names them. */
export const LOGO_SIZE_LINE = "A PNG or JPEG up to 1 MB.";
/** Shown only where the plan includes the logo, which is also where clientPageLogo.ts shows it on /c, /u and /v. */
export const LOGO_HELP_LINE = `${LOGO_SIZE_LINE} It appears on your monthly report, your client links' pages and the pictures weekly auto-fill makes.`;

export const LOGO_TOO_LARGE_MESSAGE = "That file is over 1 MB. Choose a smaller PNG or JPEG.";
export const LOGO_EMPTY_MESSAGE = "No file arrived. Choose a PNG or JPEG and try again.";
export const LOGO_NOT_IMAGE_MESSAGE =
  "That file isn't a picture we can read. Choose a PNG or JPEG, up to 1 MB.";
export const LOGO_SVG_MESSAGE = "SVG files can't be used as a logo. Choose a PNG or JPEG, up to 1 MB.";
/** R44 new-customer L1: the reason before the wait (tooManyTriesResponse); the limit is per person, across every workspace they own. R45 security L2: every try counts, failed ones too, so it says tries. */
export const LOGO_LIMIT_REASON = `You've tried to change a logo ${LOGO_CHANGES_PER_HOUR} times this hour, counted across all your workspaces.`;
export const LOGO_SAVE_FAILED_MESSAGE = "Couldn't save the logo. Nothing was changed. Try again.";
export const LOGO_REMOVE_FAILED_MESSAGE = "Couldn't remove the logo. Nothing was changed. Try again.";
/** R28 NN2: the change may have been made before the answer was lost, or before a gateway's 5xx. */
export const LOGO_SAVE_MAYBE_MESSAGE = answerLostText("the logo may have been saved", "Reload this page to see it.");
export const LOGO_REMOVE_MAYBE_MESSAGE = answerLostText("the logo may have been removed", "Reload this page to see.");

/** A refused or unreadable answer: the route's sentence; an unreadable 5xx may come after the change. */
export function logoFailureText(method: "POST" | "DELETE", status: number, data: { error?: unknown } | null): string {
  if (typeof data?.error === "string" && data.error) return data.error;
  if (status >= 500) return method === "POST" ? LOGO_SAVE_MAYBE_MESSAGE : LOGO_REMOVE_MAYBE_MESSAGE;
  return method === "POST" ? LOGO_SAVE_FAILED_MESSAGE : LOGO_REMOVE_FAILED_MESSAGE;
}

export const LOGO_ADDRESS_RESERVED_MESSAGE =
  "That file address belongs to a workspace logo and can't be used here. Upload the file instead.";

/**
 * True when `value` (a file address, or a bare pathname) is under `logos/`.
 * Fix round 1 (18b): logos are the server's own files and have no MediaItem row
 * to protect them, and their addresses are public (the client's report, the
 * email). So no route takes one from a client: registered as someone's media,
 * deleting that media would delete the logo. Every spelling the store or the
 * URL parser could resolve to logos/ counts: case, percent-encoding, dot
 * segments, repeated slashes, an encoded slash.
 */
export function isLogoAddress(value: string): boolean {
  if (typeof value !== "string") return false;
  let pathname: string;
  try {
    pathname = new URL(value.trim(), "https://pathname.invalid/").pathname;
  } catch {
    return false;
  }
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // A malformed escape: judge the raw path only.
  }
  return [pathname, decoded].some((path) => /^\/+logos\//i.test(path));
}

/** The 400 sentence for a client-supplied logo address, or null when the address may be used. */
export function logoAddressRefusal(value: string): string | null {
  return isLogoAddress(value) ? LOGO_ADDRESS_RESERVED_MESSAGE : null;
}

/**
 * The logo route for the workspace a page was rendered for: the route answers
 * 409 when the session's active workspace has changed since (another tab).
 */
export function logoEndpoint(workspaceId: string): string {
  return `/api/workspaces/logo?workspaceId=${encodeURIComponent(workspaceId)}`;
}
