/**
 * A Google Business Profile connection posts to one business location, chosen
 * in Settings after the sign-in (or not at all, through a client's connect
 * link). Until it is chosen every post to Google fails, so the pages and
 * auto-fill leave Google out by this one rule. Free of server-only code.
 */

/** Beside Google's greyed tick in Create and Add many. A member can't choose it, so it names who can. */
export const GOOGLE_LOCATION_REASON = "no business location chosen: an owner picks it in Settings";

/** When nothing can be ticked and choosing the location would change that. */
export const GOOGLE_LOCATION_NEEDED_MESSAGE =
  "Google has no business location yet. An owner can choose it in Settings, Connections, or connect another platform.";

/** Whether this connection is Google's with no location chosen. */
export function googleLocationMissing(connection: { platform: string; metadata?: unknown }): boolean {
  if (connection.platform !== "google_business_profile") return false;
  const name = (connection.metadata as { locationName?: unknown } | null | undefined)?.locationName;
  return !(typeof name === "string" && name.trim());
}

/** The title a listed location without one gets (GET /api/reviews/locations): never a business's name. */
export const UNNAMED_LISTING = "Unknown Location";
