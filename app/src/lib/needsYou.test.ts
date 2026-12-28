import { describe, expect, it } from "vitest";

import {
  formatNextPostTime,
  hasGoogleListing,
  needsYouRows,
  needsAttentionRows,
  NEEDS_ATTENTION_KINDS,
  CHECKING_REVIEWS_TEXT,
  needsYouHeading,
  needsYouView,
  reviewsNeedingReply,
  shouldMountNeedsYou,
  waitingReviewsFrom,
  type DashboardSummary,
  type WaitingReviews,
} from "./needsYou";

const QUIET: DashboardSummary = {
  problemsLast7Days: 0,
  awaitingYourApproval: 0,
  clientChangesRequested: 0,
  nextScheduled: null,
  chooseGoogleLocation: null,
};

const formatTime = (iso: string) => `T(${iso})`;

function rows(summary: Partial<DashboardSummary>, reviews: number | WaitingReviews | null, role: "owner" | "member" = "owner") {
  return needsYouRows({ ...QUIET, ...summary }, reviews, role, formatTime);
}

describe("needsYouRows", () => {
  it("is all caught up with only the Add many row when nothing applies", () => {
    const result = rows({}, 0);
    expect(result.title).toBe("You're all caught up");
    expect(result.rows).toEqual([
      {
        kind: "add_many",
        text: "Nothing scheduled yet. Plan the next few weeks with Add many.",
        href: "/posts/bulk",
      },
    ]);
  });

  // R5-new-customer L6: with billing on, Add many is offered only when the plan includes it.
  it("offers Create a post instead of Add many when the plan does not include Add many", () => {
    const result = rows({ addManyIncluded: false }, 0);
    expect(result.rows).toEqual([
      { kind: "next_post", text: "Nothing scheduled yet. Create a post to plan the next one.", href: "/posts/new" },
    ]);
    expect(rows({ addManyIncluded: true }, 0).rows.map((row) => row.kind)).toEqual(["add_many"]);
  });

  it("shows the next post row, in the given time format, with its platform count", () => {
    const result = rows({ nextScheduled: { scheduledFor: "2026-11-18T23:00:00.000Z", platformCount: 5 } }, 0);
    expect(result.title).toBe("You're all caught up");
    expect(result.rows).toEqual([
      { kind: "next_post", text: "Next post: T(2026-11-18T23:00:00.000Z), to 5 platforms", href: "/queue" },
    ]);
  });

  it("says 'platform' for a single one", () => {
    const result = rows({ nextScheduled: { scheduledFor: "2026-11-18T23:00:00.000Z", platformCount: 1 } }, 0);
    expect(result.rows[0].text).toBe("Next post: T(2026-11-18T23:00:00.000Z), to 1 platform");
  });

  it("lists every applicable row in order, the next-post row last", () => {
    const result = rows(
      {
        problemsLast7Days: 2,
        awaitingYourApproval: 3,
        clientChangesRequested: 4,
        nextScheduled: { scheduledFor: "x", platformCount: 2 },
      },
      9,
    );
    expect(result.title).toBe("Needs you");
    expect(result.rows).toEqual([
      { kind: "reviews", text: "9 Google reviews need a reply", href: "/reviews" },
      { kind: "problems", text: "2 posts didn't fully go out this week", href: "/activity?show=problems" },
      { kind: "approvals", text: "3 posts are waiting for your approval", href: "/queue" },
      { kind: "client_changes", text: "A client asked for changes on 4 posts", href: "/queue" },
      { kind: "next_post", text: "Next post: T(x), to 2 platforms", href: "/queue" },
    ]);
  });

  it("uses the singular sentences for one", () => {
    const result = rows({ problemsLast7Days: 1, awaitingYourApproval: 1, clientChangesRequested: 1 }, 1);
    expect(result.rows.map((row) => row.text)).toEqual([
      "1 Google review needs a reply",
      "1 post didn't fully go out this week",
      "1 post is waiting for your approval",
      "A client asked for changes on 1 post",
      "Nothing scheduled yet. Plan the next few weeks with Add many.",
    ]);
  });

  it("hides the reviews row when the count is unknown", () => {
    const result = rows({ problemsLast7Days: 1 }, null);
    expect(result.rows.map((row) => row.kind)).toEqual(["problems", "add_many"]);
  });

  it("never gives a member the approval row", () => {
    expect(rows({ awaitingYourApproval: 3 }, 0, "member").rows.map((row) => row.kind)).toEqual(["add_many"]);
    expect(rows({ awaitingYourApproval: null }, 0, "member").title).toBe("You're all caught up");
  });

  it("each single row alone switches the title to Needs you", () => {
    expect(rows({}, 1).title).toBe("Needs you");
    expect(rows({ problemsLast7Days: 1 }, 0).title).toBe("Needs you");
    expect(rows({ awaitingYourApproval: 1 }, 0).title).toBe("Needs you");
    expect(rows({ clientChangesRequested: 1 }, 0).title).toBe("Needs you");
  });
});

