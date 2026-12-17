import { describe, expect, it } from "vitest";

import type { PostJobDTO } from "@/lib/postsDto";

import { autoFilledLabel } from "./queue-view";

function job(overrides: Partial<PostJobDTO> = {}): PostJobDTO {
  return {
    id: "j1",
    status: "scheduled",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    scheduledFor: "2026-12-20T00:00:00.000Z",
    caption: "x",
    platformCaptions: null,
    results: [],
    media: null,
    mediaCount: 1,
    publish: null,
    createdBy: null,
    approvalState: "none",
    ...overrides,
  };
}

describe("the Auto-filled label", () => {
  it("shows only on a post booked by weekly auto-fill", () => {
    expect(autoFilledLabel(job({ autoFilled: true }))).toBe("Auto-filled");
    expect(autoFilledLabel(job())).toBeNull();
    expect(autoFilledLabel(job({ autoFilled: false }))).toBeNull();
  });
});
