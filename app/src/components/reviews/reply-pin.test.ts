import { describe, expect, it } from "vitest";

import { replyPinFields, reviewMovedOn, reviewWithMovedOn, sentBeforeAfterLost, splitByReply } from "./reply-pin";
import type { GoogleReview } from "./types";

/**
 * R79-O: Post reply sends what the card showed (the reply, or null, and the
 * review's updateTime), so the route never overwrites a reply posted since.
 * Its 409 carries the review as it is now, which the card then shows.
 */
const REVIEW: GoogleReview = {
  name: "accounts/1/locations/2/reviews/r1",
  reviewId: "r1",
  reviewer: { displayName: "Sam", isAnonymous: false },
  starRating: "TWO",
  comment: "Slow service",
  createTime: "2026-12-01T07:00:00Z",
  updateTime: "2026-12-01T08:00:00Z",
};

describe("replyPinFields", () => {
  it("no reply shown: null, with the review's time", () => {
    expect(replyPinFields(REVIEW)).toEqual({ shownReply: null, shownUpdateTime: "2026-12-01T08:00:00Z" });
  });

  it("a reply shown: its text", () => {
    const replied = { ...REVIEW, reviewReply: { comment: "Thanks", updateTime: "2026-12-01T09:00:00Z" } };
    expect(replyPinFields(replied)).toEqual({ shownReply: "Thanks", shownUpdateTime: "2026-12-01T08:00:00Z" });
  });
});

describe("reviewMovedOn", () => {
  const now = { updateTime: "2026-12-01T08:00:00Z", reviewReply: { comment: "We fixed it", updateTime: "2026-12-01T10:00:00Z" } };

  it("reads the route's 409 for a reply posted since, or a review edited since", () => {
    expect(reviewMovedOn(409, { error: "Replied since.", code: "REVIEW_REPLIED", review: now })).toEqual({ message: "Replied since.", review: now });
    expect(reviewMovedOn(409, { error: "Edited.", code: "REVIEW_CHANGED", review: { updateTime: "x" } })).toEqual({
      message: "Edited.",
      review: { updateTime: "x" },
    });
  });

  it("anything else is not one (another workspace's 409, a 500, no review)", () => {
    expect(reviewMovedOn(409, { error: "Other tab.", code: "WORKSPACE_CHANGED" })).toBeNull();
    expect(reviewMovedOn(500, { error: "x", code: "REVIEW_REPLIED", review: now })).toBeNull();
    expect(reviewMovedOn(409, { error: "x", code: "REVIEW_REPLIED" })).toBeNull();
    expect(reviewMovedOn(409, null)).toBeNull();
  });
});

describe("reviewWithMovedOn", () => {
  it("a reply posted since: the card shows it, so it moves under Replied", () => {
    const reply = { comment: "We fixed it", updateTime: "2026-12-01T10:00:00Z" };
    expect(reviewWithMovedOn(REVIEW, { updateTime: "2026-12-01T08:00:00Z", reviewReply: reply })).toEqual({ ...REVIEW, reviewReply: reply });
  });

  it("an edited review: the card shows its new words, stars and time, and still needs a reply", () => {
    const next = reviewWithMovedOn(REVIEW, { updateTime: "2026-12-01T12:00:00Z", comment: "Worse now", starRating: "ONE" });
    expect(next).toEqual({ ...REVIEW, updateTime: "2026-12-01T12:00:00Z", comment: "Worse now", starRating: "ONE" });
    expect(next.reviewReply).toBeUndefined();
  });

  it("odd fields from the answer are not taken", () => {
    const next = reviewWithMovedOn(REVIEW, { updateTime: 5, starRating: "ELEVEN", reviewReply: { comment: 3 } } as never);
    expect(next).toEqual(REVIEW);
  });
});

// R79-O fix round 1: the texts this card sent whose answer never came back go
// with the next press, so the person's own landed reply is not taken for
// someone else's.
describe("sentBefore", () => {
  it("sent with the next press when there are any", () => {
    expect(replyPinFields(REVIEW, ["Thanks for teh visit"])).toEqual({
      shownReply: null,
      shownUpdateTime: "2026-12-01T08:00:00Z",
      sentBefore: ["Thanks for teh visit"],
    });
    expect(replyPinFields(REVIEW, [])).not.toHaveProperty("sentBefore");
  });

  it("each lost text is kept once, trimmed, at most the last five", () => {
    let list: string[] = [];
    for (const text of ["a", " a ", "b", "c", "d", "e", "f"]) list = sentBeforeAfterLost(list, text);
    expect(list).toEqual(["b", "c", "d", "e", "f"]);
  });
});

// R79-O fix round 1: a review refused because it was answered since stays in
// Needs reply while its typed text is kept, so the text stays in view.
describe("splitByReply", () => {
  const replied = { ...REVIEW, reviewId: "r2", reviewReply: { comment: "Hi", updateTime: "2026-12-01T09:00:00Z" } };

  it("a review with a reply is under Replied", () => {
    expect(splitByReply([REVIEW, replied], null)).toEqual({ needsReply: [REVIEW], replied: [replied] });
  });

  it("the one whose typed text is kept stays under Needs reply", () => {
    expect(splitByReply([REVIEW, replied], "r2")).toEqual({ needsReply: [REVIEW, replied], replied: [] });
  });
});
