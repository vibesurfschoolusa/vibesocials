import type { Platform } from "@prisma/client";

import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { platformLabel } from "@/lib/platforms";
import { graphemeCount, truncateGraphemes } from "@/lib/truncate";
import { openSecret } from "@/lib/tokenCrypto";
import { uploadLinkUrl } from "@/lib/uploadLink";
import { sendEmailOutcome } from "@/server/notifications/email";
import { emailDateTime, usableTimeZone } from "@/server/notifications/emailTime";
import { workspaceLink } from "@/server/notifications/links";
import { htmlToPlainText } from "@/server/notifications/plainText";

/**
 * The email owners get after a weekly auto-fill run (or "Fill the next 7 days
 * now"): what was booked and what needs their attention. buildAutoFillEmail is
 * the pure builder (tested); sendAutoFillEmails loads the run and sends.
 */

export type AutoFillEmailKind = "booked" | "nothing_came_in" | "could_not_fill";

const CAPTION_CUT = 60;

/** Same entity table as clientUploadEmail.ts. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function plural(n: number): string {
  return n === 1 ? "" : "s";
}

function firstLine(caption: string): string {
  const line = caption.split(/\r?\n/, 1)[0].trim();
  // Whole characters, so an emoji at the cut is never split in half.
  return graphemeCount(line) > CAPTION_CUT ? `${truncateGraphemes(line, CAPTION_CUT)}…` : line;
}

export function buildAutoFillEmail(params: {
  kind: AutoFillEmailKind;
  runKind: "week" | "now";
  workspaceName: string;
  workspaceId: string;
  posts: { at: Date; caption: string }[];
  emptyTimes: number;
  /** The new files the run looked at (the run row's filesConsidered). */
  filesConsidered: number;
  leftOutForChildren: number;
  reconnect: Platform[];
  uploadLink: string | null;
  timeZone: string | null;
}): { subject: string; html: string; text: string } {
  const { kind, workspaceName, posts } = params;
  const n = posts.length;
  const lines: string[] = [];

  const uploadLine = () =>
    params.uploadLink
      ? `<p>Send your team the upload link: ${escapeHtml(params.uploadLink)}</p>`
      : "<p>Make an upload link for your team in Settings.</p>";
  const childrenLine = () => {
    const k = params.leftOutForChildren;
    return `<p>${k} file${plural(k)} ${k === 1 ? "was" : "were"} left out because ${k === 1 ? "it" : "they"} may show a child. You can change this in Settings, Weekly auto-fill.</p>`;
  };
  const reconnectLines = () =>
    params.reconnect.map(
      (p) =>
        `<p>${escapeHtml(platformLabel(p))} needs reconnecting, so it was left out. Reconnect it in Settings, Connections.</p>`,
    );

  let subject: string;
  if (kind === "booked") {
    subject =
      params.runKind === "week"
        ? `Next week is booked: ${n} post${plural(n)} for ${workspaceName}`
        : `The next 7 days are booked: ${n} post${plural(n)} for ${workspaceName}`;
    lines.push("<p>Vibe Socials scheduled these from the photos and videos your team sent.</p>");
    lines.push(
      `<ul>${posts
        .map(
          (p) =>
            `<li>${escapeHtml(emailDateTime(p.at, params.timeZone))}  &quot;${escapeHtml(firstLine(p.caption))}&quot;</li>`,
        )
        .join("")}</ul>`,
    );
    lines.push("<p>They post by themselves. To change or remove one, open the Queue.</p>");
    lines.push(`<p><a href="${escapeHtml(workspaceLink(params.workspaceId, "/queue"))}">Open the Queue</a></p>`);
    if (params.emptyTimes > 0) {
      const e = params.emptyTimes;
      const f = params.filesConsidered;
      const empty = `${e} posting time${plural(e)} ${e === 1 ? "is" : "are"} empty.`;
      // M1: too few files is the reason only when fewer came in than there were
      // free times; otherwise the children and reconnect lines below say why.
      if (f < n + e) {
        lines.push(`<p>Only ${f} new file${plural(f)} came in, so ${empty}</p>`);
        lines.push(uploadLine());
      } else {
        lines.push(`<p>${empty}</p>`);
      }
    }
    if (params.leftOutForChildren > 0) lines.push(childrenLine());
    lines.push(...reconnectLines());
  } else if (kind === "nothing_came_in") {
    subject = `No new photos or videos for ${workspaceName}`;
    lines.push("<p>No new photos or videos came in, so nothing was booked.</p>");
    lines.push(uploadLine());
    if (params.leftOutForChildren > 0) lines.push(childrenLine());
    lines.push(...reconnectLines());
  } else {
    subject = `Next week couldn't be filled for ${workspaceName}`;
    lines.push(
      "<p>Vibe Socials couldn't fill next week automatically. Try Fill the next 7 days now in Settings, Weekly auto-fill.</p>",
    );
  }

  lines.push("<p>— Vibe Socials</p>");
  const html = lines.join("\n");
  return { subject, html, text: htmlToPlainText(html) };
}

