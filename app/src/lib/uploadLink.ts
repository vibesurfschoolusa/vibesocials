import { truncateGraphemesWithinCodePoints } from "./truncate";
import { appLinkBase } from "@/lib/siteOrigin";

/**
 * Client upload link (2026-11-10): the pure parts shared by the owner routes,
 * the two public routes under /api/upload-link/[token]/ and the /u/[token] page.
 *
 * The public routes are reachable without signing in, so everything a request
 * may name is checked against the link the token resolves to: the storage path
 * must sit under `ul/<link id>/`, which only this link's upload route hands out.
 */

/** Shown for an unknown AND a revoked link, so the two cannot be told apart. */
export const UPLOAD_LINK_INACTIVE_MESSAGE = "This link is not active. Ask for a new one.";

/**
 * R86-A: the link's workspace has no owner with a confirmed email, where the
 * unconfirmed limits apply (app/api/upload/uploadBudget.ts linkTakesFiles).
 * The upload route answers it, and /u shows it instead of the form.
 */
export const UPLOAD_LINK_OWNER_UNCONFIRMED_MESSAGE =
  "This upload link can't take files right now. Ask the business that sent it.";

/** R86-A: the Media panel's line when the link takes no files (to anyone; the unconfirmed viewer gets RESEND below too). */
export const UPLOAD_LINK_NO_FILES_NOTICE =
  "Your client upload link takes no files until an owner of this workspace confirms their email address.";
export const UPLOAD_LINK_NO_FILES_RESEND = "Use Resend email in the banner at the top of the page.";

export const UPLOAD_LINK_STORAGE_FULL_MESSAGE =
  "This workspace cannot take more files right now. Tell the person who gave you the link.";

/**
 * R45 lead review: each limit's reason on its own, so /u (send-file.ts) puts
 * the answer's real wait after it; the messages are the routes' sentences.
 */
export const UPLOAD_LINK_DAILY_LIMIT_REASON = "This link has reached today's limit.";
export const UPLOAD_LINK_DAILY_LIMIT_MESSAGE = `${UPLOAD_LINK_DAILY_LIMIT_REASON} Try again tomorrow.`;

export const UPLOAD_LINK_IP_LIMIT_REASON = "Too many files from this network in the last hour.";
export const UPLOAD_LINK_IP_LIMIT_MESSAGE = `${UPLOAD_LINK_IP_LIMIT_REASON} Try again later.`;

export const UPLOAD_LINK_BYTES_LIMIT_REASON = "This link has taken 20 GB of files today, its daily limit.";
export const UPLOAD_LINK_BYTES_LIMIT_MESSAGE = `${UPLOAD_LINK_BYTES_LIMIT_REASON} Send the rest tomorrow.`;

/** How the link's "past 20 GB" refusal starts, so /u (send-file.ts) knows it. */
export const UPLOAD_LINK_BYTES_PAST_START = "This file would take this link past today's 20 GB.";

/**
 * R62 pages-a-2 L1: the link's 20 GB refusal, from the bytes its day had left
 * before this file. Under 1 MB left, the day is used up; unknown, a smaller
 * file may still fit. R63 client-journey L1: it ends with the "used up"
 * sentence's "Send the rest tomorrow.", which /u replaces with the answer's
 * real wait and the retry step, as for every limit.
 */
export function uploadLinkBytesLimitMessage(leftBytes: number | undefined): string {
  const next = UPLOAD_LINK_BYTES_LIMIT_MESSAGE.slice(UPLOAD_LINK_BYTES_LIMIT_REASON.length);
  if (leftBytes === undefined) return `${UPLOAD_LINK_BYTES_PAST_START} A smaller file may still go today.${next}`;
  const leftMb = Math.floor(leftBytes / (1024 * 1024));
  if (leftMb < 1) return UPLOAD_LINK_BYTES_LIMIT_MESSAGE;
  return `${UPLOAD_LINK_BYTES_PAST_START} A file under ${leftMb} MB can still go today.${next}`;
}

/** Files one link takes in a UTC day, counted on the upload token and on the registration. */
export const UPLOAD_LINK_FILES_PER_DAY = 200;
/**
 * Upload tokens, and separately registrations, one IP address gets in an hour.
 * Well above a link's day (a client sends a whole shoot from one network); it
 * only stops a network hammering many links at once.
 */
export const UPLOAD_LINK_IP_PER_HOUR = 300;
/** Bytes one link takes in a UTC day, counted on the upload token from the size asked for. */
export const UPLOAD_LINK_BYTES_PER_DAY = 20 * 1024 * 1024 * 1024;
/** New links (create or replace) one owner makes in an hour. */
export const UPLOAD_LINK_CREATES_PER_HOUR = 10;
/** R44 new-customer L1: the reason before the wait (tooManyTriesResponse); the limit is per person, across every workspace they own. */
export const UPLOAD_LINK_CREATE_LIMIT_REASON = `You've made ${UPLOAD_LINK_CREATES_PER_HOUR} new upload links this hour, counted across all your workspaces.`;
/** Longest sender name, and longest note. */
export const UPLOAD_LINK_TEXT_MAX = 200;