describe("reviewsNeedingReply", () => {
  it("counts reviews with no reply", () => {
    expect(
      reviewsNeedingReply({
        reviews: [{ reviewReply: { comment: "Thanks", updateTime: "t" } }, {}, { reviewReply: undefined }],
      }),
    ).toBe(2);
  });

  it("is null for an answer it cannot read", () => {
    expect(reviewsNeedingReply(null)).toBeNull();
    expect(reviewsNeedingReply({})).toBeNull();
    expect(reviewsNeedingReply({ reviews: "nope" })).toBeNull();
  });

  it("is zero for an empty list", () => {
    expect(reviewsNeedingReply({ reviews: [] })).toBe(0);
  });
});

describe("formatNextPostTime", () => {
  it("formats like the Queue, in the browser's time zone", () => {
    const iso = "2026-11-18T23:00:00.000Z";
    expect(formatNextPostTime(iso)).toBe(
      new Date(iso).toLocaleString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    );
  });
});

describe("needsYouView", () => {
  it("renders on the summary alone when Google is not connected", () => {
    expect(needsYouView({ summary: "loaded", reviews: "not_asked" })).toBe("card");
    expect(needsYouView({ summary: "loading", reviews: "not_asked" })).toBe("skeleton");
  });

  it("keeps the skeleton while the reviews call is pending, even with the summary in", () => {
    expect(needsYouView({ summary: "loaded", reviews: "pending" })).toBe("skeleton");
    expect(needsYouView({ summary: "loading", reviews: "pending" })).toBe("skeleton");
  });

  it("renders once the reviews call has settled, whatever its answer", () => {
    expect(needsYouView({ summary: "loaded", reviews: "settled" })).toBe("card");
    expect(needsYouView({ summary: "loading", reviews: "settled" })).toBe("skeleton");
  });

  it("shows nothing when the summary failed, whatever the reviews call does", () => {
    expect(needsYouView({ summary: "failed", reviews: "not_asked" })).toBe("nothing");
    expect(needsYouView({ summary: "failed", reviews: "pending" })).toBe("nothing");
    expect(needsYouView({ summary: "failed", reviews: "settled" })).toBe("nothing");
  });

  it("gives the right title once settled reviews are counted (0, n, or failed as null)", () => {
    expect(needsYouRows(QUIET, 0, "owner").title).toBe("You're all caught up");
    expect(needsYouRows(QUIET, 4, "owner").title).toBe("Needs you");
    const failed = needsYouRows(QUIET, null, "owner");
    expect(failed.title).toBe("You're all caught up");
    expect(failed.rows.map((row) => row.kind)).toEqual(["add_many"]);
  });
});

