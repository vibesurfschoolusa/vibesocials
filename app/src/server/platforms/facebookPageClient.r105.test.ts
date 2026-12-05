import type { MediaItem, SocialConnection, User } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { metaPermissionRemovedMessage, platformRefusedMessage, publishErrorMessage } from "@/lib/publishFailureText";
import { facebookPageClient, metaRefusalOf } from "@/server/platforms/facebookPageClient";
import type { PublishContext } from "@/server/platforms/types";

// R105-P item 1: Meta's error-handling page
// (developers.facebook.com/docs/graph-api/guides/error-handling) gives code 10
// and 200-299 as "Permission is either not granted or has been removed". Only
// a reconnect with the permission left on fixes that, so it is flagged exactly
// as a dead token (190) is, with its own sentence; a refusal of the post itself
// keeps the rules sentence.
const { updateMock, findUniqueMock, fetchMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  findUniqueMock: vi.fn(),
  fetchMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { socialConnection: { update: updateMock, findUnique: findUniqueMock } },
}));

vi.mock("@/lib/fetchWithTimeout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/fetchWithTimeout")>()),
  fetchWithTimeout: fetchMock,
  fetchWithinLimit: fetchMock,
}));

beforeEach(() => {
  updateMock.mockReset();
  updateMock.mockResolvedValue({});
  findUniqueMock.mockReset();
  findUniqueMock.mockResolvedValue({ accessToken: "page-access-token", refreshToken: null });
  fetchMock.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function connection(): SocialConnection {
  return {
    id: "conn-fb",
    platform: "facebook_page",
    accessToken: "page-access-token",
    refreshToken: null,
    expiresAt: null,
    accountIdentifier: "page-1",
    metadata: { pageName: "Acme" },
    needsReconnect: false,
  } as unknown as SocialConnection;
}

function media(id: string, mimeType: string): MediaItem {
  return { id, mimeType, storageLocation: `https://blob.example.com/${id}` } as unknown as MediaItem;
}

const PATHS: Record<string, () => PublishContext> = {
  photo: () => ({
    user: { id: "user-1" } as User,
    socialConnection: connection(),
    mediaItems: [media("m1", "image/jpeg")],
    mediaItem: media("m1", "image/jpeg"),
    caption: "hello",
  }),
  "several photos": () => ({
    user: { id: "user-1" } as User,
    socialConnection: connection(),
    mediaItems: [media("m1", "image/jpeg"), media("m2", "image/png")],
    mediaItem: media("m1", "image/jpeg"),
    caption: "hello",
  }),
  video: () => ({
    user: { id: "user-1" } as User,
    socialConnection: connection(),
    mediaItems: [media("v1", "video/mp4")],
    mediaItem: media("v1", "video/mp4"),
    caption: "hello",
  }),
  Story: () => ({
    user: { id: "user-1" } as User,
    socialConnection: connection(),
    mediaItems: [media("m1", "image/jpeg")],
    mediaItem: media("m1", "image/jpeg"),
    caption: "hello",
    facebookMetadata: { placement: "story" },
  }),
};

function graphError(status: number, error: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ error }), { status });
}

async function caught(promise: Promise<unknown>): Promise<(Error & { code?: string; status?: number }) | null> {
  return promise.then(
    () => null,
    (error: unknown) => error as Error & { code?: string; status?: number },
  );
}

const PERMISSION_SENTENCE =
  "Facebook says Vibe Socials no longer has permission to post to this Page, so nothing was posted. Check on Facebook that you still manage this Page, and leave every permission switched on when Facebook asks. Reconnect Facebook Page in Settings, then retry.";

describe("metaRefusalOf: the one Meta classification", () => {
  it.each([
    [401, {}, "token"],
    [400, { type: "OAuthException", code: 190 }, "token"],
    [403, { type: "OAuthException", code: 10 }, "permission"],
    [403, { type: "OAuthException", code: 200 }, "permission"],
    [403, { type: "OAuthException", code: 299 }, "permission"],
    [400, { type: "OAuthException", code: 25, error_subcode: 2207050 }, "restricted"],
    [400, { type: "OAuthException", code: 100 }, null],
    [400, { type: "OAuthException", code: 368 }, null],
    [400, { type: "OAuthException", code: 300 }, null],
    [400, { type: "OAuthException", code: 25 }, null],
    // Fix round 2: a subcode names something narrower than the grant (Instagram's
    // 10/9053 is a feature not released; a #200 role refusal), so it is not flagged.
    [403, { type: "OAuthException", code: 10, error_subcode: 9053 }, null],
    [403, { type: "OAuthException", code: 200, error_subcode: 1234 }, null],
    [403, { type: "OAuthException", code: 200, error_subcode: null }, "permission"],
  ] as const)("status %s, %j -> %s", (status, error, kind) => {
    expect(metaRefusalOf(status, JSON.stringify({ error }))).toBe(kind);
  });

  it("is null for a body that is not JSON", () => {
    expect(metaRefusalOf(400, "<html>Bad Gateway</html>")).toBeNull();
  });
});

