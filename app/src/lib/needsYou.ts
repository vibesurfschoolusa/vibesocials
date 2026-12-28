/**
 * The dashboard's "Needs you" card (N1): what wants the owner today, from the
 * GET /api/dashboard/summary counts plus the browser's one reviews call.
 * Pure, so the sentences and their order are tested without a page.
 */

export interface DashboardSummary {
  problemsLast7Days: number;
  /** Null for a member: only an owner decides approvals. */
  awaitingYourApproval: number | null;
  clientChangesRequested: number;
  nextScheduled: { scheduledFor: string; platformCount: number } | null;
  /**
   * F4: the workspace's name when its Google connection has no business
   * location yet (owners only; null otherwise). Optional: an older server's
   * answer has no such field.
   */
  chooseGoogleLocation?: string | null;
  /**
   * R5-new-customer L6: false when billing is on and the workspace's plan does
   * not include Add many. Optional: absent (an older server) keeps Add many.
   */
  addManyIncluded?: boolean;
  /**
   * R109-G: for a person in more than one workspace, this one's name and how
   * many of the others need attention (lib/needsYou.ts needsAttentionRows, as
   * the all-workspaces page marks them); null for one workspace or when they
   * couldn't be read. Optional: an older server's answer has no such field.
   */
  otherWorkspaces?: { workspaceName: string; needingAttention: number } | null;
  /**
   * 2026-12-28: customers to remind about a review, as many as "Remind once"
   * on /reviews/ask shows. Optional: absent when it couldn't be counted, from
   * an older server, and in the all-workspaces overview, which doesn't mark
   * another workspace for them.
   */
  reviewReminders?: number;
}

/** The rows that ask the person to act, in the card's order (not the next-post or Add many line). */
export const NEEDS_ATTENTION_KINDS = [
  "google_location",
  "reviews",
  "review_reminders",
  "problems",
  "approvals",
  "client_changes",
] as const;

export type NeedsYouRowKind =
  | (typeof NEEDS_ATTENTION_KINDS)[number]
  | "other_workspaces"
  | "next_post"
  | "add_many";

export interface NeedsYouRow {
  kind: NeedsYouRowKind;
  text: string;
  href: string;
}

export interface NeedsYouCard {
  /** "Needs you", or "You're all caught up" (naming the workspace when the person has more than one). */
  title: string;
  /** Nothing in this workspace asks for action. */
  caughtUp: boolean;
  rows: NeedsYouRow[];
}

/** The URL of Activity's "Had a problem" tab (built in N3). */
export const PROBLEMS_HREF = "/activity?show=problems";

/** The same date and time format as the Queue's cards, in the browser's time zone. */
export function formatNextPostTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * How many reviews in a GET /api/reviews answer have no reply; null when the
 * answer is not a list of reviews, so the card shows no row rather than a 0.
 */
export function reviewsNeedingReply(body: unknown): number | null {
  if (!body || typeof body !== "object") return null;
  const reviews = (body as { reviews?: unknown }).reviews;
  if (!Array.isArray(reviews)) return null;
  return reviews.filter((review) => !(review as { reviewReply?: unknown } | null)?.reviewReply).length;
}

/**
 * WA (30 Nov): the most locations GET /api/reviews/waiting counts in one load
 * (each is its own Google reviews fetch). Here, beside the line that says so.
 */
export const WAITING_LOCATIONS_MAX = 10;

/**
 * The watched locations among the listed ones, in listing order: the one
 * reader for the waiting count (server/googleReviews.ts watchedLocationNames)
 * and Settings' ticks, so the two never disagree. No choice (null) means all,
 * and so does a choice the login lists none of (WA fix round 1: a reconnect
 * with another Google account keeps the list, and counting nothing would hide
 * every waiting review).
 */
export function watchedAmong(listed: readonly string[], watched: readonly string[] | null): string[] {
  if (!watched) return [...listed];
  const wanted = new Set(watched);
  const overlap = listed.filter((name) => wanted.has(name));
  return overlap.length > 0 ? overlap : [...listed];
}

