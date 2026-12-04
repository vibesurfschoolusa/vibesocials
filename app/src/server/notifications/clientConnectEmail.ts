import type { Platform } from "@prisma/client";

import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { pinterestApiEnv } from "@/lib/pinterestApi";
import { guideNote } from "@/lib/platformGuides";
import { platformLabel } from "@/lib/platforms";
import { sendEmail } from "@/server/notifications/email";
import { emailDate } from "@/server/notifications/emailTime";
import { workspaceLink } from "@/server/notifications/links";

/**
 * Fix round 1, F4 (R1 M4): a client who connects an account through the
 * workspace's connect link (/c/<token>) is not the owner, so the owner would
 * not know. Every owner gets one email per successful connect, sent by the
 * connect-link callback wrapper (server/connectLink/callback.ts). A first
 * Google Business Profile connect starts without a business location, and
 * posts to Google fail until one is chosen, so that email says so; a
 * reconnect keeps the chosen location (R2-pages L6), so its email does not.
 * R10-client-journey L2: when LinkedIn answered the sign-in with the end date
 * the connection already had (same_end), posts after that date still fail, so
 * the email says that instead of that posts can go out.
 */

/** Minimal HTML-entity escaper (same table as the other email builders). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildClientConnectEmail(params: {
  platform: Platform;
  workspaceId: string;
  workspaceName: string;
  /** `process.env.NEXTAUTH_URL`. Null renders the email with no link. */
  appBaseUrl: string | null;
  /** Google Business Profile only: the connection already has its business location. */
  locationChosen?: boolean;
  /** The sign-in kept the connection's end date: that date, as the recipient reads it. */
  keptEndDate?: string;
  /** The server's Pinterest mode (pinterestApiEnv() === "sandbox"). */
  pinterestTestMode?: boolean;
}): { subject: string; html: string } {
  const label = platformLabel(params.platform);
  const platform = escapeHtml(label);
  const workspace = escapeHtml(params.workspaceName);
  const needsLocation = params.platform === "google_business_profile" && !params.locationChosen;
  const base = params.appBaseUrl || null;

  // R75: what the platform allows today, where its review is still open, in
  // place of "posts can go there now" (the same notes /help shows). LinkedIn's
  // note is about connecting, which has just worked, so it is not repeated.
  const openReview =
    params.platform === "linkedin"
      ? undefined
      : guideNote(params.platform, { pinterestTestMode: params.pinterestTestMode === true });
  const caution = openReview ? `<p>${escapeHtml(openReview)}</p>` : "";
  const connected = `Your client connected <strong>${platform}</strong> to <strong>${workspace}</strong> through your connect link.`;
  const what = needsLocation
    ? `<p>${connected}</p>`
    : params.keptEndDate
      ? `<p>${connected} ${platform} kept the end date ${escapeHtml(params.keptEndDate)}; posts due after it fail until it is reconnected after that date.</p>`
      : caution
        ? `<p>${connected}</p>`
        : `<p>${connected} Posts in ${workspace} can go to ${platform} now.</p>`;
  const location = needsLocation
    ? "<p>Before posts can go to Google, choose the business location: open Settings, Connections and pick it under Google Business Profile. Until then, posts to Google fail.</p>"
    : "";
  const link = base
    ? `<p><a href="${escapeHtml(workspaceLink(params.workspaceId, "/settings#connections", base))}">Open Settings, Connections</a></p>`
    : "<p>Open Settings, Connections in Vibe Socials to see it.</p>";

  return {
    subject: `${params.workspaceName.replace(/[\r\n]+/g, " ").trim()}: your client connected ${label}`,
    html: [what, caution, location, link, "<p>— Vibe Socials</p>"].filter((part) => part !== "").join("\n"),
  };
}

/** Whether the workspace's Google connection has a business location (metadata.locationName). */
async function googleLocationChosen(workspaceId: string): Promise<boolean> {
  const connection = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform: "google_business_profile" } },
    select: { metadata: true },
  });
  const metadata = connection?.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const name = (metadata as Record<string, unknown>).locationName;
  return typeof name === "string" && name.trim() !== "";
}

/** The connection's stored end date (the one the sign-in kept), or null. */
async function storedEndDate(workspaceId: string, platform: Platform): Promise<Date | null> {
  const connection = await prisma.socialConnection.findUnique({
    where: { workspaceId_platform: { workspaceId, platform } },
    select: { expiresAt: true },
  });
  return connection?.expiresAt ?? null;
}

/** How long the owners' email may run before the caller carries on (as uploadLink.ts and reviewLink.ts). */
const NOTIFY_TIMEOUT_MS = 5_000;

type ClientConnectNotice = { workspaceId: string; platform: Platform; sameEnd?: boolean };

/**
 * Email every owner of the workspace. Never throws: the connect already
 * succeeded. It stops waiting after 5 seconds (the Resend call has no timeout
 * of its own); the callers run it after the response (R72).
 * `sameEnd`: the callback's same_end flag (the sign-in kept the end date).
 */
export async function notifyOwnersOfClientConnect(params: ClientConnectNotice): Promise<void> {
  const work = sendClientConnectEmails(params);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), NOTIFY_TIMEOUT_MS);
  });
  try {
    if ((await Promise.race([work, timeout])) === "timeout") {
      logger.error("[connect-link] Emailing the owners about a client connect took too long; carrying on", {
        workspaceId: params.workspaceId,
        platform: params.platform,
        timeoutMs: NOTIFY_TIMEOUT_MS,
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

async function sendClientConnectEmails(params: ClientConnectNotice): Promise<void> {
  try {
    const [workspace, owners] = await Promise.all([
      prisma.workspace.findUnique({ where: { id: params.workspaceId }, select: { name: true } }),
      prisma.workspaceMember.findMany({
        where: { workspaceId: params.workspaceId, role: "owner" },
        select: { user: { select: { id: true, email: true, timeZone: true } } },
      }),
    ]);
    if (!workspace) return;

    const locationChosen =
      params.platform === "google_business_profile" && (await googleLocationChosen(params.workspaceId));
    const keptEnd = params.sameEnd ? await storedEndDate(params.workspaceId, params.platform) : null;
    for (const owner of owners) {
      const email = buildClientConnectEmail({
        platform: params.platform,
        workspaceId: params.workspaceId,
        workspaceName: workspace.name,
        appBaseUrl: process.env.NEXTAUTH_URL || null,
        locationChosen,
        pinterestTestMode: pinterestApiEnv() === "sandbox",
        ...(keptEnd ? { keptEndDate: emailDate(keptEnd, owner.user.timeZone) } : {}),
      });
      await sendEmail({ to: owner.user.email, ...email }, { label: "client-connect" });
    }
  } catch (error) {
    logger.error("[connect-link] Couldn't email the owners about a client connect (ignored)", {
      workspaceId: params.workspaceId,
      platform: params.platform,
      error,
    });
  }
}
