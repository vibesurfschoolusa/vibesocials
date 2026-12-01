import type { Location } from "./types";

/**
 * The location /reviews opens with. WA (30 Nov), for an owner: the location
 * a link asked for (?location=, the dashboard's "Needs you"), else the one
 * they last picked here, when Google still lists them. Then the one Settings
 * saved for Google posts when Google lists it, else the only one there is,
 * else none (the person picks). A remembered pick no longer listed falls back
 * to the saved one, then the first listed, so the owner is never left without
 * one they had. A saved store code (R27 client-journey L2: Settings' Advanced
 * field) opens the one listed location with that code; two sharing it ask.
 */
export function initialLocation(
  locations: Location[],
  savedLocation: string | null,
  { asked = null, remembered = null }: { asked?: string | null; remembered?: string | null } = {},
): string | null {
  const listed = (name: string | null) => (name && locations.some((loc) => loc.name === name) ? name : null);
  const chosen = listed(asked) ?? listed(remembered);
  if (chosen) return chosen;
  if (savedLocation && locations.some((loc) => loc.name === savedLocation)) return savedLocation;
  if (savedLocation) {
    const byCode = locations.filter((loc) => loc.storeCode === savedLocation);
    if (byCode.length === 1) return byCode[0].name;
  }
  if (remembered && locations.length > 0) return locations[0].name;
  return locations.length === 1 ? locations[0].name : null;
}
