import { emailDateTime } from "@/server/notifications/emailTime";
import { workspaceLink } from "@/server/notifications/links";

/**
 * The three billing emails (21b): a failed card payment, a trial about to end
 * and a trial that ended. Pure builders; the webhook and the reminder job send
 * them through sendEmail. The subject carries the workspace name because an
 * owner can own several workspaces.
 */

/** Same table as limitReachedEmail.ts. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * S1: each email links to Settings, Plan on the app's own address
 * (NEXTAUTH_URL, as the other emails read it). The callers pass nothing, so
 * the address is read here when not given; without one the email keeps its
 * words and has no link. F4: through /go, so an owner of several workspaces
 * lands on this workspace's Plan whichever one is active.
 */
function planLink(workspaceId: string, appBaseUrl: string | null | undefined): string | null {
  const base = (appBaseUrl === undefined ? process.env.NEXTAUTH_URL : appBaseUrl)?.trim();
  return base
    ? `<a href="${escapeHtml(workspaceLink(workspaceId, "/settings#plan", base))}">Open Settings, Plan</a>`
    : null;
}

function html(lines: string[], workspaceId: string, appBaseUrl: string | null | undefined): string {
  const link = planLink(workspaceId, appBaseUrl);
  return [...lines, ...(link ? [link] : []), "— Vibe Socials"].map((line) => `<p>${line}</p>`).join("\n");
}

export function buildPaymentFailedEmail(
  params: { workspaceId: string; workspaceName: string },
  appBaseUrl?: string | null,
): { subject: string; html: string } {
  return {
    subject: `We could not charge your card for ${params.workspaceName}`,
    html: html(
      [
        `We could not charge your card for ${escapeHtml(params.workspaceName)}. Update it under Settings, Plan. Update your card soon, or posting will stop.`,
      ],
      params.workspaceId,
      appBaseUrl,
    ),
  };
}

export function buildTrialEndingEmail(
  params: {
    workspaceId: string;
    workspaceName: string;
    trialEndsAt: Date;
    /** The recipient's User.timeZone (R2-pages L4); without one the time is shown in UTC, labelled. */
    timeZone?: string | null;
  },
  appBaseUrl?: string | null,
): { subject: string; html: string } {
  return {
    subject: `Your Vibe Socials trial for ${params.workspaceName} ends soon`,
    html: html(
      [
        `<strong>${escapeHtml(params.workspaceName)}</strong>`,
        `Your free trial ends on ${emailDateTime(params.trialEndsAt, params.timeZone)}. Choose a plan under Settings, Plan.`,
      ],
      params.workspaceId,
      appBaseUrl,
    ),
  };
}

export function buildTrialEndedEmail(
  params: { workspaceId: string; workspaceName: string },
  appBaseUrl?: string | null,
): { subject: string; html: string } {
  return {
    subject: `Your Vibe Socials trial for ${params.workspaceName} has ended`,
    html: html(
      [
        `<strong>${escapeHtml(params.workspaceName)}</strong>`,
        // What the publish job does (inngest-functions.ts, PLAN_ENDED): a due post's
        // results fail, and Activity can retry them once a plan is active while the
        // files are kept (mediaRetention.ts: 30 days after the last post that used them ends).
        "Your free trial has ended, so posting has stopped. A scheduled post that comes due without a plan is marked failed. Once you choose a plan you can retry it from Activity, as long as its photos and videos are still kept: they are removed 30 days after the last post that used them is published, fails, is cancelled or isn't approved.",
      ],
      params.workspaceId,
      appBaseUrl,
    ),
  };
}
