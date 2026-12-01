/**
 * WA (30 Nov): the Reviews page remembers an owner's last location per
 * workspace, in this browser only. Storage can be missing or throw (a private
 * window, blocked site data); the page then opens as it would without it.
 */

type LocationStorage = Pick<Storage, "getItem" | "setItem">;

const keyFor = (workspaceId: string) => `reviews.location.${workspaceId}`;

function browserStorage(): LocationStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readRememberedLocation(
  workspaceId: string,
  storage: LocationStorage | null = browserStorage(),
): string | null {
  try {
    const value = storage?.getItem(keyFor(workspaceId));
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

export function rememberLocation(
  workspaceId: string,
  locationName: string,
  storage: LocationStorage | null = browserStorage(),
): void {
  try {
    storage?.setItem(keyFor(workspaceId), locationName);
  } catch {
    // Not remembered: the next visit opens on the saved location.
  }
}
