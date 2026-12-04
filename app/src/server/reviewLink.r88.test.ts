import { beforeEach, describe, expect, it, vi } from "vitest";

const { postFindManyMock, groupByMock, connectionFindManyMock, workspaceFindUniqueMock } = vi.hoisted(() => ({
  postFindManyMock: vi.fn(),
  groupByMock: vi.fn(),
  connectionFindManyMock: vi.fn(),
  workspaceFindUniqueMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { findMany: postFindManyMock },
    postJobMedia: { groupBy: groupByMock },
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

async function captionFor(baseCaption: string, targets: string[]): Promise<string> {
  postFindManyMock.mockResolvedValueOnce([postRow(baseCaption, targets)]).mockResolvedValueOnce([]);
  const { posts } = await listReviewPosts("ws-1", NOW);
  return posts[0].caption;
}

beforeEach(() => {
  postFindManyMock.mockReset();
  groupByMock.mockReset().mockResolvedValue([]);
  connectionFindManyMock.mockReset().mockResolvedValue([]);
  workspaceFindUniqueMock.mockReset().mockResolvedValue({ companyWebsite: null, defaultHashtags: null });
});

// R88-P item 6: the client's review page says when a platform gets a shortened caption.
describe("the review page's caption", () => {
  it("says which platforms get a shortened version", async () => {
    expect(await captionFor(LONG, ["facebook_page", "x", "google_business_profile"])).toBe(
      `${LONG}\n\nX and Google Business Profile get a shortened version.`,
    );
  });

  it("says nothing when nothing is cut", async () => {
    expect(await captionFor("Dawn patrol tomorrow", ["x", "google_business_profile"])).toBe("Dawn patrol tomorrow");
  });
});