// R36 client-journey L1: a reviews call started after mount keeps the loaded card.
describe("needsYouView: a reviews call started after mount", () => {
  it("keeps the card while checking once the summary is in", () => {
    expect(needsYouView({ summary: "loaded", reviews: "checking" })).toBe("checking");
    expect(needsYouView({ summary: "loading", reviews: "checking" })).toBe("skeleton");
    expect(needsYouView({ summary: "failed", reviews: "checking" })).toBe("nothing");
  });

  it("never says all caught up while checking; the checking line stands in", () => {
    expect(needsYouHeading(needsYouRows(QUIET, null, "owner"), "checking")).toBeNull();
    expect(needsYouHeading(needsYouRows({ ...QUIET, problemsLast7Days: 1 }, null, "owner"), "checking")).toBe("Needs you");
    expect(needsYouHeading(needsYouRows(QUIET, 0, "owner"), "card")).toBe("You're all caught up");
    expect(CHECKING_REVIEWS_TEXT).toBe("Checking Google reviews…");
  });
});

describe("shouldMountNeedsYou", () => {
  const settled = { connectionsLoading: false, postsLoading: false, gettingStartedShowing: false };

  it("mounts once both fetches finished and Get started is not showing", () => {
    expect(shouldMountNeedsYou(settled)).toBe(true);
  });

  it("does not mount while Get started shows", () => {
    expect(shouldMountNeedsYou({ ...settled, gettingStartedShowing: true })).toBe(false);
  });

  it("does not mount while either fetch is still loading", () => {
    expect(shouldMountNeedsYou({ ...settled, connectionsLoading: true })).toBe(false);
    expect(shouldMountNeedsYou({ ...settled, postsLoading: true })).toBe(false);
  });
});

describe("hasGoogleListing", () => {
  it("is true only for a connected Google Business Profile", () => {
    expect(hasGoogleListing([{ platform: "google_business_profile", connected: true }])).toBe(true);
    expect(hasGoogleListing([{ platform: "google_business_profile", connected: false }])).toBe(false);
    expect(hasGoogleListing([{ platform: "instagram", connected: true }])).toBe(false);
  });

  it("is false when the connections fetch failed (no Google call)", () => {
    expect(hasGoogleListing(null)).toBe(false);
  });
});

// F4 (R1 M4): posts to Google fail until the owner chooses the business location.
describe("needsYouRows - the Google business location", () => {
  it("asks the owner to choose it, first, linking to Settings, Connections", () => {
    const result = rows({ chooseGoogleLocation: "Surf Co", problemsLast7Days: 2 }, 1);
    expect(result.title).toBe("Needs you");
    expect(result.rows[0]).toEqual({
      kind: "google_location",
      text: "Choose the Google business location for Surf Co",
      href: "/settings#connections",
    });
    expect(result.rows.map((row) => row.kind)).toEqual(["google_location", "reviews", "problems", "add_many"]);
  });

  it("shows no row for a member, or when no location is missing", () => {
    expect(rows({ chooseGoogleLocation: "Surf Co" }, 0, "member").rows.map((row) => row.kind)).toEqual(["add_many"]);
    expect(rows({}, 0).rows.map((row) => row.kind)).toEqual(["add_many"]);
  });

  it("reads an older answer without the field as no row", () => {
    const { chooseGoogleLocation: _unused, ...older } = QUIET;
    void _unused;
    expect(needsYouRows(older as DashboardSummary, 0, "owner", formatTime).rows.map((row) => row.kind)).toEqual([
      "add_many",
    ]);
  });
});

