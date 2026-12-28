/**
 * WA (30 Nov): the Reviews page remembers an owner's last location per
 * workspace, in this browser only. Storage can be missing or throw (a private
 * window, blocked site data); the page then opens as it would without it.
 */

type LocationStorage = Pick<Storage, "getItem" | "setItem">;
type ClearableStorage = LocationStorage & Pick<Storage, "removeItem">;

const keyFor = (workspaceId: string) => `reviews.location.${workspaceId}`;
/** "Ask for a review" keeps its own: reading another location's reviews must not change whom the next customer reviews. */
const askKeyFor = (workspaceId: string) => `reviews.askLocation.${workspaceId}`;
/** Not a pick: the one location there was, so the next visit needn't wait for the list. */
const onlyKeyFor = (workspaceId: string) => `reviews.askOnlyLocation.${workspaceId}`;

function browserStorage(): ClearableStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function read(key: string, storage: LocationStorage | null): string | null {
  try {
    const value = storage?.getItem(key);
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

function remember(key: string, locationName: string, storage: LocationStorage | null): void {
  try {
    storage?.setItem(key, locationName);
  } catch {
    // Not remembered: the next visit opens on the saved location.
  }
}

export function readRememberedLocation(workspaceId: string, storage: LocationStorage | null = browserStorage()): string | null {
  return read(keyFor(workspaceId), storage);
}

export function rememberLocation(workspaceId: string, locationName: string, storage: LocationStorage | null = browserStorage()): void {
  remember(keyFor(workspaceId), locationName, storage);
}

export function readRememberedAskLocation(workspaceId: string, storage: LocationStorage | null = browserStorage()): string | null {
  return read(askKeyFor(workspaceId), storage);
}

export function rememberAskLocation(workspaceId: string, locationName: string, storage: LocationStorage | null = browserStorage()): void {
  remember(askKeyFor(workspaceId), locationName, storage);
}

/** After a list that shows this pick isn't offered any more. One made in another tab since stays. */
export function forgetAskLocation(workspaceId: string, locationName: string, storage: ClearableStorage | null = browserStorage()): void {
  if (readRememberedAskLocation(workspaceId, storage) !== locationName) return;
  try {
    storage?.removeItem(askKeyFor(workspaceId));
  } catch {
    // It stays: the next list says the same.
  }
}

export function readOnlyAskLocation(workspaceId: string, storage: LocationStorage | null = browserStorage()): string | null {
  return read(onlyKeyFor(workspaceId), storage);
}

/**
 * After a list that is whole: keeps the only location, or that there are more.
 * A pick no longer offered, or with nothing left to pick from, goes too: the
 * next visit would open on it until the list says otherwise.
 */
export function rememberWholeAskList(
  workspaceId: string,
  offered: string[],
  storage: ClearableStorage | null = browserStorage(),
): void {
  if (offered.length === 0) return;
  const pick = readRememberedAskLocation(workspaceId, storage);
  try {
    if (offered.length === 1) storage?.setItem(onlyKeyFor(workspaceId), offered[0]);
    else storage?.removeItem(onlyKeyFor(workspaceId));
    if (pick !== null && (offered.length === 1 || !offered.includes(pick))) storage?.removeItem(askKeyFor(workspaceId));
  } catch {
    // Not kept: the next visit waits for the list.
  }
}
