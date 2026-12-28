import { formatNumber } from "@/lib/formatNumber";
import { reviewsLocationHref } from "@/lib/needsYou";
import { countWord } from "@/lib/plural";
import type { CallsLastWeek, LastWeek, ReviewsLastWeek } from "@/server/mondayEmail/lastWeek";
import type { NewReviewCount } from "@/server/newReviewCounts";
import { emailSettingsLine, workspaceLink } from "@/server/notifications/links";

/**
 * The Monday email: what last week brought, sent by the `monday-email` cron to
 * a workspace's owners. Pure builder (tested); it says only what was read, so a
 * number Google didn't give is a sentence or left out, never a zero.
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

/** "21 to 27 December", "28 December to 3 January", from two YYYY-MM-DD days. */
function dayRange(first: string, last: string): string {
  const [from, to] = [first, last].map((key) => {
    const date = new Date(`${key}T00:00:00.000Z`);
    return { day: date.getUTCDate(), month: date.toLocaleDateString("en-US", { timeZone: "UTC", month: "long" }) };
  });
  return `${from.day}${from.month === to.month ? "" : ` ${from.month}`} to ${to.day} ${to.month}`;
}

/** "2 new reviews", "50 or more new reviews"; `one` and `many` are the words after the number. */
function counted({ count, atLeast }: NewReviewCount, one: string, many: string): string {
  return atLeast ? `${formatNumber(count)} or more ${many}` : `${formatNumber(count)} ${countWord(count, one, many)}`;
}

/** None seen, but Google may have more: how many is not known. */
const unknown = ({ count, atLeast }: NewReviewCount) => count === 0 && atLeast;

function newReviewsLine({ week, before }: Extract<ReviewsLastWeek, { state: "read" }>): string | null {
  if (unknown(week)) return null;
  const line = week.count === 0 ? "No new Google reviews" : counted(week, "new Google review", "new Google reviews");
  if (unknown(before) || (week.count === 0 && before.count === 0)) return line;
  const earlier = before.count === 0 ? "none" : `${formatNumber(before.count)}${before.atLeast ? " or more" : ""}`;
  return `${line} (${earlier} the week before)`;
}

/** Many listings have no phone number, so weeks without any call say nothing. */
const hasCalls = (calls: CallsLastWeek): calls is Extract<CallsLastWeek, { state: "read" }> =>
  calls.state === "read" && (calls.count > 0 || (calls.before ?? 0) > 0);

/** Names the listing unless it has the business's own name: with several, the reader could take the calls for another. */
function callsLine(calls: Extract<CallsLastWeek, { state: "read" }>, businessName: string): string {
  const count = calls.count === 0 ? "No calls" : `${formatNumber(calls.count)} ${countWord(calls.count, "call", "calls")}`;
  const listing = calls.title && calls.title !== businessName ? ` for ${calls.title}` : "";
  const before = calls.before === null ? "" : ` (${calls.before === 0 ? "none" : formatNumber(calls.before)} the week before)`;
  return `${count} from Google${listing} from ${dayRange(calls.firstDay, calls.lastDay)}${before}. Google sends these numbers a few days late.`;
}

function problemLine(reviews: ReviewsLastWeek, calls: CallsLastWeek): string | null {
  const problems = [
    reviews.state === "problem" ? { what: "reviews", problem: reviews.problem } : null,
    calls.state === "problem" ? { what: "calls", problem: calls.problem } : null,
  ].filter((each) => each !== null);
  if (problems.length === 0) return null;
  const line = `Your Google ${problems.map((each) => each.what).join(" and ")} couldn't be loaded this time.`;
  return problems.some((each) => each.problem === "connection")
    ? `${line} Check Google Business Profile under Connections in Settings.`
    : line;
}

function buttonOf(answerAt: string | null, hasLocation: boolean): { label: string; path: string } {
  // Opened on that location: the Reviews page alone shows the one last picked in the browser.
  if (answerAt) return { label: "Answer your reviews", path: reviewsLocationHref(answerAt) };
  if (hasLocation) return { label: "Ask for a review", path: "/reviews/ask" };
  return { label: "Open Vibe Socials", path: "/" };
}

/** Null when the week has nothing to tell: then no email goes out. A problem alone is the daily problems email's. */
export function buildMondayEmail(params: {
  week: LastWeek;
  workspaceName: string;
  /** The links open this workspace through /go (F4). */
  workspaceId: string;
  /** `process.env.NEXTAUTH_URL`. Null renders the email with no button. */
  appBaseUrl: string | null;
}): { subject: string; html: string } | null {
  const { posts, reviews, calls, hasLocation, firstDay, lastDay } = params.week;
  const read = reviews.state === "read" ? reviews : null;
  const toAnswer = read?.toAnswer.count ?? 0;
  const newReviews = read?.week.count ?? 0;
  if (posts === 0 && newReviews === 0 && (read?.before.count ?? 0) === 0 && toAnswer === 0 && !hasCalls(calls)) return null;

  const dates = dayRange(firstDay, lastDay);
  const items = [
    posts === 0 ? "No posts published" : `${formatNumber(posts)} ${countWord(posts, "post", "posts")} published`,
    read ? newReviewsLine(read) : null,
    hasCalls(calls) ? callsLine(calls, params.workspaceName) : null,
    read && toAnswer > 0 ? counted(read.toAnswer, "Google review to answer", "Google reviews to answer") : null,
  ].filter((item) => item !== null);
  const lines = [
    `<p>Last week at <b>${escapeHtml(params.workspaceName)}</b>, ${dates}:</p>`,
    // No line breaks between the items: the plain-text part would show them as blank lines.
    `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`,
  ];

  if (read && read.failed > 0) {
    lines.push(
      `<p>Couldn't read the reviews of ${formatNumber(read.failed)} ${countWord(read.failed, "location", "locations")} this time, so they aren't counted here.</p>`,
    );
  }
  if (read && read.omitted > 0) {
    lines.push(
      `<p>${formatNumber(read.omitted)} more ${countWord(read.omitted, "location wasn't checked, so its", "locations weren't checked, so their")} reviews aren't counted here.</p>`,
    );
  }
  const problem = problemLine(reviews, calls);
  if (problem) lines.push(`<p>${problem}</p>`);

  if (params.appBaseUrl) {
    const button = buttonOf(read?.answerAt ?? null, hasLocation);
    const href = escapeHtml(workspaceLink(params.workspaceId, button.path, params.appBaseUrl));
    lines.push(
      `<p><a href="${href}" style="display:inline-block;padding:10px 16px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px">${button.label}</a></p>`,
    );
  }
  lines.push(
    emailSettingsLine({
      action: 'turn off "Email me on Mondays what last week brought"',
      workspaceId: params.workspaceId,
      appBaseUrl: params.appBaseUrl,
    }),
    `<p>— Vibe Socials</p>`,
  );

  const parts = [
    posts > 0 ? `${formatNumber(posts)} ${countWord(posts, "post", "posts")}` : null,
    read && newReviews > 0 ? counted(read.week, "new review", "new reviews") : null,
  ].filter((part) => part !== null);
  const subject =
    parts.length > 0 ? `${params.workspaceName} last week: ${parts.join(", ")}` : `${params.workspaceName}: last week, ${dates}`;
  return { subject, html: lines.join("\n") };
}