// WA (30 Nov): six reviews at a second location waited 11 days unseen. An
// owner's line counts every watched location and names where they wait.
describe("needsYouRows: Google reviews waiting across locations", () => {
  const LBTS = "accounts/1/locations/2";
  const at = (locationName: string, title: string, waiting: number) => ({ locationName, title, waiting });
  const waiting = (locations: ReturnType<typeof at>[], omitted = 0, failed = 0): WaitingReviews => ({
    total: locations.reduce((sum, l) => sum + l.waiting, 0),
    locations,
    omitted,
    failed,
  });
  const reviewRow = (reviews: WaitingReviews, role: "owner" | "member" = "owner") =>
    rows({}, reviews, role).rows.find((row) => row.kind === "reviews");

  it("none waiting: no row", () => {
    expect(reviewRow(waiting([at(LBTS, "Lauderdale-By-The-Sea", 0), at("locations/9", "Other", 0)]))).toBeUndefined();
  });

  it("one location: named by its title, and linked to it", () => {
    expect(reviewRow(waiting([at("locations/1", "Main", 0), at(LBTS, "Lauderdale-By-The-Sea", 6)]))).toEqual({
      kind: "reviews",
      text: "6 Google reviews waiting at Lauderdale-By-The-Sea",
      href: "/reviews?location=accounts%2F1%2Flocations%2F2",
    });
  });

  it("one review at one location: singular", () => {
    expect(reviewRow(waiting([at(LBTS, "Lauderdale-By-The-Sea", 1)]))?.text).toBe(
      "1 Google review waiting at Lauderdale-By-The-Sea",
    );
  });

  it("several locations: counted, linked to the first with waiting reviews", () => {
    expect(
      reviewRow(waiting([at("locations/1", "Main", 0), at(LBTS, "Lauderdale-By-The-Sea", 6), at("locations/3", "Pier", 2)])),
    ).toEqual({
      kind: "reviews",
      text: "8 Google reviews waiting at 2 locations",
      href: "/reviews?location=accounts%2F1%2Flocations%2F2",
    });
  });

  // WA fix round 1: over the limit, the card always says what wasn't checked.
  describe("over the limit", () => {
    const ten = (waitingAt: number[]) =>
      Array.from({ length: 10 }, (_, i) => at(`locations/${i}`, `L${i}`, waitingAt[i] ?? 0));

    it("none waiting at the 10 checked: still a row, to Reviews", () => {
      expect(reviewRow(waiting(ten([]), 2))).toEqual({
        kind: "reviews",
        text: "No Google reviews waiting at the 10 locations checked. 2 weren't checked: open Reviews to see them.",
        href: "/reviews",
      });
      expect(reviewRow(waiting(ten([]), 1))?.text).toBe(
        "No Google reviews waiting at the 10 locations checked. 1 wasn't checked: open Reviews to see it.",
      );
    });

    it("one waiting: named, with what wasn't checked", () => {
      expect(reviewRow(waiting(ten([1]), 2))).toEqual({
        kind: "reviews",
        text: "1 Google review waiting at L0, of the 10 locations checked. 2 weren't checked: open Reviews to see them.",
        href: "/reviews?location=locations%2F0",
      });
    });

    it("several waiting: counted, with what wasn't checked", () => {
      expect(reviewRow(waiting(ten([0, 3, 2]), 1))?.text).toBe(
        "5 Google reviews waiting at 2 of the 10 locations checked. 1 wasn't checked: open Reviews to see it.",
      );
    });

    it("nothing omitted and none waiting: no row, as before", () => {
      expect(reviewRow(waiting(ten([]), 0))).toBeUndefined();
    });
  });

  // F3: a location that failed to load was not checked either, so the card says so.
  describe("locations that couldn't be checked", () => {
    const four = (waitingAt: number[]) =>
      Array.from({ length: 4 }, (_, i) => at(`locations/${i}`, `L${i}`, waitingAt[i] ?? 0));

    it("one failed of 5, none omitted, none waiting: checked count and the singular", () => {
      expect(reviewRow(waiting(four([]), 0, 1))).toEqual({
        kind: "reviews",
        text: "No Google reviews waiting at the 4 locations checked. 1 location couldn't be checked: open Reviews to see it.",
        href: "/reviews",
      });
    });

    it("omitted 2 and failed 1: 3 weren't checked", () => {
      expect(reviewRow(waiting(four([]), 2, 1))?.text).toBe(
        "No Google reviews waiting at the 4 locations checked. 3 weren't checked: open Reviews to see them.",
      );
    });

    it("failed 2, none omitted: plural", () => {
      expect(reviewRow(waiting(four([]), 0, 2))?.text).toBe(
        "No Google reviews waiting at the 4 locations checked. 2 weren't checked: open Reviews to see them.",
      );
    });

    it("none loaded and 2 failed: says it couldn't check", () => {
      expect(reviewRow(waiting([], 0, 2))).toEqual({
        kind: "reviews",
        text: "Couldn't check your Google reviews just now. Open Reviews to see them.",
        href: "/reviews",
      });
    });

    it("omitted 0 and failed 0 at 0 waiting: no row", () => {
      expect(reviewRow(waiting(four([]), 0, 0))).toBeUndefined();
    });

    it("waiting at one location with one failed: named, and the failure mentioned", () => {
      expect(reviewRow(waiting(four([0, 6]), 0, 1))).toEqual({
        kind: "reviews",
        text: "6 Google reviews waiting at L1, of the 4 locations checked. 1 location couldn't be checked: open Reviews to see it.",
        href: "/reviews?location=locations%2F1",
      });
    });

    it("1 checked, 1 failed, with waiting: no 'of the 1 location checked' clause", () => {
      expect(reviewRow(waiting([at("locations/0", "L0", 6)], 0, 1))?.text).toBe(
        "6 Google reviews waiting at L0. 1 location couldn't be checked: open Reviews to see it.",
      );
    });

    it("2 checked, 1 failed, with waiting: the clause stays", () => {
      expect(reviewRow(waiting([at("locations/0", "L0", 6), at("locations/1", "L1", 0)], 0, 1))?.text).toBe(
        "6 Google reviews waiting at L0, of the 2 locations checked. 1 location couldn't be checked: open Reviews to see it.",
      );
    });

    it("a member's card ignores failures", () => {
      expect(reviewRow(waiting(four([0, 6]), 0, 1), "member")?.text).toBe("6 Google reviews need a reply");
    });
  });

  it("a member's card is unchanged: the saved location's count, worded as before, to /reviews", () => {
    expect(reviewRow(waiting([at(LBTS, "Lauderdale-By-The-Sea", 3)]), "member")).toEqual({
      kind: "reviews",
      text: "3 Google reviews need a reply",
      href: "/reviews",
    });
    expect(reviewRow(waiting([at(LBTS, "Lauderdale-By-The-Sea", 1)]), "member")?.text).toBe(
      "1 Google review needs a reply",
    );
  });
});

