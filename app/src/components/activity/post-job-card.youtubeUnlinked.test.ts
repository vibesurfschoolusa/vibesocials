import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ToastProvider } from "@/components/ui/toast";
import type { PostJobDTO, PostJobResultDTO } from "@/lib/postsDto";

import { PostJobCard } from "./post-job-card";

// R100-V: removing a YouTube connection clears its results' video id and link
// (YouTube policy III.D.2.c). The result stays, so Activity still shows the
// post as published to YouTube on its date, with no link.

const result = (overrides: Partial<PostJobResultDTO>): PostJobResultDTO => ({
  platform: "youtube",
  status: "success",
  externalPostId: "vid123",
  externalPostUrl: null,
  errorMessage: null,
  deferral: null,
  unconfirmed: false,
  metric: null,
  ...overrides,
});

const job = (results: PostJobResultDTO[]): PostJobDTO => ({
  id: "job-1",
  status: "completed",
  createdAt: "2026-11-10T10:00:00.000Z",
  updatedAt: "2026-11-10T10:00:00.000Z",
  scheduledFor: null,
  caption: "Two spots left today",
  platformCaptions: null,
  results,
  media: null,
  mediaCount: 1,
  publish: null,
  createdBy: null,
  approvalState: "none",
});

const render = (value: PostJobDTO) =>
  renderToStaticMarkup(
    createElement(ToastProvider, null, createElement(PostJobCard, { job: value, onRetryAccepted: () => {} })),
  ).replace(/<!-- -->/g, "");

/** The card's text with the markup and the link removed. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("PostJobCard - a YouTube result whose connection was removed", () => {
  it("still shows as published to YouTube, only without the link and the numbers", () => {
    const linked = render(job([result({})]));
    const unlinked = render(job([result({ externalPostId: null, externalPostUrl: null })]));

    expect(linked).toContain("https://www.youtube.com/watch?v=vid123");
    expect(unlinked).not.toContain("youtube.com/watch");
    expect(text(unlinked)).toContain("Completed YouTube — posted");
    expect(text(unlinked)).not.toContain("View on YouTube");
  });
});
