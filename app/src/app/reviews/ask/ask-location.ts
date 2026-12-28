import { initialLocation } from "@/components/reviews/initial-location";
import type { Location } from "@/components/reviews/types";
import { UNNAMED_LISTING } from "@/lib/googleLocation";

/** The Google location saved in Settings: its resource name or a store code, and its title when one was saved. */
export interface SavedLocation {
  id: string;
  title: string | null;
}

/** A location as GET /api/reviews/locations lists it for an owner. */
export type ListedLocation = Omit<Location, "locationName"> & { watched?: false };

/**
 * The locations an owner can ask a review for: the ones the workspace watches,
 * and the saved one. The saved one always goes by its saved name (`name`), so
 * a store code and its listed location are never two. `locationName` is the
 * title when it can name the business in a message, else "".
 */
export function askLocations(listed: ListedLocation[], saved: SavedLocation | null): Location[] {
  const withCode = saved ? listed.filter((location) => location.storeCode === saved.id) : [];
  const savedOne = listed.find((location) => location.name === saved?.id) ?? (withCode.length === 1 ? withCode[0] : null);
  const offered = listed
    .filter((location) => location.watched !== false || location === savedOne)
    .map((location) => ({
      ...location,
      name: saved && location === savedOne ? saved.id : location.name,
      locationName: location.title === UNNAMED_LISTING ? "" : location.title,
    }));
  // Not listed, as when one of the login's accounts couldn't be read: its saved link still works.
  if (saved && !savedOne && withCode.length === 0) {
    offered.push({ name: saved.id, locationName: saved.title ?? "", title: saved.title ?? "The location saved in Settings" });
  }
  return offered;
}

/**
 * The location the page is on, once the list is there. initialLocation's rules,
 * but a remembered one no longer offered is as good as none: with none saved,
 * the Reviews page then opens on the first, and here a customer would review it.
 */
export function chosenLocation(offered: Location[], savedId: string | null, remembered: string | null): string | null {
  const known = offered.some((location) => location.name === remembered) ? remembered : null;
  return initialLocation(offered, savedId, { remembered: known });
}