describe("Facebook Page: a permission refusal flags the connection and says so", () => {
  for (const [path, makeCtx] of Object.entries(PATHS)) {
    it.each([10, 200])(`${path}, code %s`, async (code) => {
      fetchMock.mockResolvedValue(graphError(403, { type: "OAuthException", code, message: "(#200) Permissions error" }));

      const error = await caught(facebookPageClient.publishVideo(makeCtx()));

      expect(error?.code).toBe("FACEBOOK_PAGE_PERMISSION_REMOVED");
      expect(error?.message).toBe(PERMISSION_SENTENCE);
      expect(publishErrorMessage("facebook_page", error!)).toBe(PERMISSION_SENTENCE);
      // Flagged exactly as a dead token is, so Settings, Needs you and the email show Reconnect.
      expect(updateMock).toHaveBeenCalledTimes(1);
      expect(updateMock.mock.calls[0][0]).toMatchObject({
        where: { id: "conn-fb" },
        data: { needsReconnect: true, lastRefreshErrorCode: "FACEBOOK_PAGE_RECONNECT_REQUIRED" },
      });
      // One request: a permission refusal is never sent again without a description or a cover.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }

  it("the sentence is built by metaPermissionRemovedMessage", () => {
    expect(metaPermissionRemovedMessage("facebook_page")).toBe(PERMISSION_SENTENCE);
  });

  it("a permission refusal after the user reconnected flags nothing and is the retryable CONNECTION_TOKEN_CHANGED", async () => {
    findUniqueMock.mockResolvedValue({ accessToken: "new-token", refreshToken: null });
    fetchMock.mockResolvedValue(graphError(403, { type: "OAuthException", code: 200 }));

    const error = await caught(facebookPageClient.publishVideo(PATHS.photo()));

    expect(error?.code).toBe("CONNECTION_TOKEN_CHANGED");
    expect(updateMock).not.toHaveBeenCalled();
  });

  for (const [path, makeCtx] of Object.entries(PATHS)) {
    it.each([10, 200])(`${path}, code %s with a subcode: not flagged, the sentence from before`, async (code) => {
      fetchMock.mockResolvedValue(graphError(403, { type: "OAuthException", code, error_subcode: 2069007, message: "(#200) Subject does not have permission" }));

      const error = await caught(facebookPageClient.publishVideo(makeCtx()));

      expect(error?.code).toBe("FACEBOOK_PAGE_PUBLISH_FAILED");
      expect(error?.message).not.toBe(PERMISSION_SENTENCE);
      expect(updateMock).not.toHaveBeenCalled();
    });
  }

  it("a video Story transfer answered 200 with a code 10 Graph error: flagged, the permission sentence", async () => {
    fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ video_id: "video-5", upload_url: "https://rupload.facebook.com/video-upload/v26.0/video-5" })),
    );
    fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ success: false, error: { type: "OAuthException", code: 10, message: "permission" } })),
    );

    const error = await caught(facebookPageClient.publishVideo({ ...PATHS.Story(), mediaItem: media("v1", "video/mp4"), mediaItems: [media("v1", "video/mp4")] }));

    expect(error?.code).toBe("FACEBOOK_PAGE_PERMISSION_REMOVED");
    expect(error?.message).toBe(PERMISSION_SENTENCE);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("a video Story transfer answered 200 with a 190 Graph error: the reconnect error, flagged", async () => {
    fetchMock.mockImplementationOnce(async () =>
      new Response(JSON.stringify({ video_id: "video-5", upload_url: "https://rupload.facebook.com/video-upload/v26.0/video-5" })),
    );
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ error: { type: "OAuthException", code: 190 } })));

    const error = await caught(facebookPageClient.publishVideo({ ...PATHS.Story(), mediaItem: media("v1", "video/mp4"), mediaItems: [media("v1", "video/mp4")] }));

    expect(error?.code).toBe("FACEBOOK_PAGE_RECONNECT_REQUIRED");
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("code 190 is unchanged: the reconnect code and sentence", async () => {
    fetchMock.mockResolvedValue(graphError(400, { type: "OAuthException", code: 190 }));

    const error = await caught(facebookPageClient.publishVideo(PATHS.photo()));

    expect(error?.code).toBe("FACEBOOK_PAGE_RECONNECT_REQUIRED");
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("an ordinary refusal of the post keeps the rules sentence and flags nothing", async () => {
    fetchMock.mockResolvedValue(graphError(400, { type: "OAuthException", code: 100, message: "Invalid parameter" }));

    const error = await caught(facebookPageClient.publishVideo(PATHS.photo()));

    expect(error?.code).toBe("FACEBOOK_PAGE_PUBLISH_FAILED");
    expect(publishErrorMessage("facebook_page", error!)).toBe(platformRefusedMessage("facebook_page"));
    expect(updateMock).not.toHaveBeenCalled();
  });
});
