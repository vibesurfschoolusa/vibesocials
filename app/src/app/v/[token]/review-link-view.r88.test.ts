import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ReviewCardDTO } from "@/server/reviewLink";

import { ReviewPostCard } from "./review-link-view";

function post(over: Partial<ReviewCardDTO> = {}): ReviewCardDTO {
  return {
    id: "p1",
    scheduledFor: "2026-11-20T15:00:00.000Z",
    platforms: ["X", "Facebook Page"],
    caption: "Sunday session",
    platformCaptions: [],
    media: { url: "https://x.example/a.jpg", mimeType: "image/jpeg" },
    mediaCount: 1,
    state: "pending",
    note: null,
    version: "v1",
    ...over,
  } as ReviewCardDTO;
}

function render(p: ReviewCardDTO): string {
  return renderToStaticMarkup(
    createElement("ul", null, createElement(ReviewPostCard, { post: p, token: "t", onDecided: () => {}, onStale: async () => 1, reloads: 0 })),
  );
}

// R88-P fix round 1: the shortened line is muted and apart from the caption.
describe("the review card's shortened line", () => {
  it("shows under the caption, in its own muted line", () => {
    const html = render(post({ shortened: "X gets a shortened version." }));
    expect(html).toContain(
      '<p class="whitespace-pre-wrap break-words text-sm">Sunday session</p><p class="text-sm text-muted-foreground">X gets a shortened version.</p>',
    );
  });

  it("is not there when nothing is cut", () => {
    expect(render(post())).not.toContain("shortened version");
  });
});
