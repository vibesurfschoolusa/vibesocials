import { emailDate, emailDateTime } from "@/server/notifications/emailTime";
import type { ClientLinkPanelStatus } from "@/server/clientLinkPanelStatus";
import { workspaceLink } from "@/server/notifications/links";

/**
 * Connection notices, sent to every OWNER of the workspace (pure builders,
 * tested; transport is the fail-safe sendEmail()):
 *  - the reconnect email, once per flag, when a connection has stopped working:
 *    a token refresh was refused for good, a post was answered with a dead-token
 *    error (Graph 190, a 401), or a sign-in that cannot be renewed lapsed
 *    (server/jobs/connectionNotices.ts);
 *  - the pre-expiry warning, a week before such a sign-in lapses.
 */

/** Minimal HTML-entity escaper (same table as postOutcomeEmail.ts). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A workspace name on one line, safe for a subject header. */
function subjectText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** "Reconnect <Platform> in Settings", linked through /go when there is a base URL. */
function reconnectLine(platform: string, workspaceId: string, base: string | null): string {
  return base
    ? `<p><a href="${escapeHtml(workspaceLink(workspaceId, "/settings#connections", base))}">Reconnect ${platform} in Settings</a>: it takes about a minute.</p>`
    : `<p>Reconnect ${platform} in Settings: it takes about a minute.</p>`;
}

/**
 * R5-client-journey L4: an agency's client often connected the account through a
 * connect link, and only the client can connect it again. R24 pages L4: the line
 * follows what Settings' connect-link group shows for this workspace (its
 * clientLinkPanelStatus), so an owner who can't make one is not told to send it.
 * R47 client-journey L4: a link that offers other platforms has no row for this
 * one, so the line names it and the step that adds it, whether the workspace
 * has a link yet (Create link) or one to replace. `platform` is escaped.
 */
function clientLine(platform: string, workspaceId: string, base: string | null, clientLinks: ClientLinkPanelStatus): string {
  const need = "If your client connected it, they need a connect link to connect it again";
  if (clientLinks.workspaceBlocked) return `<p>${need}. ${escapeHtml(clientLinks.workspaceBlocked)}</p>`;
  if (clientLinks.pausedByPlan) {
    const plan = base
      ? `<a href="${escapeHtml(workspaceLink(workspaceId, "/settings#plan", base))}">Settings, Plan</a>`
      : "Settings, Plan";
    return `<p>${need}, and connect links are part of the Growth and Pro plans. See ${plan}.</p>`;
  }
  const place = base
    ? `<a href="${escapeHtml(workspaceLink(workspaceId, "/settings#connect-link", base))}">Settings, Connections</a>`
    : "Settings, Connections";
  return `<p>If your client connected it, send them a connect link that offers ${platform}: press Create link, or Replace link if you already have one, and tick ${platform}. Both are in ${place}.</p>`;
}

/**
 * R96-O item 4: the codes pinterestClient.ts flags a connection with when its
 * board is gone (a 404 on POST /pins) or none is chosen. Reconnecting offers
 * the board choice (api/auth/pinterest/callback), so the email asks for that.
 * The codes are the publish errors' own (PINTEREST_BOARD_NOT_FOUND, PINTEREST_NO_BOARD).
 */
export const PINTEREST_BOARD_GONE_CODE = "PINTEREST_BOARD_NOT_FOUND";
export const PINTEREST_NO_BOARD_CODE = "PINTEREST_NO_BOARD";

export type BoardReason = "board_gone" | "no_board";

/** The board reason a stored flag code (`lastRefreshErrorCode`) stands for, or null. */
export function boardReasonOf(code: string | null | undefined): BoardReason | null {
  if (code === PINTEREST_BOARD_GONE_CODE) return "board_gone";
  if (code === PINTEREST_NO_BOARD_CODE) return "no_board";
  return null;
}

/** The board's name a Pinterest connection's metadata keeps (saveConnection.ts), or null. */
export function boardNameOf(metadata: unknown): string | null {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return null;
  const name = (metadata as Record<string, unknown>).boardName;
  return typeof name === "string" && name.trim() !== "" ? name.trim() : null;
}

