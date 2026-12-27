import type { Platform } from "@prisma/client";

import { prisma } from "@/lib/db";
import { googleLocationMissing } from "@/lib/googleLocation";
import { logger } from "@/lib/logger";
import { platformLabel } from "@/lib/platforms";
import { graphemeCount, truncateGraphemes } from "@/lib/truncate";
import { openSecret } from "@/lib/tokenCrypto";
import { uploadLinkUrl } from "@/lib/uploadLink";
import { platformsForFile, usableOf } from "@/server/autoFill/book";
import { countLeftOutFiles, countUnusedGifs, type LeftOutFiles } from "@/server/autoFill/pool";
import { sendEmailOutcome } from "@/server/notifications/email";
import { emailDateTime, usableTimeZone } from "@/server/notifications/emailTime";
import { workspaceLink } from "@/server/notifications/links";
import { htmlToPlainText } from "@/server/notifications/plainText";

/**
 * The email owners get after a weekly auto-fill run (or "Fill the next 7 days
 * now"): what was booked and what needs their attention. buildAutoFillEmail is
 * the pure builder (tested); sendAutoFillEmails loads the run and sends.
 */

export type AutoFillEmailKind = "booked" | "nothing_came_in" | "nothing_booked" | "could_not_fill";

const CAPTION_CUT = 60;

