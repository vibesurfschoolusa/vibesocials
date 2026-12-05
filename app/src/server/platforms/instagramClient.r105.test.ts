import type { MediaItem, SocialConnection, User } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  INSTAGRAM_RESTRICTED_TEXT,
  metaPermissionRemovedMessage,
  platformRefusedMessage,
  publishErrorMessage,
  sentenceForRecipient,
} from "@/lib/publishFailureText";
import type { PublishContext } from "@/server/platforms/types";

import { instagramClient } from "./instagramClient";

// R105-P item 1: the same Meta classification as Facebook Page
// (facebookPageClient.ts metaRefusalOf), on every Instagram call that can be
// refused: a container (photo, carousel photo, Reel) and media_publish.
// Instagram's error-codes page: code 25 / subcode 2207050 "The Instagram
// account is restricted", fixed in the Instagram app, so nothing is flagged.
const { updateMock, findUniqueMock } = vi.hoisted(() => ({ updateMock: vi.fn(), findUniqueMock: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { update: updateMock, findUnique: findUniqueMock } } }));

function connection(): SocialConnection {
  return {
    id: "conn-ig",
    platform: "instagram",
    accessToken: "page-access-token",
    refreshToken: null,
    expiresAt: null,
    accountIdentifier: "ig-account-1",
    metadata: { username: "acme", pageId: "page-1" },
    needsReconnect: false,
  } as unknown as SocialConnection;
}

function media(id: string, mimeType: string): MediaItem {
  return { id, mimeType, storageLocation: `https://blob.example.com/${id}`, metadata: null } as unknown as MediaItem;
}

function context(items: MediaItem[]): PublishContext {
  return {
    user: { id: "user-1" } as User,
    socialConnection: connection(),
    mediaItems: items,
    mediaItem: items[0],
    caption: "hello",
  };
}

