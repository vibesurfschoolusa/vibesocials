/**
 * How old a stored file with no database row must be before the orphan sweep
 * (server/jobs/orphanBlobSweep.ts) deletes it. Kept here, apart from the sweep,
 * so the upload routes and the Add many page can derive their windows from the
 * same numbers without loading the sweep's Inngest function (R105).
 */

/** A client link file is registered by the page right after its upload. */
export const LINK_UPLOAD_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** A signed-in upload may sit in an open Create page before it is posted. */
export const SIGNED_IN_UPLOAD_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A logo's Workspace row is written right after its upload (server/workspaceLogo.ts). */
export const LOGO_MIN_AGE_MS = 24 * 60 * 60 * 1000;
