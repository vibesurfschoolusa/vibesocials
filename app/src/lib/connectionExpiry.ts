import type { Platform } from "@prisma/client";

import { platformLabel } from "@/lib/platforms";
import { EXPIRY_WARNING_LEAD_MS, connectionEndsAt } from "@/server/jobs/connectionHealthSweep";

/**
 * R6-pages M1 / R6-client-journey M1 (2026-11-14): the owners are warned a
 * week before a connection that cannot be renewed (LinkedIn) stops working.
 * Inside that window the connection still works, yet the only way forward
 * used to be Disconnect or Switch account, which delete its post numbers, and
 * a client link refused it as taken. This one rule says when the connection
 * may be reconnected in place instead: Settings shows Reconnect, the client's
 * /c page offers Reconnect, and the link's start and callback let the sign-in
 * replace it (the save updates the same row, so its numbers stay).
 *
 * Server side only: it reads `refreshToken`, so callers pass the boolean on.
 * R96: the end is {@link connectionEndsAt}'s, so a refresh token that ends on
 * a date the platform said (LinkedIn, TikTok) is covered too.
 */

/**
 * The columns {@link inExpiryWarningWindow} reads. R124-T: and `accessToken`,
 * which the rule does not read: lib/db.ts makes a row whose token can't be
 * opened read `needsReconnect: true`, and Facebook and Instagram rows have no
 * refresh token to show it. Server side only, like `refreshToken`; every
 * caller passes on booleans and names, never the row.
 */
export const CONNECTION_EXPIRY_SELECT = {
  platform: true,
  expiresAt: true,
  accessToken: true,
  refreshToken: true,
  refreshExpiresAt: true,
  needsReconnect: true,
} as const;

export function inExpiryWarningWindow(
  connection: {
    platform: Platform;
    expiresAt: Date | string | null;
    refreshToken: string | null;
    refreshExpiresAt?: Date | string | null;
    needsReconnect: boolean;
  },
  now: Date = new Date(),
): boolean {
  // A flagged connection already shows Reconnect, and a link may replace it.
  const endsAt = connection.needsReconnect ? null : connectionEndsAt(connection);
  // Includes an end that has passed before the daily sweep flagged it.
  return endsAt !== null && endsAt.getTime() - EXPIRY_WARNING_LEAD_MS <= now.getTime();
}

/**
 * Inside the window with the end date already passed (the daily sweep has not
 * flagged it yet): it no longer works, so the pages say it ended rather than
 * that it ends soon.
 */
export function expiryEnded(connection: Parameters<typeof inExpiryWarningWindow>[0], now: Date = new Date()): boolean {
  return inExpiryWarningWindow(connection, now) && connectionEndsAt(connection)!.getTime() <= now.getTime();
}

/**
 * R7-pages L4 / R7-client-journey L3: the one state every page shows for a
 * connection's end (Settings, the member view, the dashboard widget, the
 * Workspaces page), so none of them reads "Connected" for one that ends soon
 * or has ended. A flagged connection is null here: needsReconnect says it.
 */
export type ConnectionExpiryState = "ends_soon" | "ended" | null;

export function connectionExpiryState(
  connection: Parameters<typeof inExpiryWarningWindow>[0],
  now: Date = new Date(),
): ConnectionExpiryState {
  if (!inExpiryWarningWindow(connection, now)) return null;
  return expiryEnded(connection, now) ? "ended" : "ends_soon";
}

/**
 * Unconfirmed (R7 client-journey): a reconnect saved, yet the connection is
 * still inside its warning window, so the platform gave the same end date
 * (a fresh LinkedIn sign-in lasts 60 days). Said rather than looking as if
 * nothing happened. R8-pages L5: and what to do, since another Reconnect with
 * the same sign-in changes nothing. Only LinkedIn can't be renewed.
 * R9-pages L2: no date of its own, since the server and the row formatted the
 * same end date in different zones; the row next to it shows it once. The
 * sign-out advice went too: nobody confirmed that it gets a new sign-in.
 * `_expiresAt` is unused: Settings still passes it; drop it there and here together.
 * R10-new-customer: "after that date", since a reconnect on the end day itself
 * is still inside the window and may get the same date back.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- see above
export function sameEndDateMessage(platform: Platform, _expiresAt?: Date | string): string {
  return `${platformLabel(platform)} kept the same end date. Reconnect after that date to keep posting; posts due after it fail until you do.`;
}

/**
 * R8-client-journey L4 / pages L4: the Workspaces page's next step after its
 * Ended / Ends soon lines. Only an owner can reconnect (connection-actions.tsx).
 */
export function connectionEndNextStep(role: "owner" | "member", count: number): string {
  const which = count > 1 ? "them" : "it";
  return role === "owner" ? `Reconnect ${which} in Settings, Connections.` : `The workspace owner can reconnect ${which}.`;
}

/**
 * Does a new sign-in already end inside the warning window (LinkedIn answered
 * a reconnect with the same end date)? The callback and both choice routes
 * use it to add {@link SAME_END_PARAM}.
 */
export function signInEndsSoon(
  platform: Platform,
  token: {
    expiresAt: Date | string | null;
    refreshToken: string | null;
    refreshExpiresAt?: Date | string | null;
  },
  now: Date = new Date(),
): boolean {
  const { expiresAt, refreshToken, refreshExpiresAt } = token;
  return inExpiryWarningWindow({ platform, expiresAt, refreshToken, refreshExpiresAt, needsReconnect: false }, now);
}

// The end date the pages show (Settings' Ends soon and Ended rows).
export { connectionEndsAt };

// Client-safe (lib/differentAccount.ts); re-exported for the server callers.
export { SAME_END_PARAM, connectedSuccessQuery } from "@/lib/differentAccount";