describe("waitingReviewsFrom", () => {
  it("reads a GET /api/reviews/waiting answer", () => {
    const body = { total: 2, locations: [{ locationName: "locations/1", title: "A", waiting: 2 }], omitted: 0, failed: 1 };
    expect(waitingReviewsFrom(body)).toEqual({
      total: 2,
      locations: [{ locationName: "locations/1", title: "A", waiting: 2 }],
      omitted: 0,
      failed: 1,
    });
  });

  it("reads a missing or unreadable `failed` as 0, for an old server during a release", () => {
    const base = { total: 0, locations: [], omitted: 0 };
    expect(waitingReviewsFrom(base)?.failed).toBe(0);
    expect(waitingReviewsFrom({ ...base, failed: "2" })?.failed).toBe(0);
    expect(waitingReviewsFrom({ ...base, failed: -1 })?.failed).toBe(0);
  });

  it("is null for an answer it cannot read, so no row shows rather than a 0", () => {
    expect(waitingReviewsFrom(null)).toBeNull();
    expect(waitingReviewsFrom({ error: "x" })).toBeNull();
    expect(waitingReviewsFrom({ total: 1, locations: "nope", omitted: 0 })).toBeNull();
    expect(waitingReviewsFrom({ total: 1, locations: [{ locationName: 3 }], omitted: 0 })).toBeNull();
  });
});

