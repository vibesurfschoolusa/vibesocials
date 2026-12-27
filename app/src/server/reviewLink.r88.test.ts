import { beforeEach, describe, expect, it, vi } from "vitest";

const { postFindManyMock, photoRowsMock, connectionFindManyMock, workspaceFindUniqueMock } = vi.hoisted(() => ({
  postFindManyMock: vi.fn(),
  photoRowsMock: vi.fn(),
  connectionFindManyMock: vi.fn(),
  workspaceFindUniqueMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { findMany: postFindManyMock },
    postJobMedia: { findMany: photoRowsMock },
    socialConnection: { findMany: connectionFindManyMock },
    workspace: { findUnique: workspaceFindUniqueMock },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: vi.fn() }));

import { listReviewPosts } from "./reviewLink";

const NOW = new Date("2026-11-10T12:00:00Z");
const LONG = "word ".repeat(400).trim();

function postRow(baseCaption: string, targetPlatforms: string[]) {
  return {
    id: "post-1",
    status: "scheduled",
    updatedAt: new Date("2026-11-10T09:30:00.250Z"),
    scheduledFor: new Date("2026-11-12T15:00:00Z"),
    baseCaption,
    perPlatformOverrides: null,
    publishMetadata: { targetPlatforms },
    clientApprovedAt: null,
    clientChangeRequestedAt: null,
    clientNote: null,
    mediaItemId: "media-1",
    mediaItem: {
      baseCaption: "media caption",
      perPlatformOverrides: null,
      storageLocation: "https://store.public.blob.vercel-storage.com/a.jpg",
      mimeType: "image/jpeg",
    },
  };
}

async function cardFor(baseCaption: string, targets: string[]) {
  postFindManyMock.mockResolvedValueOnce([postRow(baseCaption, targets)]).mockResolvedValueOnce([]);
  const { posts } = await listReviewPosts("ws-1", NOW);
  return posts[0];
}

beforeEach(() => {
  postFindManyMock.mockReset();
  photoRowsMock.mockReset().mockResolvedValue([]);
  connectionFindManyMock.mockReset().mockResolvedValue([]);
  workspaceFindUniqueMock.mockReset().mockResolvedValue({ companyWebsite: null, defaultHashtags: null });
});

// R88-P item 6 (fix round 1): the client's review page says when a platform
// gets a shortened caption, on its own line, never inside the caption.
describe("the review page's shortened line", () => {
  it("the caption is the post's caption exactly; the line is its own field", async () => {
    const card = await cardFor(LONG, ["facebook_page", "x", "google_business_profile"]);
    expect(card.caption).toBe(LONG);
    expect(card.shortened).toBe("X and Google Business Profile get a shortened version.");
  });

  it("no line when nothing is cut", async () => {
    const card = await cardFor("Dawn patrol tomorrow", ["x", "google_business_profile"]);
    expect(card.caption).toBe("Dawn patrol tomorrow");
    expect(card.shortened).toBeUndefined();
  });
});