export function buildReconnectEmail(params: {
  platformLabel: string;
  /** The link opens this workspace's connections through /go (F4). */
  workspaceId: string;
  workspaceName: string;
  /** `process.env.NEXTAUTH_URL`. Omit/null to render the email with no link. */
  appBaseUrl: string | null;
  /**
   * "rejected" (default): the platform refused the sign-in. "expired": a sign-in
   * that cannot be renewed reached its end date. R96-O: "board_gone" and
   * "no_board": a Pinterest connection's board is gone, or none is chosen
   * ({@link boardReasonOf}).
   */
  reason?: "rejected" | "expired" | BoardReason;
  /** With "board_gone": the board's name when known ({@link boardNameOf}). */
  boardName?: string | null;
  /** What Settings' connect-link group shows for the workspace (clientLinkPanelStatus). */
  clientLinks: ClientLinkPanelStatus;
}): { subject: string; html: string } {
  const platform = escapeHtml(params.platformLabel);
  const workspace = escapeHtml(params.workspaceName);
  const base = params.appBaseUrl || null;
  if (params.reason === "board_gone" || params.reason === "no_board") {
    const place = base
      ? `<a href="${escapeHtml(workspaceLink(params.workspaceId, "/settings#connections", base))}">Settings, Connections</a>`
      : "Settings, Connections";
    const step = `Reconnect ${platform} in ${place} and choose a board.`;
    const what =
      params.reason === "board_gone"
        ? `Your ${platform} board${params.boardName ? ` \u201c${escapeHtml(params.boardName)}\u201d` : ""} in <strong>${workspace}</strong> no longer exists, so posts can't go to it.`
        : `No ${platform} board is chosen for the ${platform} connection in <strong>${workspace}</strong>, so posts can't go to ${platform}.`;
    return {
      subject: `Action needed: reconnect ${params.platformLabel} in ${subjectText(params.workspaceName)}`,
      html: [
        `<p>${what} ${step}</p>`,
        `<p>Until it is reconnected, new and scheduled posts to ${platform} will fail.</p>`,
        clientLine(platform, params.workspaceId, base, params.clientLinks),
        `<p>\u2014 Vibe Socials</p>`,
      ].join("\n"),
    };
  }
  const why =
    params.reason === "expired"
      ? `its sign-in expired, and ${platform} does not let us renew it automatically.`
      : `${platform} no longer accepts its sign-in, which usually means access was removed or the sign-in expired.`;

  return {
    // R2-pages L5: an owner of several workspaces sees which one is affected.
    subject: `Action needed: reconnect ${params.platformLabel} in ${subjectText(params.workspaceName)}`,
    html: [
      `<p>The ${platform} connection in <strong>${workspace}</strong> has stopped working: ${why}</p>`,
      `<p>Until it is reconnected, new and scheduled posts to ${platform} will fail.</p>`,
      reconnectLine(platform, params.workspaceId, base),
      clientLine(platform, params.workspaceId, base, params.clientLinks),
      `<p>— Vibe Socials</p>`,
    ].join("\n"),
  };
}

/**
 * R5-publishing M1: the warning a week before a sign-in that cannot be renewed
 * (LinkedIn gives this app no refresh token) lapses. Dated in the owner's own
 * time zone (emailTime.ts), or in UTC labelled as such.
 */
export function buildExpiryWarningEmail(params: {
  platformLabel: string;
  workspaceId: string;
  workspaceName: string;
  expiresAt: Date;
  /** The owner's `User.timeZone`. */
  timeZone: string | null;
  appBaseUrl: string | null;
  /** What Settings' connect-link group shows for the workspace (clientLinkPanelStatus). */
  clientLinks: ClientLinkPanelStatus;
}): { subject: string; html: string } {
  const platform = escapeHtml(params.platformLabel);
  const workspace = escapeHtml(params.workspaceName);
  const base = params.appBaseUrl || null;
  const day = emailDate(params.expiresAt, params.timeZone);
  const moment = emailDateTime(params.expiresAt, params.timeZone);

  return {
    // R111: a UTC date already ends in "(UTC)", so the workspace follows a colon, not a second bracket.
    subject: day.endsWith(")")
      ? `${params.platformLabel} needs reconnecting by ${day}: ${subjectText(params.workspaceName)}`
      : `${params.platformLabel} needs reconnecting by ${day} (${subjectText(params.workspaceName)})`,
    html: [
      `<p>The ${platform} connection in <strong>${workspace}</strong> stops working on ${escapeHtml(moment)}. ${platform} does not let us renew this sign-in automatically, so it has to be connected again.</p>`,
      `<p>If it is not reconnected by then, new and scheduled posts to ${platform} will fail.</p>`,
      reconnectLine(platform, params.workspaceId, base),
      clientLine(platform, params.workspaceId, base, params.clientLinks),
      `<p>— Vibe Socials</p>`,
    ].join("\n"),
  };
}