/**
 * Emails every owner of the run's workspace. `couldNotFill` sends the failure
 * email instead (its own idempotency key, so it never collides with a booked
 * email of the same run). Throws on a transient send failure (throwOnRetryable)
 * so the calling Inngest step retries; owners already sent are no-ops then,
 * because Resend drops a repeated idempotency key.
 */
export async function sendAutoFillEmails(
  runId: string,
  options: { couldNotFill?: true } = {},
): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  const run = await prisma.autoFillRun.findUnique({ where: { id: runId } });
  if (!run) return result;

  const workspace = await prisma.workspace.findUnique({
    where: { id: run.workspaceId },
    select: { name: true, autoFillTimeZone: true, autoFillPlatforms: true },
  });
  if (!workspace) return result;

  // Not cancelled: a post the owner removed before the email goes is not "booked" (R8).
  const rows = await prisma.postJob.findMany({
    where: { workspaceId: run.workspaceId, autoFillRunId: run.id, status: { not: "cancelled" } },
    orderBy: { scheduledFor: "asc" },
    select: { scheduledFor: true, baseCaption: true },
  });
  const posts = rows.flatMap((row) =>
    row.scheduledFor ? [{ at: row.scheduledFor, caption: row.baseCaption ?? "" }] : [],
  );

  let kind: AutoFillEmailKind;
  if (options.couldNotFill) kind = "could_not_fill";
  else if (posts.length > 0) kind = "booked";
  else if (run.filesConsidered === 0 || run.leftOutForChildren > 0) kind = "nothing_came_in";
  else return result;

  const owners = await prisma.workspaceMember.findMany({
    where: { workspaceId: run.workspaceId, role: "owner" },
    select: { userId: true, user: { select: { email: true, timeZone: true } } },
  });
  if (owners.length === 0) return result;

  const reconnect =
    kind === "could_not_fill"
      ? []
      : (
          await prisma.socialConnection.findMany({
            where: {
              workspaceId: run.workspaceId,
              needsReconnect: true,
              platform: { in: workspace.autoFillPlatforms },
            },
            select: { platform: true },
          })
        ).map((c) => c.platform);

  let uploadLink: string | null = null;
  if (kind !== "could_not_fill") {
    const link = await prisma.workspaceUploadLink.findFirst({
      where: { workspaceId: run.workspaceId, revokedAt: null },
      orderBy: { createdAt: "desc" },
      select: { tokenSealed: true },
    });
    if (link) {
      try {
        uploadLink = uploadLinkUrl(process.env.NEXTAUTH_URL, openSecret(link.tokenSealed));
      } catch (error) {
        // A changed encryption key: the email says to make a new link instead.
        logger.error("[auto-fill] Couldn't open the sealed upload link token", {
          error,
          workspaceId: run.workspaceId,
        });
      }
    }
  }

  for (const owner of owners) {
    const email = buildAutoFillEmail({
      kind,
      runKind: run.kind === "now" ? "now" : "week",
      workspaceName: workspace.name,
      workspaceId: run.workspaceId,
      posts,
      emptyTimes: run.emptyTimes,
      filesConsidered: run.filesConsidered,
      leftOutForChildren: run.leftOutForChildren,
      reconnect,
      uploadLink,
      // R7: the run's posting times were chosen in the workspace's zone.
      timeZone: usableTimeZone(owner.user.timeZone) ?? workspace.autoFillTimeZone,
    });
    const outcome = await sendEmailOutcome(
      { to: owner.user.email, ...email },
      {
        label: "auto-fill",
        idempotencyKey:
          kind === "could_not_fill"
            ? `auto-fill/${runId}/could-not-fill/${owner.userId}`
            : `auto-fill/${runId}/${owner.userId}`,
        throwOnRetryable: true,
      },
    );
    if (outcome.sent) result.sent++;
    else {
      result.failed++;
      logger.warn("[auto-fill] An email was not sent", { runId });
    }
  }

  if (result.sent > 0) {
    await prisma.autoFillRun.update({ where: { id: run.id }, data: { emailedAt: new Date() } });
  }
  return result;
}