const PATHS: Record<string, () => PublishContext> = {
  photo: () => context([media("m1", "image/jpeg")]),
  carousel: () => context([media("m1", "image/jpeg"), media("m2", "image/png")]),
  Reel: () => context([media("v1", "video/mp4")]),
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Every container is refused with `refusal`; nothing else is expected. */
function refuseContainers(refusal: () => Response) {
  const fetchMock = vi.fn((input: string | URL) => {
    const url = String(input);
    if (url.includes("/ig-account-1/media?")) return Promise.resolve(refusal());
    throw new Error(`Unexpected fetch in test: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function caught(promise: Promise<unknown>): Promise<(Error & { code?: string }) | null> {
  return promise.then(
    () => null,
    (error: unknown) => error as Error & { code?: string },
  );
}

const PERMISSION_SENTENCE =
  "Instagram says Vibe Socials no longer has permission to post to this account, so nothing was posted. Check on Facebook that you still manage this Instagram account and its Page, and leave every permission switched on when Facebook asks. Reconnect Instagram in Settings, then retry.";

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_URL", "");
  updateMock.mockReset();
  updateMock.mockResolvedValue({});
  findUniqueMock.mockReset();
  findUniqueMock.mockResolvedValue({ accessToken: "page-access-token", refreshToken: null });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Instagram: a permission refusal flags the connection and says so", () => {
  for (const [path, makeCtx] of Object.entries(PATHS)) {
    it.each([10, 200])(`${path}, code %s`, async (code) => {
      refuseContainers(() => json({ error: { type: "OAuthException", code, message: "(#10) permission" } }, 403));

      const error = await caught(instagramClient.publishVideo(makeCtx()));

      expect(error?.code).toBe("INSTAGRAM_PERMISSION_REMOVED");
      expect(error?.message).toBe(PERMISSION_SENTENCE);
      expect(publishErrorMessage("instagram", error!)).toBe(PERMISSION_SENTENCE);
      expect(updateMock).toHaveBeenCalledTimes(1);
      expect(updateMock.mock.calls[0][0]).toMatchObject({
        where: { id: "conn-ig" },
        data: { needsReconnect: true, lastRefreshErrorCode: "INSTAGRAM_RECONNECT_REQUIRED" },
      });
    });
  }

  for (const [path, makeCtx] of Object.entries(PATHS)) {
    it.each([10, 200])(`${path}, code %s with a subcode: not flagged, the sentence from before`, async (code) => {
      refuseContainers(() => json({ error: { type: "OAuthException", code, error_subcode: 9053, message: "not available" } }, 403));

      const error = await caught(instagramClient.publishVideo(makeCtx()));

      expect(error?.code).not.toBe("INSTAGRAM_PERMISSION_REMOVED");
      expect(error?.message).not.toBe(PERMISSION_SENTENCE);
      expect(updateMock).not.toHaveBeenCalled();
    });
  }

  it("media_publish refused for a permission: flagged, the same sentence", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/media_publish")) return Promise.resolve(json({ error: { code: 200 } }, 403));
        if (url.includes("/ig-account-1/media?")) return Promise.resolve(json({ id: "container-1" }));
        if (url.includes("fields=status_code")) return Promise.resolve(json({ status_code: "FINISHED" }));
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );

    const error = await caught(instagramClient.publishVideo(PATHS.photo()));

    expect(error?.code).toBe("INSTAGRAM_PERMISSION_REMOVED");
    expect(error?.message).toBe(PERMISSION_SENTENCE);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("the sentence is built by metaPermissionRemovedMessage; a member reads that the owner can reconnect", () => {
    expect(metaPermissionRemovedMessage("instagram")).toBe(PERMISSION_SENTENCE);
    expect(sentenceForRecipient(PERMISSION_SENTENCE, "instagram", "member")).toBe(
      "Instagram says Vibe Socials no longer has permission to post to this account, so nothing was posted. The workspace owner can reconnect Instagram; then retry.",
    );
  });

  it("code 190 is unchanged: the reconnect code", async () => {
    refuseContainers(() => json({ error: { type: "OAuthException", code: 190 } }, 400));

    const error = await caught(instagramClient.publishVideo(PATHS.photo()));

    expect(error?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
    expect(updateMock).toHaveBeenCalledTimes(1);
  });
});

describe("Instagram: a restricted account says to finish what the Instagram app asks, and is not flagged", () => {
  for (const [path, makeCtx] of Object.entries(PATHS)) {
    it(path, async () => {
      refuseContainers(() =>
        json({ error: { type: "OAuthException", code: 25, error_subcode: 2207050, message: "restricted" } }, 400),
      );

      const error = await caught(instagramClient.publishVideo(makeCtx()));

      expect(error?.code).toBe("INSTAGRAM_ACCOUNT_RESTRICTED");
      expect(error?.message).toBe(INSTAGRAM_RESTRICTED_TEXT);
      expect(publishErrorMessage("instagram", error!)).toBe(INSTAGRAM_RESTRICTED_TEXT);
      expect(updateMock).not.toHaveBeenCalled();
    });
  }

  it("reads plainly", () => {
    expect(INSTAGRAM_RESTRICTED_TEXT).toBe(
      "Instagram says this account is restricted, so nothing was posted. Open the Instagram app, sign in to this account and finish what Instagram asks there, then retry.",
    );
  });
});

describe("Instagram: an ordinary refusal of the post is unchanged", () => {
  it("a photo keeps the rules sentence, unflagged", async () => {
    refuseContainers(() => json({ error: { type: "OAuthException", code: 100, message: "Invalid parameter" } }, 400));

    const error = await caught(instagramClient.publishVideo(PATHS.photo()));

    expect(error?.code).toBe("INSTAGRAM_CONTAINER_FAILED");
    expect(publishErrorMessage("instagram", error!)).toBe(platformRefusedMessage("instagram"));
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("a carousel photo keeps its own sentence, unflagged", async () => {
    refuseContainers(() => json({ error: { type: "OAuthException", code: 100 } }, 400));

    const error = await caught(instagramClient.publishVideo(PATHS.carousel()));

    expect(error?.code).toBe("INSTAGRAM_CAROUSEL_ITEM_FAILED");
    expect(updateMock).not.toHaveBeenCalled();
  });
});