const STORED_NAME_MAX = 100;

export function uploadLinkStoragePrefix(linkId: string): string {
  return `ul/${linkId}/`;
}

/** A link id as it may appear in a path (cuids are lower-case letters and digits). */
const LINK_ID = /^[A-Za-z0-9_-]+$/;
/**
 * The rest of the path: 16 hex, a hyphen, a safe name. {@link uploadLinkPathname}
 * writes "file.<ext>" there; files stored before R77-L have the client's
 * cleaned file name, and are accepted the same way.
 */
const FILE_PART = `[0-9a-f]{16}-[A-Za-z0-9._-]{1,${STORED_NAME_MAX}}`;
const PATHNAME = new RegExp(`^ul/([A-Za-z0-9_-]+)/${FILE_PART}$`);

/**
 * True when `pathname` (as storage reports it, no leading slash) has exactly the
 * shape the upload route writes for this link. Matched as a plain string: no
 * `%`, no `/` in the name and no dot segment can get through.
 */
export function isUploadLinkPathname(pathname: string, linkId: string): boolean {
  if (!LINK_ID.test(linkId)) return false;
  const match = PATHNAME.exec(pathname);
  return match !== null && match[1] === linkId;
}

/**
 * The link id in a client upload address, or null unless the address is exactly
 * `https://<own store>.public.blob.vercel-storage.com/ul/<id>/<16 hex>-<name>`.
 * Only the app's own public store host passes: never a loopback address (the
 * shared allowlist in lib/blobUrl.ts accepts http://localhost for the e2e mock),
 * another store, a port, credentials, a query or a fragment. `storeId` is
 * ownBlobStoreId(); when it is unknown nothing passes.
 */
export function uploadLinkIdOfBlobUrl(url: string, storeId: string | null): string | null {
  if (!storeId || !/^[a-z0-9]+$/.test(storeId)) return null;
  const prefix = `https://${storeId}.public.blob.vercel-storage.com/`;
  if (typeof url !== "string" || !url.startsWith(prefix)) return null;
  const match = PATHNAME.exec(url.slice(prefix.length));
  return match ? match[1] : null;
}

/** True when `url` is this link's file on the app's own store ({@link uploadLinkIdOfBlobUrl}). */
export function isUploadLinkBlobPath(url: string, linkId: string, storeId: string | null): boolean {
  return LINK_ID.test(linkId) && uploadLinkIdOfBlobUrl(url, storeId) === linkId;
}

/**
 * R77-L: the extension a new file's address ends in, by its type. Only the
 * types an upload link accepts (UPLOAD_ALLOWED_CONTENT_TYPES) have one.
 */
const EXTENSION_BY_TYPE: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
};

/**
 * The storage path the upload route signs: this link's prefix, a random part so
 * two files never share a name, then "file" and the extension of the file's
 * type. R77-L: no part of the client's file name goes in, because a deleted
 * file's row keeps its address (the name itself is kept in originalFilename
 * only while the file exists). The "-file" keeps the shape every check of an
 * upload link address already reads ({@link isUploadLinkPathname}, the orphan
 * sweep, the log lead in lib/blobKey.ts), so old and new files pass the same way.
 */
export function uploadLinkPathname(linkId: string, contentType: string, random: string): string {
  const extension = Object.hasOwn(EXTENSION_BY_TYPE, contentType) ? `.${EXTENSION_BY_TYPE[contentType]}` : "";
  return `${uploadLinkStoragePrefix(linkId)}${random}-file${extension}`;
}

/**
 * The sender's name or note as stored: trimmed, at most 200 characters (whole
 * characters, so an emoji is never cut in half), null when empty. A name is put
 * on one line because it goes into an email subject.
 */
export function cleanSenderText(
  value: unknown,
  options: { singleLine?: boolean } = {},
): string | null {
  if (typeof value !== "string") return null;
  let text = options.singleLine ? value.replace(/[\s\p{Cc}]+/gu, " ") : value;
  text = text.trim();
  if (!text) return null;
  // At most 200 code points, as the form counts, in whole graphemes (R66): no
  // emoji is halved, and a grapheme with many marks can't take it past 200.
  const capped = truncateGraphemesWithinCodePoints(text, UPLOAD_LINK_TEXT_MAX);
  if (capped !== text) text = capped.trim();
  return text || null;
}

export function uploadLinkUrl(baseUrl: string | undefined, token: string): string {
  return `${appLinkBase(baseUrl)}/u/${token}`;
}

/** Tokens are 32 random bytes as base64url: anything else is not worth a lookup. */
export function isUploadLinkTokenShape(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token);
}

/** The UTC hour of `now`, for the once-an-hour email. */
export function uploadLinkHourWindow(now: Date): { key: string; end: Date } {
  const start = new Date(now);
  start.setUTCMinutes(0, 0, 0);
  return {
    key: start.toISOString().slice(0, 13),
    end: new Date(start.getTime() + 60 * 60 * 1000),
  };
}

/** The caller's address as the register route reads it: the first x-forwarded-for entry. */
export function requestIp(request: Pick<Request, "headers">): string {
  return (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim() || "unknown";
}