// R109-G item 2: one person running many client workspaces sees, on any of
// them, that another needs them, and which workspace "all caught up" is about.
describe("needsYouRows: the person's other workspaces", () => {
  const others = (needingAttention: number) => ({ workspaceName: "Client 3", needingAttention });

  it("says when another workspace needs attention, with the way to see it, and names this one as caught up", () => {
    const card = rows({ otherWorkspaces: others(1) }, 0);
    expect(card.title).toBe("You're all caught up in Client 3");
    expect(card.caughtUp).toBe(true);
    expect(card.rows).toEqual([
      { kind: "other_workspaces", text: "1 other workspace needs you. Open Workspaces to see it.", href: "/workspaces" },
      { kind: "add_many", text: "Nothing scheduled yet. Plan the next few weeks with Add many.", href: "/posts/bulk" },
    ]);
    expect(rows({ otherWorkspaces: others(3) }, 0).rows[0].text).toBe(
      "3 other workspaces need you. Open Workspaces to see them.",
    );
  });

  it("lists the other workspaces after this one's own rows, under Needs you", () => {
    const card = rows({ problemsLast7Days: 1, otherWorkspaces: others(2) }, 0);
    expect(card.title).toBe("Needs you");
    expect(card.caughtUp).toBe(false);
    expect(card.rows.map((row) => row.kind)).toEqual(["problems", "other_workspaces", "add_many"]);
  });

  it("adds no line when no other workspace needs attention, and still names this one", () => {
    const card = rows({ otherWorkspaces: others(0) }, 0);
    expect(card.title).toBe("You're all caught up in Client 3");
    expect(card.rows.map((row) => row.kind)).toEqual(["add_many"]);
  });

  it("keeps the plain wording for a person with one workspace (or an older server)", () => {
    expect(rows({ otherWorkspaces: null }, 0).title).toBe("You're all caught up");
    expect(rows({}, 0).title).toBe("You're all caught up");
  });

  it("has no caught-up heading while checking, whichever workspace it names", () => {
    expect(needsYouHeading(rows({ otherWorkspaces: others(1) }, null), "checking")).toBeNull();
    expect(needsYouHeading(rows({ otherWorkspaces: others(1) }, 0), "card")).toBe("You're all caught up in Client 3");
  });
});

// R109-G item 1: the one rule for "this workspace needs you", which the
// all-workspaces overview applies too.
describe("needsAttentionRows", () => {
  it("is the card's rows that ask for action, never the next-post or Add many line", () => {
    expect(needsAttentionRows(QUIET, 0, "owner")).toEqual([]);
    const all = needsAttentionRows(
      { ...QUIET, chooseGoogleLocation: "Acme", problemsLast7Days: 1, awaitingYourApproval: 1, clientChangesRequested: 1, reviewReminders: 1 },
      2,
      "owner",
    );
    expect(all.map((row) => row.kind)).toEqual([...NEEDS_ATTENTION_KINDS]);
  });
});

// 2026-12-28: people asked for a review 3 days ago or more, not reminded yet.
describe("the review reminders row", () => {
  it("comes after the reviews row, for a member too, and opens the page", () => {
    expect(rows({ reviewReminders: 3, problemsLast7Days: 1 }, 2, "member").rows.slice(0, 3)).toEqual([
      { kind: "reviews", text: "2 Google reviews need a reply", href: "/reviews" },
      { kind: "review_reminders", text: "3 customers to remind about a review", href: "/reviews/ask" },
      { kind: "problems", text: "1 post didn't fully go out this week", href: "/activity?show=problems" },
    ]);
    expect(rows({ reviewReminders: 1 }, 0).rows[0].text).toBe("1 customer to remind about a review");
  });

  it("isn't there for none, or when the number couldn't be read", () => {
    expect(rows({ reviewReminders: 0 }, 0).title).toBe("You're all caught up");
    expect(rows({}, 0).title).toBe("You're all caught up");
  });
});
