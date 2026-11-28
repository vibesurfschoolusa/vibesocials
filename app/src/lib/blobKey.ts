/** Collision-safe, filesystem-safe Vercel Blob key for an upload. */
export function generateBlobKey(file: File): string {
  const safeName = file.name.replace(/[^a-zA-Z0-9.\-_]/g, "_");
  const random = Math.random().toString(36).slice(2, 10);
  return `${Date.now()}-${random}-${safeName}`;
}

/**
 * The lead of a stored file's key, the part that is safe to show and enough to
 * find the file: "<ms>-<random>" (the random part can come out short), or
 * "ul/<link>/<16 hex>" for a client upload-link file, or
 * "covers/<workspace>/<ms>-<random>" for a cover. The rest of the key is the
 * customer's file name. A key that is only a lead has that lead, so a cut
 * address cuts to itself. A key of any other shape (a logo) has no lead: null.
 * `key` is the path without its leading "/". Pure and edge-safe: the patterns
 * are anchored, so a long key costs one pass.
 */
export function blobKeyLead(key: string): string | null {
  const lead =
    /^(\d{13}-[a-z0-9]{0,8})(?:-|$)/.exec(key) ??
    /^(ul\/[A-Za-z0-9_-]+\/[0-9a-f]{16})(?:-|$)/.exec(key) ??
    /^(covers\/[A-Za-z0-9_-]+\/\d{13}-[a-z0-9]{0,8})(?:-|$)/.exec(key);
  return lead ? lead[1] : null;
}

/** Whether `host` is a Vercel Blob host: a store (`<id>.public.` or `.private.`, or bare) or the blob API's own. */
export function isBlobHost(host: string): boolean {
  // new URL() keeps the dot of a fully qualified name ("x.blob.vercel-storage.com.").
  const lower = host.replace(/\.$/, "").toLowerCase();
  return lower === "blob.vercel-storage.com" || lower.endsWith(".blob.vercel-storage.com");
}

/** The host of a Vercel Blob URL, as a pattern: "[A-Za-z0-9.-]*" cannot cross a "/", so each "https://" scans its own run. */
const BLOB_HOST = String.raw`(?:[A-Za-z0-9.-]*\.)?blob\.vercel-storage\.com(?:\.(?=\\?\/))?(?::\d{1,5})?`;

/**
 * A Vercel Blob URL in a text: scheme, host, then the path up to whitespace, a
 * quote, a bracket, a comma or a semicolon (a file name made by generateBlobKey
 * holds none of them), then a query or fragment if there is one. The scheme is
 * required (without it every letter of a long word would be a start). Each match
 * ends where the next scan starts, so a text of any length is one pass.
 *
 * Every slash may be written "\/", as a Graph-style API writes JSON (PHP style).
 * A path segment holds no "/" or "\", and each one starts with its own separator,
 * so the segments cannot be split in two ways.
 */
const BLOB_URL = new RegExp(
  String.raw`(https?:\\?\/\\?\/)(${BLOB_HOST})(?![A-Za-z0-9.-])((?:\\?\/(?:\[redacted\]|[^\s?#"'<>\\()\[\]{},;\/]*))+)?([?#](?:[^\s"'<>\\]|\\\/)*)?`,
  "gi",
);
const BLOB_HOST_IN_TEXT = /blob\.vercel-storage\.com/i;

/** Whether a text names a blob host at all: the one quick look before any cutting. */
export function mentionsBlobHost(text: string): boolean {
  return BLOB_HOST_IN_TEXT.test(text);
}

/**
 * R70 (the cure): `text` with every Vercel Blob URL cut to `<scheme>//<host>/<lead>`
 * ({@link blobKeyLead}), or `<scheme>//<host>/[redacted]` when its path has no
 * lead, and its query and fragment gone. A stored file's key ends in the
 * customer's file name, so any text that quotes a stored file's address (a
 * provider's reply that echoes the image URL it could not fetch, a fetch URL) is
 * cut here once, at the logger and at Sentry, instead of at each call site. A
 * full stop or colon that ended the URL in a sentence is kept. A URL written with
 * escaped slashes ("https:\/\/host\/key", a Graph-style JSON body) is cut the
 * same way and stays escaped. A cut URL cuts to
 * itself, so the logger and Sentry may both run it. Text with no blob
 * URL comes back as it was. Pure, edge-safe and linear.
 */
export function cutBlobUrls(text: string): string {
  if (!mentionsBlobHost(text)) return text;
  return text.replace(BLOB_URL, (_match, scheme: string, host: string, path: string | undefined, rest: string | undefined) => {
    const raw = path ?? "";
    // The escape style of the URL is kept: its slashes are written "\/" if any of them were.
    const slash = scheme.includes("\\") || raw.includes("\\") ? "\\/" : "/";
    const whole = raw.replace(/\\\//g, "/");
    // Walked from the end, not matched with /[.:!]+$/, which restarts at every dot of a run.
    let end = whole.length;
    while (rest === undefined && end > 0 && ".:!".includes(whole[end - 1])) end -= 1;
    const key = whole.slice(1, Math.max(end, 1));
    const tail = rest === undefined ? whole.slice(end) : "";
    const lead = (blobKeyLead(key) ?? "[redacted]").replaceAll("/", slash);
    return `${scheme}${host}${slash}${lead}${tail}`;
  });
}

/**
 * What a log may say about a stored file's address (R68 lead follow-up): the
 * key ends in the customer's file name, so only the host and the key's lead,
 * which is enough to find the file.
 */
export function blobLogRef(url: unknown): string {
  if (typeof url !== "string") return "(unparseable)";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "(unparseable)";
  }
  // R68 second look: a client upload-link file and a cover keep their folder and
  // their own random part too, so a failed publish can be traced; logos do not.
  const lead = blobKeyLead(parsed.pathname.slice(1));
  return lead ? `${parsed.host}/${lead}` : parsed.host;
}

/**
 * The shape generateBlobKey makes (the random part can come out short). POST
 * /api/upload signs no other root pathname, so every signed-in upload is a file
 * the orphan sweep (server/jobs/orphanBlobSweep.ts) recognises and can delete.
 */
const SIGNED_IN_UPLOAD_KEY = /^\d{13}-[a-z0-9]{0,8}-[A-Za-z0-9._-]+$/;

export function isSignedInUploadKey(pathname: string): boolean {
  return typeof pathname === "string" && SIGNED_IN_UPLOAD_KEY.test(pathname);
}

/** /api/upload's 400 for a pathname the app does not make: most likely a page open since before a release. */
export const UPLOAD_PATH_REFUSED_MESSAGE = "This page is out of date. Reload it, then try again.";

/**
 * The token request's clientPayload for every signed-in upload: /api/upload
 * counts this size against the person's day and signs it as the file's maximum.
 */
export function uploadSizePayload(file: Blob): string {
  return JSON.stringify({ size: file.size });
}
