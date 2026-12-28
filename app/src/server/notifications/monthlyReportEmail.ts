import { formatNumber } from "@/lib/formatNumber";
import { LISTING_NOT_LOADED } from "@/lib/listingMetrics";
import { REPORT_UTC_NOTE, monthLabel, numberLine, type MonthlyReport } from "@/lib/monthlyReport";
import { countWord } from "@/lib/plural";
import { emailSettingsLine, workspaceLink } from "@/server/notifications/links";

/**
 * The monthly report email (18b), sent by the `monthly-report-email` cron to a
 * workspace's owners. Pure builder (tested); transport is sendEmail(). It
 * states the report object's own numbers, so the email and the page agree.
 * It never carries the client review link or its token: only whether one is on.
 */

/** Minimal HTML-entity escaper (same table as reconnectEmail.ts). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The listing's four numbers, labelled as the report page labels them. */
const LISTING_LINES = [
  { key: "views", label: "Views (Search and Maps)" },
  { key: "calls", label: "Calls" },
  { key: "directionRequests", label: "Direction requests" },
  { key: "websiteClicks", label: "Website clicks" },
] as const;

export function buildMonthlyReportEmail(params: {
  report: MonthlyReport;
  /** The links open this workspace through /go (F4). */
  workspaceId: string;
  /** `process.env.NEXTAUTH_URL`. Null renders the email with no link. */
  appBaseUrl: string | null;
  /** The workspace has an active client review link. */
  hasClientLink: boolean;
}): { subject: string; html: string } {
  const { report } = params;
  const month = monthLabel(report.month);
  const name = escapeHtml(report.workspaceName);
  const lines: string[] = [];

  if (report.logoUrl) {
    // The white backing keeps a dark logo on a transparent background visible when a
    // mail app darkens the email. Outlook for Windows ignores max-height but obeys the
    // height attribute; width is left out, as the stored logo's shape is not known here.
    // The CSS height:auto overrides the attribute elsewhere, so a small logo is never enlarged.
    lines.push(
      `<img src="${escapeHtml(report.logoUrl)}" alt="${name}" height="48" style="height:auto;max-height:48px;width:auto;background:#ffffff;padding:4px;border-radius:6px">`,
    );
  }
  lines.push(`<p>Here is the report for <strong>${name}</strong> for ${escapeHtml(month)}.</p>`);
  // R105-B: as the report page says it.
  lines.push(`<p>${REPORT_UTC_NOTE}</p>`);

  lines.push(`<p>Posts published: ${formatNumber(report.postCount)}</p>`);
  if (report.totals.resultsByPlatform.length > 0) {
    const items = report.totals.resultsByPlatform.map(
      (entry) => `<li>${escapeHtml(entry.platform)}: ${formatNumber(entry.count)}</li>`,
    );
    lines.push(`<p>Posts per platform:</p>`, `<ul>\n${items.join("\n")}\n</ul>`);
  }
  if (report.totals.numbers.length > 0) {
    const items = report.totals.numbers.map((total) => `<li>${escapeHtml(numberLine(total))}</li>`);
    lines.push(`<ul>\n${items.join("\n")}\n</ul>`);
    if (report.postCount > report.posts.length) {
      lines.push(`<p>The numbers cover the ${formatNumber(report.posts.length)} most recent ${countWord(report.posts.length, "post", "posts")}.</p>`);
    }
  }

  if (report.listing) {
    const { listing } = report;
    lines.push(`<p><strong>Google listing</strong></p>`);
    const from = listing.title ? `From Google, for ${escapeHtml(listing.title)}. ` : "";
    lines.push(
      `<p>${from}Numbers for ${formatNumber(listing.daysCovered)} of ${formatNumber(listing.daysCounted)} ${countWord(
        listing.daysCounted,
        "day",
        "days",
      )}${listing.partial ? " so far" : ""}.</p>`,
    );
    const items = LISTING_LINES.map(({ key, label }) => `<li>${label}: ${formatNumber(listing.totals[key])}</li>`);
    lines.push(`<ul>\n${items.join("\n")}\n</ul>`);
  }
  if (report.listingProblem === "no-numbers") {
    lines.push(`<p><strong>Google listing</strong></p>`, "<p>Google has no numbers for this month.</p>");
  } else if (report.listingProblem) {
    lines.push(`<p><strong>Google listing</strong></p>`);
    lines.push(
      `<p>${LISTING_NOT_LOADED} ${
        report.listingProblem === "connection"
          ? "Check Google Business Profile under Connections in Settings."
          : "Open the report to see them."
      }</p>`,
    );
  }

  // Trim a trailing slash so "https://host/" never yields "https://host//reports".
  const base = params.appBaseUrl ? params.appBaseUrl.replace(/\/+$/, "") : null;
  if (base) {
    const href = escapeHtml(
      workspaceLink(params.workspaceId, `/reports?month=${encodeURIComponent(report.month)}`, base),
    );
    lines.push(
      `<p><a href="${href}" style="display:inline-block;padding:10px 16px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px">Open the report</a></p>`,
    );
  } else {
    lines.push(`<p>Open Reports in Vibe Socials to see the full report.</p>`);
  }
  if (params.hasClientLink) {
    lines.push(`<p>Your client can open the same report from their client review link.</p>`);
  }

  lines.push(
    emailSettingsLine({
      action: 'turn off "Email me the monthly report"',
      workspaceId: params.workspaceId,
      appBaseUrl: base,
    }),
  );
  lines.push(`<p>— Vibe Socials</p>`);

  return { subject: `${report.workspaceName}: your report for ${month}`, html: lines.join("\n") };
}