const NONE_LEFT_OUT: LeftOutFiles = { videosWithoutStills: 0, needApproval: 0, noPlatform: 0 };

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
  /** `photos`: how many the post has, for one with several. */
  posts: { at: Date; caption: string; photos?: number }[];
  emptyTimes: number;
  /** The new files the run looked at (the run row's filesConsidered). */
  filesConsidered: number;
  leftOutForChildren: number;
  /** Files this run marked as left out because the AI could not read them. */
  leftOutUnreadable: number;
  /** Unused GIFs in the library, which auto-fill never uses (nothing_came_in only). */
  unusedGifs: number;
  /** New files the run passed over, by reason; all 0 when no posting time was left empty. */
  leftOut: LeftOutFiles;
  reconnect: Platform[];
  /** Google is ticked and connected, but no business location was chosen, so it was left out. */
  googleNeedsLocation: boolean;
  /** No ticked platform has a working connection (nothing_booked only). */
  noUsablePlatform: boolean;
  /** A Fill now found no free posting time (nothing_booked only). */
  noFreeTimes: boolean;
  /** The AI refused every request to look at the new files (could_not_fill only). */
  noneReadable: boolean;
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
  const unreadableLine = () => {
    const k = params.leftOutUnreadable;
    return `<p>${k} file${plural(k)} could not be read, so ${k === 1 ? "it was" : "they were"} left out of auto-fill. To have ${k === 1 ? "it" : "them"} tried again, press Undo on ${k === 1 ? "it" : "them"} in Media.</p>`;
  };
  // Not named or marked: a provider that refuses every file may be the one at fault.
  const noneReadableLines = () => [
    "<p>The AI refused the new photos and videos, so none could be picked. One or more may be damaged or in a format it can't open.</p>",
    "<p>Add new ones, or check the files in Media and delete the ones that don't open. If they all open, press Fill the next 7 days now in Settings, Weekly auto-fill, later.</p>",
  ];
  const reconnectLines = () => [
    ...params.reconnect.map(
      (p) =>
        `<p>${escapeHtml(platformLabel(p))} needs reconnecting, so it was left out. Reconnect it in Settings, Connections.</p>`,
    ),
    ...(params.googleNeedsLocation
      ? [
          `<p>${escapeHtml(platformLabel("google_business_profile"))} has no business location chosen, so it was left out. Choose one in Settings, Connections.</p>`,
        ]
      : []),
  ];
  const { videosWithoutStills, needApproval, noPlatform } = params.leftOut;
  const anyLeftOut = videosWithoutStills + needApproval + noPlatform > 0;
  const leftOutLines = () => {
    const out: string[] = [];
    const were = (k: number, noun: string) => `${k} ${noun}${plural(k)} ${k === 1 ? "was" : "were"} left out because`;
    const them = (k: number) => (k === 1 ? "it" : "them");
    if (noPlatform > 0) {
      out.push(
        `<p>${were(noPlatform, "file")} none of your working auto-fill platforms can take ${them(noPlatform)}. Tick or connect another platform in Settings, or post ${them(noPlatform)} yourself from Create.</p>`,
      );
    }
    if (needApproval > 0) {
      out.push(
        `<p>${were(needApproval, "file")} a team member added ${them(needApproval)} and posts need an owner's approval. You can post ${them(needApproval)} yourself from Create.</p>`,
      );
    }
    if (videosWithoutStills > 0) {
      const k = videosWithoutStills;
      out.push(
        `<p>${were(k, "video")} auto-fill has no still pictures of ${them(k)} to look at. Open Media so Vibe Socials can try to make them, or post ${them(k)} yourself from Create.</p>`,
      );
    }
    return out;
  };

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
            `<li>${escapeHtml(emailDateTime(p.at, params.timeZone))}  ${p.photos ? `${p.photos} photos  ` : ""}&quot;${escapeHtml(firstLine(p.caption))}&quot;</li>`,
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
        lines.push(`<p>Only ${f} new file${plural(f)} ${anyLeftOut ? "could be used" : "came in"}, so ${empty}</p>`);
        lines.push(...leftOutLines());
        lines.push(uploadLine());
      } else {
        lines.push(`<p>${empty}</p>`);
        lines.push(...leftOutLines());
      }
    }
    if (params.leftOutForChildren > 0) lines.push(childrenLine());
    lines.push(...reconnectLines());
  } else if (kind === "nothing_came_in") {
    // Review 2026-12-25: "none came in" only when that is true.
    if (anyLeftOut) {
      subject =
        params.runKind === "week"
          ? `Nothing was booked for next week for ${workspaceName}`
          : `Nothing was booked for the next 7 days for ${workspaceName}`;
      lines.push("<p>None of the new photos and videos could be used, so nothing was booked.</p>");
      lines.push(...leftOutLines());
    } else {
      subject = `No new photos or videos for ${workspaceName}`;
      lines.push("<p>No new photos or videos came in, so nothing was booked.</p>");
    }
    if (params.unusedGifs > 0) {
      const g = params.unusedGifs;
      lines.push(
        `<p>Auto-fill doesn't use GIFs, so your ${g} unused GIF${plural(g)} ${g === 1 ? "was" : "were"} left out.</p>`,
      );
    }
    lines.push(uploadLine());
    if (params.leftOutForChildren > 0) lines.push(childrenLine());
    lines.push(...reconnectLines());
  } else if (kind === "nothing_booked") {
    subject =
      params.runKind === "week"
        ? `Nothing was booked for next week for ${workspaceName}`
        : `Nothing was booked for the next 7 days for ${workspaceName}`;
    const f = params.filesConsidered;
    lines.push(
      params.noFreeTimes
        ? "<p>There are no free posting times in the next 7 days. Add posting times in Settings, Posting times.</p>"
        : `<p>${f} new file${plural(f)} came in, but nothing was booked.</p>`,
    );
    const reasons: string[] = [];
    if (params.noUsablePlatform) {
      reasons.push(
        params.googleNeedsLocation
          ? "<p>None of the platforms ticked in Settings, Weekly auto-fill is ready to post to.</p>"
          : "<p>None of the platforms ticked in Settings, Weekly auto-fill is connected. Connect one in Settings, Connections.</p>",
      );
    }
    if (params.leftOutForChildren > 0) reasons.push(childrenLine());
    reasons.push(...leftOutLines());
    reasons.push(...reconnectLines());
    // The no-free-times line is itself the reason and the step to take.
    if (reasons.length === 0 && !params.noFreeTimes) {
      reasons.push("<p>Check Settings, Weekly auto-fill, then press Fill the next 7 days now.</p>");
    }
    lines.push(...reasons);
  } else if (params.runKind === "now") {
    subject = `The next 7 days couldn't be filled for ${workspaceName}`;
    lines.push(
      ...(params.noneReadable
        ? noneReadableLines()
        : [
            "<p>Vibe Socials couldn't fill the next 7 days. Try Fill the next 7 days now again later in Settings, Weekly auto-fill.</p>",
          ]),
    );
    if (n > 0) {
      lines.push(
        `<p>${n} post${plural(n)} ${n === 1 ? "was" : "were"} booked before it stopped. You can see ${n === 1 ? "it" : "them"} in the Queue.</p>`,
      );
    }
  } else {
    subject = `Next week couldn't be filled for ${workspaceName}`;
    lines.push(
      ...(params.noneReadable
        ? noneReadableLines()
        : [
            "<p>Vibe Socials couldn't fill next week automatically. Try Fill the next 7 days now in Settings, Weekly auto-fill.</p>",
          ]),
    );
  }

  if (params.leftOutUnreadable > 0) lines.push(unreadableLine());

  lines.push("<p>— Vibe Socials</p>");
  const html = lines.join("\n");
  return { subject, html, text: htmlToPlainText(html) };
}

