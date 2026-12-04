import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ReviewCard } from "./review-card";
import type { GoogleReview } from "./types";

/**
 * R79-O fix round 1: a reply refused because the review was answered since
 * shows that reply AND keeps the person's typed text in its box, read-only
 * and selectable, with Post off (the app has no way to replace a reply).
 */
const REFUSAL =
  "This review already has a reply, posted since this page loaded, so yours wasn't sent. That reply now shows on the review; your text stays in its box for you to copy.";

function card(replyKept: boolean): string {
  const review: GoogleReview = {
    name: "accounts/1/locations/2/reviews/r1",
    reviewId: "r1",
    reviewer: { displayName: "Sam", isAnonymous: false },
    starRating: "TWO",
    createTime: "2026-11-01T00:00:00Z",
    updateTime: "2026-11-01T00:00:00Z",
    reviewReply: { comment: "A teammate's reply", updateTime: "2026-11-02T00:00:00Z" },
  };
  const noop = () => {};
  return renderToStaticMarkup(
    createElement(ReviewCard, {
      review,
      position: 1,
      needsReply: replyKept,
      isReplyOpen: replyKept,
      isSubmitting: false,
      isGeneratingAI: false,
      replyValue: "My own reply",
      onOpenReply: noop,
      onCloseReply: noop,
      onChangeReply: noop,
      onSubmitReply: noop,
      onDraftAI: noop,
      replyRefusal: REFUSAL,
      replyKept,
    }),
  );
}

describe("ReviewCard: a refused reply's text is kept", () => {
  it("shows the existing reply and the typed text, read-only, with Post off and Cancel on", () => {
    const html = card(true);
    expect(html).toContain("A teammate&#x27;s reply");
    expect(html).toMatch(/<textarea[^>]*readOnly=""[^>]*>My own reply<\/textarea>/);
    expect(html).toContain(REFUSAL.replaceAll("'", "&#x27;"));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Post reply<\/button>/);
    expect(html).toMatch(/<button type="button" class="[^"]*">Cancel<\/button>/);
    expect(html).toContain(">Your reply, not sent</label>");
  });

  it("not kept: a replied review has no box, as before", () => {
    expect(card(false)).not.toContain("<textarea");
  });
});