/** A GET /api/reviews/waiting answer, as the card reads it. */
export interface WaitingReviews {
  total: number;
  /** The counted locations, in listing order (a member's: the saved one only). */
  locations: { locationName: string; title: string; waiting: number }[];
  /** Watched locations past WAITING_LOCATIONS_MAX, not counted. */
  omitted: number;
  /** Watched locations whose reviews failed to load, so were not checked either. */
  failed: number;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** The answer, or null when it is not one (an error body), so the card shows no row rather than a 0. */
export function waitingReviewsFrom(body: unknown): WaitingReviews | null {
  if (!body || typeof body !== "object") return null;
  const { total, locations, omitted } = body as Record<string, unknown>;
  if (!isCount(total) || !isCount(omitted) || !Array.isArray(locations)) return null;
  const read: WaitingReviews["locations"] = [];
  for (const location of locations) {
    const { locationName, title, waiting } = (location ?? {}) as Record<string, unknown>;
    if (typeof locationName !== "string" || typeof title !== "string" || !isCount(waiting)) return null;
    read.push({ locationName, title, waiting });
  }
  // An old server during a release sends no `failed`: that reads as none failed.
  const failedRaw = (body as Record<string, unknown>).failed;
  return { total, locations: read, omitted, failed: isCount(failedRaw) ? failedRaw : 0 };
}

/** The Reviews page opened on one location; only its resource name goes in the URL. */
export function reviewsLocationHref(locationName: string): string {
  return `/reviews?${new URLSearchParams({ location: locationName }).toString()}`;
}

const reviewsWord = (n: number) => (n === 1 ? "Google review" : "Google reviews");

/**
 * The reviews row. A member's reads as it always has (the saved location
 * only, R25); an owner's names the one location with waiting reviews, or
 * counts the locations, and links to the first one.
 */
function reviewsRow(reviews: number | WaitingReviews | null, role: "owner" | "member"): NeedsYouRow | null {
  if (role === "owner" && reviews !== null && typeof reviews !== "number" && reviews.omitted + reviews.failed > 0) {
    return partlyCheckedRow(reviews);
  }
  const total = typeof reviews === "number" ? reviews : (reviews?.total ?? 0);
  if (total <= 0) return null;
  if (typeof reviews === "number" || reviews === null || role === "member") {
    return { kind: "reviews", text: total === 1 ? "1 Google review needs a reply" : `${total} Google reviews need a reply`, href: "/reviews" };
  }
  const waitingAt = reviews.locations.filter((location) => location.waiting > 0);
  const where = waitingAt.length === 1 ? waitingAt[0].title : `${waitingAt.length} locations`;
  return {
    kind: "reviews",
    text: `${total} ${reviewsWord(total)} waiting at ${where}`,
    href: waitingAt.length > 0 ? reviewsLocationHref(waitingAt[0].locationName) : "/reviews",
  };
}

/**
 * Watched locations past the limit, or that failed to load, were not checked,
 * so the card says so whatever the count, and points to Reviews, where each
 * can be read. "Checked" is the number that loaded, never the limit.
 */
function partlyCheckedRow(reviews: WaitingReviews): NeedsYouRow {
  const left = reviews.omitted + reviews.failed;
  const checkedCount = reviews.locations.length;
  if (checkedCount === 0) {
    return { kind: "reviews", text: "Couldn't check your Google reviews just now. Open Reviews to see them.", href: "/reviews" };
  }
  const notChecked =
    left > 1
      ? `${left} weren't checked: open Reviews to see them.`
      : reviews.failed > 0
        ? "1 location couldn't be checked: open Reviews to see it."
        : "1 wasn't checked: open Reviews to see it.";
  const checked = `the ${checkedCount} ${checkedCount === 1 ? "location" : "locations"} checked`;
  const waitingAt = reviews.locations.filter((location) => location.waiting > 0);
  const total = reviews.total;
  if (total <= 0 || waitingAt.length === 0) {
    return { kind: "reviews", text: `No Google reviews waiting at ${checked}. ${notChecked}`, href: "/reviews" };
  }
  // With one location checked, "of the 1 location checked" adds nothing.
  const where =
    waitingAt.length === 1
      ? checkedCount === 1
        ? waitingAt[0].title
        : `${waitingAt[0].title}, of ${checked}`
      : `${waitingAt.length} of ${checked}`;
  return {
    kind: "reviews",
    text: `${total} ${reviewsWord(total)} waiting at ${where}. ${notChecked}`,
    href: reviewsLocationHref(waitingAt[0].locationName),
  };
}

/**
 * The one rule for "this workspace needs you" (R109-G): the card's rows that
 * ask for action. The all-workspaces overview (server/overview/
 * workspaceOverview.ts) marks a workspace by the same rows.
 */
export function needsAttentionRows(
  summary: DashboardSummary,
  reviewsNeedingReplyCount: number | WaitingReviews | null,
  role: "owner" | "member",
): NeedsYouRow[] {
  const rows: NeedsYouRow[] = [];
  // First: until it is done, every post to Google fails.
  if (role === "owner" && summary.chooseGoogleLocation) {
    rows.push({
      kind: "google_location",
      text: `Choose the Google business location for ${summary.chooseGoogleLocation}`,
      href: "/settings#connections",
    });
  }
  const reviews = reviewsRow(reviewsNeedingReplyCount, role);
  if (reviews) rows.push(reviews);
  const reminders = summary.reviewReminders ?? 0;
  if (reminders > 0) {
    rows.push({
      kind: "review_reminders",
      text: `${reminders} ${reminders === 1 ? "customer" : "customers"} to remind about a review`,
      href: "/reviews/ask",
    });
  }
  if (summary.problemsLast7Days > 0) {
    const n = summary.problemsLast7Days;
    rows.push({
      kind: "problems",
      text: `${n} ${n === 1 ? "post" : "posts"} didn't fully go out this week`,
      href: PROBLEMS_HREF,
    });
  }
  const approvals = role === "owner" ? (summary.awaitingYourApproval ?? 0) : 0;
  if (approvals > 0) {
    rows.push({
      kind: "approvals",
      text: approvals === 1 ? "1 post is waiting for your approval" : `${approvals} posts are waiting for your approval`,
      href: "/queue",
    });
  }
  if (summary.clientChangesRequested > 0) {
    const n = summary.clientChangesRequested;
    rows.push({
      kind: "client_changes",
      text: `A client asked for changes on ${n} ${n === 1 ? "post" : "posts"}`,
      href: "/queue",
    });
  }
  return rows;
}

export function needsYouRows(
  summary: DashboardSummary,
  reviewsNeedingReplyCount: number | WaitingReviews | null,
  role: "owner" | "member",
  formatTime: (iso: string) => string = formatNextPostTime,
): NeedsYouCard {
  const rows = needsAttentionRows(summary, reviewsNeedingReplyCount, role);
  const caughtUp = rows.length === 0;
  // R109-G: on a phone the account menu hides the workspace's name, so "all
  // caught up" says which one, and the others that need the person are a line.
  const others = summary.otherWorkspaces ?? null;
  const title = !caughtUp
    ? "Needs you"
    : others
      ? `You're all caught up in ${others.workspaceName}`
      : "You're all caught up";
  if (others && others.needingAttention > 0) {
    const n = others.needingAttention;
    rows.push({
      kind: "other_workspaces",
      text:
        n === 1
          ? "1 other workspace needs you. Open Workspaces to see it."
          : `${n} other workspaces need you. Open Workspaces to see them.`,
      href: "/workspaces",
    });
  }

  const next = summary.nextScheduled;
  if (next) {
    const count = next.platformCount;
    rows.push({
      kind: "next_post",
      text: `Next post: ${formatTime(next.scheduledFor)}, to ${count} ${count === 1 ? "platform" : "platforms"}`,
      href: "/queue",
    });
  } else if (summary.addManyIncluded === false) {
    // The next-post row's kind (and icon): the two never show together.
    rows.push({
      kind: "next_post",
      text: "Nothing scheduled yet. Create a post to plan the next one.",
      href: "/posts/new",
    });
  } else {
    rows.push({
      kind: "add_many",
      text: "Nothing scheduled yet. Plan the next few weeks with Add many.",
      href: "/posts/bulk",
    });
  }

  return { title, caughtUp, rows };
}

/**
 * What the card shows right now. With Google connected at mount it waits for
 * the reviews call as well as the summary: drawing "You're all caught up" first
 * and then flipping to "Needs you" when the reviews land would say something
 * untrue for a moment. A failed reviews call counts as settled (no row).
 * R36 client-journey L1: a call started later ("checking": the listing came
 * with the Connections card's Retry) keeps the loaded card on screen, without
 * the caught-up heading (needsYouHeading), until it settles.
 */
export function needsYouView(input: {
  summary: "loading" | "loaded" | "failed";
  reviews: "not_asked" | "pending" | "checking" | "settled";
}): "nothing" | "skeleton" | "card" | "checking" {
  if (input.summary === "failed") return "nothing";
  if (input.summary === "loading" || input.reviews === "pending") return "skeleton";
  return input.reviews === "checking" ? "checking" : "card";
}

/** The quiet line while a later reviews call is out. */
export const CHECKING_REVIEWS_TEXT = "Checking Google reviews…";

/** The card's heading; none while checking would otherwise say all caught up. */
export function needsYouHeading(card: NeedsYouCard, view: "card" | "checking"): string | null {
  return view === "checking" && card.caughtUp ? null : card.title;
}

/**
 * Whether the dashboard mounts the card: once its connections and posts
 * fetches have finished, loaded or failed, so the card is never mounted and
 * then pulled for the Get started checklist. Deliberately not
 * `onboarding.ready`, which needs every fetch to succeed.
 */
export function shouldMountNeedsYou(input: {
  connectionsLoading: boolean;
  postsLoading: boolean;
  gettingStartedShowing: boolean;
}): boolean {
  return !input.connectionsLoading && !input.postsLoading && !input.gettingStartedShowing;
}

/** A connected Google listing with its location chosen: the one review links and counts are for. */
export function hasGoogleLocation(
  connections: readonly { platform: string; connected: boolean; needsLocation?: true }[] | null,
): boolean {
  return Boolean(
    connections?.some(({ platform, connected, needsLocation }) => platform === "google_business_profile" && connected && !needsLocation),
  );
}

/** A connected Google listing; false when the connections fetch failed. */
export function hasGoogleListing(
  connections: readonly { platform: string; connected: boolean }[] | null,
): boolean {
  return Boolean(
    connections?.some((connection) => connection.platform === "google_business_profile" && connection.connected),
  );
}
