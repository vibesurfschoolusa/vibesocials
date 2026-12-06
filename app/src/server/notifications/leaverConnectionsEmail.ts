import type { Platform } from "@prisma/client";

import { toConnectionSummary } from "@/lib/connectionSummary";
import { prisma } from "@/lib/db";
import { connectedAccountName } from "@/lib/differentAccount";
import { logger } from "@/lib/logger";
import { platformLabel } from "@/lib/platforms";
import { personLabel } from "@/lib/usageLimits";
import { madeThroughConnectLink } from "@/server/connections/saveConnection";
import { sendEmail } from "@/server/notifications/email";
import { workspaceLink } from "@/server/notifications/links";

/**
 * R118-P item 5: a connection posts on the sign-in of the person who made it
 * (SocialConnection.userId). When that person leaves a workspace, is made a
 * member, is removed, or deletes their account, the connections they made
 * with their own sign-in keep posting until their access to the account ends
 * (they remove Vibe Socials at the platform, or lose their role on the page),
 * and then its posts fail. The owners who remain get one email each, listing
 * those connections and saying to reconnect them with their own sign-in.
 *
 * A connection made through a client's connect link is saved in the link
 * maker's name but is the client's own account (saveConnection.ts
 * VIA_CONNECT_LINK_KEY), so it is never listed. One made through a link before
 * that mark existed (R101) carries none and is listed.
 */

/** How the person stopped being in charge of their connections here. */
export type LeaverHow = "left" | "demoted" | "removed" | "deletedAccount";

/** The SocialConnection columns this reads: what names a connection, and the link mark. */
export interface LeaverConnectionRow {
  platform: Platform;
  accountIdentifier: string;
  metadata: unknown;
  needsReconnect: boolean;
}

const CONNECTION_SELECT = { platform: true, accountIdentifier: true, metadata: true, needsReconnect: true } as const;

/** Minimal HTML-entity escaper (same table as the other email builders). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** One line, safe for a subject header. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function whatHappened(name: string, workspaceName: string, how: LeaverHow): string {
  switch (how) {
    case "left":
      return `${name} left ${workspaceName}.`;
    case "demoted":
      return `${name} is no longer an owner of ${workspaceName}.`;
    case "removed":
      return `${name} was removed from ${workspaceName}.`;
    case "deletedAccount":
      return `${name} deleted their Vibe Socials account, so ${name} is no longer in ${workspaceName}.`;
  }
}

export function buildLeaverConnectionsEmail(input: {
  workspaceId: string;
  workspaceName: string;
  leaverName: string;
  how: LeaverHow;
  connections: ReadonlyArray<{ platform: Platform; name: string }>;
  appBaseUrl: string | null | undefined;
}): { subject: string; html: string; text: string } {
  const { leaverName: name, workspaceName } = input;
  const one = input.connections.length === 1;
  const items = input.connections.map((connection) => `${platformLabel(connection.platform)}: ${connection.name}`);
  const href = workspaceLink(input.workspaceId, "/settings#connections", input.appBaseUrl);

  const before = [
    whatHappened(name, workspaceName, input.how),
    one
      ? `This account was connected with ${name}'s own sign-in, and it still posts for now:`
      : `These accounts were connected with ${name}'s own sign-in, and they still post for now:`,
  ];
  const after = [
    `Each one stops working when ${name}'s access to it ends: for example when ${name} removes Vibe Socials in that platform's settings or loses their role on that page or account. Its posts then fail.`,
    `To keep posting without depending on ${name}, open Settings, Connections, press Switch account on ${one ? "it" : "each one"} and sign in with your own login for the same account.`,
  ];

  return {
    subject: oneLine(
      `Reconnect ${one ? "the account" : `the ${input.connections.length} accounts`} ${name} connected to ${workspaceName}`,
    ),
    text: `${[...before, items.map((item) => `- ${item}`).join("\n"), ...after, `Open Settings, Connections: ${href}`].join("\n\n")}\n`,
    html: [
      ...before.map((line) => `<p>${escapeHtml(line)}</p>`),
      `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`,
      ...after.map((line) => `<p>${escapeHtml(line)}</p>`),
      `<p><a href="${escapeHtml(href)}">Open Settings, Connections</a></p>`,
    ].join(""),
  };
}

/**
 * After the person stopped being in charge here (the change is committed):
 * emails each remaining owner once when the person made connections in this
 * workspace with their own sign-in. `connections` is given by an account
 * deletion, read before the rows passed to an heir; otherwise they are read
 * here by the person's id. Best-effort and never throws.
 */
export async function noticeOwnersOfLeaverConnections(input: {
  workspaceId: string;
  workspaceName: string;
  leaverId: string;
  /** Given by an account deletion: the person's row is gone. */
  leaverName?: string;
  how: LeaverHow;
  at: Date;
  connections?: readonly LeaverConnectionRow[];
}): Promise<void> {
  const { workspaceId, leaverId } = input;
  try {
    const rows =
      input.connections ??
      (await prisma.socialConnection.findMany({ where: { workspaceId, userId: leaverId }, select: CONNECTION_SELECT }));
    const own = rows.filter((row) => !madeThroughConnectLink(row.metadata));
    if (own.length === 0) return;

    const [leaver, owners] = await Promise.all([
      input.leaverName !== undefined
        ? Promise.resolve(null)
        : prisma.user.findUnique({ where: { id: leaverId }, select: { name: true, email: true } }),
      prisma.workspaceMember.findMany({
        where: { workspaceId, role: "owner", userId: { not: leaverId } },
        select: { user: { select: { id: true, email: true } } },
      }),
    ]);
    // Every reader is an owner: the one person label (R15-new-customer L3).
    const leaverName = input.leaverName ?? (leaver ? personLabel(leaver, true) : "");
    const email = buildLeaverConnectionsEmail({
      workspaceId,
      workspaceName: input.workspaceName,
      leaverName: leaverName || "A former owner",
      how: input.how,
      connections: own.map((row) => ({ platform: row.platform, name: connectedAccountName(toConnectionSummary(row)) })),
      appBaseUrl: process.env.NEXTAUTH_URL || null,
    });
    for (const owner of owners) {
      // One owner's failed send never stops the next.
      try {
        await sendEmail(
          { to: owner.user.email, ...email },
          { idempotencyKey: `leaver-connections/${workspaceId}/${leaverId}/${input.at.toISOString()}/${owner.user.id}` },
        );
      } catch (error) {
        logger.error("[workspaces] Couldn't email an owner about a former owner's connections", {
          error: error instanceof Error ? error.name : typeof error,
          workspaceId,
        });
      }
    }
  } catch (error) {
    logger.error("[workspaces] Couldn't tell the owners about a former owner's connections", {
      error: error instanceof Error ? error.name : typeof error,
      workspaceId,
    });
  }
}