/**
 * R17: which email a finished run sends, or null for none. Posts it holds are
 * always announced. A run that holds none sends nothing_came_in when no file
 * came in and nothing_booked when files came in; a Fill now with no free time
 * gets nothing_booked too (the owner pressed it and was promised an email),
 * while a week the owner already filled stays silent. A run whose every post
 * was cancelled before this email sends nothing: the owner has seen them.
 */
function emailKind(
  run: { kind: string; filesConsidered: number; postsBooked: number },
  postCount: number,
  options: { couldNotFill?: true; noFreeTimes?: true },
): AutoFillEmailKind | null {
  if (options.couldNotFill) return "could_not_fill";
  if (postCount > 0) return "booked";
  if (run.postsBooked > 0) return null;
  if (options.noFreeTimes) return run.kind === "now" ? "nothing_booked" : null;
  return run.filesConsidered === 0 ? "nothing_came_in" : "nothing_booked";
}

/** The files this run left out as unreadable: marked with its creation time (leaveOutUnreadable, autoFill/run.ts). */
function countUnreadable(run: { workspaceId: string; createdAt: Date }): Promise<number> {
  return prisma.mediaItem.count({
    where: { workspaceId: run.workspaceId, deletedAt: null, autoFillSkippedAt: run.createdAt },
  });
}

/**
 * Emails every owner of the run's workspace. `couldNotFill` sends the failure
 * email instead (its own idempotency key, so it never collides with a booked
 * email of the same run), and with `noneReadable` it says the AI refused the
 * new files; `noFreeTimes` says the run found no free posting time. Throws on a transient send failure (throwOnRetryable) so the calling
 * Inngest step retries; owners already sent are no-ops then, because Resend
 * drops a repeated idempotency key.
 */
export async function sendAutoFillEmails(
  runId: string,
  options: { couldNotFill?: true; noFreeTimes?: true; noneReadable?: true } = {},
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
    select: { scheduledFor: true, baseCaption: true, _count: { select: { media: true } } },
  });
  const posts = rows.flatMap((row) =>
    row.scheduledFor ? [{ at: row.scheduledFor, caption: row.baseCaption ?? "", photos: row._count.media || undefined }] : [],
  );

  const kind = emailKind(run, posts.length, options);
  if (!kind) return result;

  const owners = await prisma.workspaceMember.findMany({
    where: { workspaceId: run.workspaceId, role: "owner" },
    select: { userId: true, user: { select: { email: true, timeZone: true } } },
  });
  if (owners.length === 0) return result;

  // The ticked platforms' connections: which need reconnecting, and whether
  // any works at all (the run books only to those, as bookForRun reads them).
  const connections =
    kind === "could_not_fill"
      ? []
      : await prisma.socialConnection.findMany({
          where: { workspaceId: run.workspaceId, platform: { in: workspace.autoFillPlatforms } },
          select: { platform: true, needsReconnect: true, metadata: true },
        });
  const reconnect = connections.flatMap((c) => (c.needsReconnect ? [c.platform] : []));
  const googleNeedsLocation = connections.some((c) => !c.needsReconnect && googleLocationMissing(c));
  const usable = usableOf(connections);
  const noUsablePlatform = usable.size === 0;
  // Only where a posting time stayed empty; with no usable platform the email
  // names that instead of every file.
  const leftOut =
    kind === "could_not_fill" || options.noFreeTimes || (kind === "booked" && run.emptyTimes === 0)
      ? NONE_LEFT_OUT
      : await countLeftOutFiles(
          run.workspaceId,
          new Date(),
          (file) => noUsablePlatform || platformsForFile(workspace.autoFillPlatforms, usable, file).length > 0,
        );

  const leftOutUnreadable = await countUnreadable(run);
  const unusedGifs = kind === "nothing_came_in" ? await countUnusedGifs(run.workspaceId, new Date()) : 0;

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
      leftOutUnreadable,
      unusedGifs,
      leftOut,
      reconnect,
      googleNeedsLocation,
      noUsablePlatform,
      noFreeTimes: options.noFreeTimes === true,
      noneReadable: options.noneReadable === true,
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
