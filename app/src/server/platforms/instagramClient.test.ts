import type { MediaItem, SocialConnection, User } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishErrorMessage } from "@/lib/publishFailureText";
import { PUBLISH_UNCONFIRMED_MESSAGE } from "@/lib/publishOutcomes";
import {
  computeInstagramCaption,
  fitInstagramTags,
  ensureFreshInstagramToken,
  INSTAGRAM_CONTAINER_MAX_AGE_MS,
  INSTAGRAM_POLL_INTERVAL_MS,
  INSTAGRAM_POLL_MAX_ATTEMPTS,
  INSTAGRAM_PUBLISH_RESERVE_MS,
  INSTAGRAM_STATUS_CHECK_INTERVAL_MS,
  INSTAGRAM_STATUS_MAX_CHECKS,
  instagramClient,
  waitForInstagramContainer,
} from "@/server/platforms/instagramClient";
import type { UploadSnapshot, UploadStateStore } from "@/server/jobs/uploadState";
import {
  MIN_REQUEST_WINDOW_MS,
  PUBLISH_BUDGET_EXCEEDED_CODE,
  PUBLISH_STEP_BUDGET_MS,
} from "@/server/platforms/publishBudget";
import { verifyInstagramPhotoRequest } from "@/server/platforms/instagramPhoto";
import { withTransientRetries } from "@/server/platforms/transientRetry";

// Instagram stores a long-lived Facebook PAGE token with no refresh path. It
// does not expire on a clock (R5-publishing M1: the stored 60-day expiresAt is
// the user token's), so nothing refuses it by date; a dead token is the Graph
// API's 190 / 401, flagged at the call that got it. instagramClient.ts imports
// connectionHealth.ts (which resolves prisma via `await import("@/lib/db")` at
// call time), so the mock below is required for the flag tests.
const { updateMock, findUniqueMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  findUniqueMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: {
      update: updateMock,
      // The guarded reconnect flag re-reads the stored tokens (connectionHealth.ts).
      findUnique: findUniqueMock,
    },
  },
}));

// What the database holds when a guarded flag re-reads the tokens: the ones
// makeConnection() builds, so by default the flag finds them unchanged and writes.
const STORED_TOKENS = { accessToken: "page-access-token", refreshToken: null };
// 2026-11-02 scale audit: another process changed the tokens meanwhile.
const ROTATED_TOKENS = { accessToken: "rotated-page-token", refreshToken: null };

beforeEach(() => {
  updateMock.mockReset();
  updateMock.mockResolvedValue({});
  findUniqueMock.mockReset();
  findUniqueMock.mockResolvedValue(STORED_TOKENS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A container status check that says the media is ready (G1: photos are checked too). */
const finishedStatus = () => new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });

function makeConnection(
  overrides: Partial<SocialConnection> = {},
): SocialConnection {
  return {
    id: "conn-1",
    userId: "user-1",
    workspaceId: "workspace-1",
    platform: "instagram",
    accessToken: "page-access-token",
    refreshToken: null,
    expiresAt: new Date("2020-01-01T00:00:00Z"),
    accountIdentifier: "ig-account-1",
    scopes: null,
    metadata: { username: "acme", pageId: "page-1" },
    needsReconnect: false,
    lastRefreshErrorCode: null,
    refreshFailedAt: null,
    reconnectEmailedAt: null,
    expiryWarnedFor: null,
    refreshExpiresAt: null,
    createdAt: new Date("2020-01-01T00:00:00Z"),
    updatedAt: new Date("2020-01-01T00:00:00Z"),
    ...overrides,
  };
}

// R5-publishing M1: the stored expiresAt is the 60 days of the user token the
// Page token was minted from; the Page token itself does not expire, so a
// connection past that date kept working on Facebook but was refused here.
describe("ensureFreshInstagramToken (the metrics sync's guard)", () => {
  it("returns the connection as it is, even past the stored expiresAt", () => {
    const connection = makeConnection({ expiresAt: new Date("2020-01-01T00:00:00Z") });

    expect(ensureFreshInstagramToken(connection)).toBe(connection);
  });
});

describe("instagramClient.refreshToken", () => {
  it("returns the connection unchanged, touching nothing, even past the stored 60-day expiresAt", async () => {
    const connection = makeConnection({ expiresAt: new Date("2020-01-01T00:00:00Z") });

    const result = await instagramClient.refreshToken!(connection);

    expect(result).toBe(connection);
    expect(updateMock).not.toHaveBeenCalled();
    expect(findUniqueMock).not.toHaveBeenCalled();
  });
});

// 2026-11-01 audit (Task 4 item 3): the Graph API reports a dead page token as
// an OAuthException with code 190 — usually with HTTP 400, not 401. Instagram
// must treat it as reconnect-required exactly like facebookPageClient does
// (same shared detection), at every Graph call of the publish flow.
describe("instagramClient.publishVideo — Graph OAuthException 190", () => {
  const AUTH_ERROR_BODY = JSON.stringify({
    error: {
      message: "Error validating access token: Session has expired.",
      type: "OAuthException",
      code: 190,
      error_subcode: 463,
    },
  });
  const PARAM_ERROR_BODY = JSON.stringify({
    error: { message: "Invalid parameter", type: "OAuthException", code: 100 },
  });

  function ctx(mimeType: string) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems() { return [this.mediaItem]; },
      mediaItem: {
        mimeType,
        storageLocation: "https://blob.example.com/m",
        metadata: null,
      } as unknown as MediaItem,
      caption: "hello",
    };
  }

  function stubGraph(routes: {
    container: () => Response;
    status?: () => Response;
    publish?: () => Response;
    permalink?: () => Response;
  }) {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("fields=permalink") && routes.permalink) return Promise.resolve(routes.permalink());
        if (url.includes("/media_publish")) return Promise.resolve(routes.publish!());
        if (url.includes("/ig-account-1/media")) return Promise.resolve(routes.container());
        // G1: a photo checks its container too; unless a test says otherwise it is ready.
        if (url.includes("fields=status_code")) return Promise.resolve(routes.status ? routes.status() : finishedStatus());
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
  }

  function expectFlagged() {
    expect(updateMock).toHaveBeenCalledTimes(1);
    const arg = updateMock.mock.calls[0][0] as { where: { id: string }; data: Record<string, unknown> };
    expect(arg.where).toEqual({ id: "conn-ig" });
    expect(arg.data.needsReconnect).toBe(true);
    expect(arg.data.lastRefreshErrorCode).toBe("INSTAGRAM_RECONNECT_REQUIRED");
    expect(arg.data).not.toHaveProperty("accessToken");
  }

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 2026-11-08: the media id is not a public locator, so after publishing the
  // client asks for the post's permalink for the Activity link. Best effort: the
  // post is live either way.
  describe("permalink for the Activity link", () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const publishPhoto = (permalink?: () => Response) => {
      stubGraph({
        container: () => json({ id: "container-1" }),
        status: () => json({ status_code: "FINISHED" }),
        publish: () => json({ id: "media-1" }),
        permalink,
      });
      return instagramClient.publishVideo(ctx("image/jpeg"));
    };

    it("returns the post's permalink as externalPostUrl", async () => {
      const result = await publishPhoto(() => json({ permalink: "https://www.instagram.com/p/DfgcZzggTmr/", id: "media-1" }));

      expect(result).toEqual({
        externalPostId: "media-1",
        externalPostUrl: "https://www.instagram.com/p/DfgcZzggTmr/",
      });
    });

    // R68 platform-clients L1: a client's handle and account id stay out of the publish log.
    it("the publish log names neither the handle nor the account id", async () => {
      await publishPhoto(() => json({ permalink: "https://www.instagram.com/p/DfgcZzggTmr/", id: "media-1" }));

      const logged = JSON.stringify(vi.mocked(console.log).mock.calls);
      expect(logged).not.toContain("acme");
      expect(logged).not.toContain("ig-account-1");
      expect(logged).toContain("Media published successfully");
    });

    it("still succeeds, without a link, when the lookup fails", async () => {
      await expect(publishPhoto(() => new Response("{}", { status: 500 }))).resolves.toEqual({
        externalPostId: "media-1",
      });
    });

    it("ignores a permalink that is not an https instagram.com link", async () => {
      await expect(publishPhoto(() => json({ permalink: "https://evil.example/p/x" }))).resolves.toEqual({
        externalPostId: "media-1",
      });
    });
  });

  it("maps an HTTP 400 OAuthException 190 from container creation to INSTAGRAM_RECONNECT_REQUIRED and flags", async () => {
    stubGraph({ container: () => new Response(AUTH_ERROR_BODY, { status: 400 }) });

    const error = await instagramClient
      .publishVideo(ctx("image/jpeg"))
      .then(() => null)
      .catch((e: unknown) => e as Error & { code?: string });

    expect(error?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
    expect(error?.message).not.toContain("Session has expired");
    expectFlagged();
  });

  it("maps an HTTP 400 OAuthException 190 from media_publish to the reconnect error and flags", async () => {
    vi.useFakeTimers();
    stubGraph({
      container: () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }),
      publish: () => new Response(AUTH_ERROR_BODY, { status: 400 }),
    });

    const promise = instagramClient
      .publishVideo(ctx("image/jpeg"))
      .then(() => null)
      .catch((e: unknown) => e as Error & { code?: string });
    await vi.advanceTimersByTimeAsync(3_000);

    expect((await promise)?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
    expectFlagged();
  });

  it("stops polling and maps an OAuthException 190 from the video status check to the reconnect error", async () => {
    vi.useFakeTimers();
    const statusMock = vi.fn(() => new Response(AUTH_ERROR_BODY, { status: 400 }));
    stubGraph({
      container: () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }),
      status: statusMock,
    });

    const promise = instagramClient
      .publishVideo(ctx("video/mp4"))
      .then(() => null)
      .catch((e: unknown) => e as Error & { code?: string });
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await promise)?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
    expect(statusMock).toHaveBeenCalledTimes(1);
    expectFlagged();
  });

  it("keeps a non-auth Graph error (code 100) as INSTAGRAM_CONTAINER_FAILED without flagging", async () => {
    stubGraph({ container: () => new Response(PARAM_ERROR_BODY, { status: 400 }) });

    const error = await instagramClient
      .publishVideo(ctx("image/jpeg"))
      .then(() => null)
      .catch((e: unknown) => e as Error & { code?: string });

    expect(error?.code).toBe("INSTAGRAM_CONTAINER_FAILED");
    expect(updateMock).not.toHaveBeenCalled();
  });

  // 2026-11-02 scale audit (jobs, token refresh): every flag is guarded by
  // the tokens the rejected call sent. When another process changed them (the
  // user reconnected), nothing is flagged and the call fails with the plain,
  // retryable CONNECTION_TOKEN_CHANGED instead of INSTAGRAM_RECONNECT_REQUIRED.
  describe("a rejected token whose stored tokens changed meanwhile", () => {
    const failureOf = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (e: unknown) => e as Error & { code?: string },
      );

    beforeEach(() => {
      findUniqueMock.mockResolvedValue(ROTATED_TOKENS);
    });

    it("container creation 401: CONNECTION_TOKEN_CHANGED and no flag", async () => {
      stubGraph({ container: () => new Response("{}", { status: 401 }) });

      const error = await failureOf(instagramClient.publishVideo(ctx("image/jpeg")));

      expect(error?.code).toBe("CONNECTION_TOKEN_CHANGED");
      expect(updateMock).not.toHaveBeenCalled();
    });

    it("container creation OAuthException 190: CONNECTION_TOKEN_CHANGED and no flag", async () => {
      stubGraph({ container: () => new Response(AUTH_ERROR_BODY, { status: 400 }) });

      const error = await failureOf(instagramClient.publishVideo(ctx("image/jpeg")));

      expect(error?.code).toBe("CONNECTION_TOKEN_CHANGED");
      expect(updateMock).not.toHaveBeenCalled();
    });

    it("media_publish 401: CONNECTION_TOKEN_CHANGED and no flag", async () => {
      vi.useFakeTimers();
      stubGraph({
        container: () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }),
        publish: () => new Response("{}", { status: 401 }),
      });

      const promise = failureOf(instagramClient.publishVideo(ctx("image/jpeg")));
      await vi.advanceTimersByTimeAsync(3_000);

      expect((await promise)?.code).toBe("CONNECTION_TOKEN_CHANGED");
      expect(updateMock).not.toHaveBeenCalled();
    });

    it("media_publish OAuthException 190: CONNECTION_TOKEN_CHANGED and no flag", async () => {
      vi.useFakeTimers();
      stubGraph({
        container: () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }),
        publish: () => new Response(AUTH_ERROR_BODY, { status: 400 }),
      });

      const promise = failureOf(instagramClient.publishVideo(ctx("image/jpeg")));
      await vi.advanceTimersByTimeAsync(3_000);

      expect((await promise)?.code).toBe("CONNECTION_TOKEN_CHANGED");
      expect(updateMock).not.toHaveBeenCalled();
    });

    it("video status poll 401: CONNECTION_TOKEN_CHANGED and no flag", async () => {
      vi.useFakeTimers();
      stubGraph({
        container: () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }),
        status: () => new Response("{}", { status: 401 }),
      });

      const promise = failureOf(instagramClient.publishVideo(ctx("video/mp4")));
      await vi.advanceTimersByTimeAsync(5_000);

      expect((await promise)?.code).toBe("CONNECTION_TOKEN_CHANGED");
      expect(updateMock).not.toHaveBeenCalled();
    });

  });

  it("a connection past its stored 60-day expiresAt still publishes (the Page token does not expire)", async () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    stubGraph({
      container: () => json({ id: "container-1" }),
      status: () => json({ status_code: "FINISHED" }),
      publish: () => json({ id: "media-1" }),
      permalink: () => new Response("{}", { status: 500 }),
    });

    const result = await instagramClient.publishVideo({
      ...ctx("image/jpeg"),
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: new Date("2020-01-01T00:00:00Z") }),
    });

    expect(result).toEqual({ externalPostId: "media-1" });
    expect(updateMock).not.toHaveBeenCalled();
  });
});


describe("computeInstagramCaption (2,200-character limit, 2026-11-01 audit)", () => {
  it("leaves a caption at or under the limit untouched", () => {
    expect(computeInstagramCaption("hello")).toBe("hello");
    const exactly = "a".repeat(2200);
    expect(computeInstagramCaption(exactly)).toBe(exactly);
  });

  it("truncates an over-long caption to 2,200 characters", () => {
    expect(computeInstagramCaption("a".repeat(2201))).toBe("a".repeat(2200));
  });

  it("counts graphemes, never splitting an emoji sequence", () => {
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}"; // one grapheme, 8 UTF-16 units
    const result = computeInstagramCaption(family.repeat(2201));
    expect(result).toBe(family.repeat(2200));
  });

  // R62 platform-clients L1: the cut is at the last whole word, so a #tag or
  // @mention is never sent in part.
  it("a cut inside \"@surfer21\": no \"@surfer2\" is sent", () => {
    const caption = `${"a".repeat(2191)} @surfer21`; // the limit falls after "@surfer2"
    const result = computeInstagramCaption(caption);
    expect(result).toBe("a".repeat(2191));
    expect(result).not.toContain("@surfer2");
  });

  // R62 review low 1: a script written without spaces is cut by graphemes,
  // not walked back to one early space.
  it("a space-free script with one early space keeps 2,200 graphemes", () => {
    const result = computeInstagramCaption(`見出し ${"本".repeat(3000)}`);
    expect(result).toBe(`見出し ${"本".repeat(2196)}`);
    expect(Array.from(new Intl.Segmenter().segment(result))).toHaveLength(2200);
  });

  it("no space before the limit: the plain grapheme cut", () => {
    expect(computeInstagramCaption(`${"a".repeat(2300)} @surfer21`)).toBe("a".repeat(2200));
  });
});

describe("instagramClient.publishVideo — caption limit", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the truncated caption to the media container", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("/ig-account-1/media")) {
        // Container creation fails once we have the request URL to inspect.
        return Promise.resolve(new Response("{}", { status: 400 }));
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await instagramClient
      .publishVideo({
        user: { id: "user-1" } as unknown as User,
        socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
        get mediaItems() { return [this.mediaItem]; },
        mediaItem: {
          mimeType: "image/jpeg",
          storageLocation: "https://blob.example.com/m",
          metadata: null,
        } as unknown as MediaItem,
        caption: "b".repeat(3000),
      })
      .catch(() => null);

    const containerUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(containerUrl.searchParams.get("caption")).toBe("b".repeat(2200));
  });
});

// 2026-11-08: Instagram refuses a non-JPEG or a photo outside 4:5..1.91:1, so a
// photo is handed over through the signed /api/instagram-photo copy; a video
// (REELS) still uses the stored blob URL.
describe("instagramClient.publishVideo — which URL Instagram fetches", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function containerUrlFor(mimeType: string): Promise<URL> {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NEXTAUTH_URL", "https://vibesocials.wtf");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("/ig-account-1/media")) {
        return Promise.resolve(new Response("{}", { status: 400 }));
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await instagramClient
      .publishVideo({
        user: { id: "user-1" } as unknown as User,
        socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
        get mediaItems() { return [this.mediaItem]; },
        mediaItem: {
          mimeType,
          storageLocation: "https://blob.example.com/m",
          metadata: null,
        } as unknown as MediaItem,
        caption: "hi",
      })
      .catch(() => null);

    // R88-P item 3: a photo's head is read for its shape first (refused here); the container call follows.
    const graphCall = fetchMock.mock.calls.find(([input]) => String(input).includes("/ig-account-1/"));
    return new URL(String(graphCall?.[0]));
  }

  it("gives Instagram the signed JPEG copy of a photo", async () => {
    const imageUrl = new URL(String((await containerUrlFor("image/png")).searchParams.get("image_url")));

    expect(`${imageUrl.origin}${imageUrl.pathname}`).toBe("https://vibesocials.wtf/api/instagram-photo");
    expect(imageUrl.searchParams.get("src")).toBe("https://blob.example.com/m");
    expect(
      verifyInstagramPhotoRequest(
        imageUrl.searchParams.get("src"),
        imageUrl.searchParams.get("exp"),
        imageUrl.searchParams.get("sig"),
      ),
    ).toBe(true);
  });

  it("gives Instagram the stored URL of a video", async () => {
    const containerUrl = await containerUrlFor("video/mp4");

    expect(containerUrl.searchParams.get("video_url")).toBe("https://blob.example.com/m");
    expect(containerUrl.searchParams.get("image_url")).toBeNull();
  });
});

// 2026-11-01 scale audit (platform limits, V11/V12): Meta throttles with a
// body `error.code` (4, 17, 32, 613, 80001, 80002) on HTTP 400, not 429. Those
// become RATE_LIMITED; Instagram's publishing cap (code 9 / subcode 2207042)
// is a daily_limit; suspected spam (code 4 / subcode 2207051) is NOT a limit.
describe("instagramClient.publishVideo — rate limits (RATE_LIMITED)", () => {
  const graphError = (code: number, subcode?: number, headers: Record<string, string> = {}) =>
    new Response(
      JSON.stringify({
        error: { message: "m", type: "OAuthException", code, error_subcode: subcode },
      }),
      { status: 400, headers },
    );

  function ctx(mimeType: string) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems() { return [this.mediaItem]; },
      mediaItem: {
        mimeType,
        storageLocation: "https://blob.example.com/m",
        metadata: null,
      } as unknown as MediaItem,
      caption: "hello",
    };
  }

  function stubGraph(routes: { container: () => Response; status?: () => Response; publish?: () => Response }) {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/media_publish")) return Promise.resolve(routes.publish!());
        if (url.includes("/ig-account-1/media")) return Promise.resolve(routes.container());
        // G1: a photo checks its container too; unless a test says otherwise it is ready.
        if (url.includes("fields=status_code")) return Promise.resolve(routes.status ? routes.status() : finishedStatus());
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
  }

  type LimitedError = Error & { code?: string; kind?: string; retryAt?: number | null; platform?: string };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e as LimitedError,
    );

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("container 400 code 80002 -> RATE_LIMITED, not INSTAGRAM_CONTAINER_FAILED, and no reconnect flag", async () => {
    stubGraph({ container: () => graphError(80002) });

    const error = await failure(instagramClient.publishVideo(ctx("image/jpeg")));

    expect(error).toMatchObject({ code: "RATE_LIMITED", platform: "instagram", kind: "rate_limited" });
    expect(error?.message).toBe("Instagram is limiting requests right now.");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("uses the business-use-case estimate (minutes) as retryAt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    stubGraph({
      container: () =>
        graphError(80002, undefined, {
          "X-Business-Use-Case-Usage": JSON.stringify({
            "ig-account-1": [{ type: "instagram", estimated_time_to_regain_access: 4 }],
          }),
        }),
    });

    const error = await failure(instagramClient.publishVideo(ctx("image/jpeg")));

    expect(error?.retryAt).toBe(Date.parse("2026-11-01T12:00:00Z") + 4 * 60_000);
  });

  it("media_publish 400 code 9 / subcode 2207042 -> RATE_LIMITED daily_limit (24 h)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
    stubGraph({
      container: () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }),
      publish: () => graphError(9, 2207042),
    });

    // The photo's container is ready at once (G1), so media_publish is refused at 12:00:00.
    const error = await failure(instagramClient.publishVideo(ctx("image/jpeg")));

    expect(error).toMatchObject({ code: "RATE_LIMITED", kind: "daily_limit" });
    expect(error?.retryAt).toBe(Date.parse("2026-11-01T12:00:00Z") + 24 * 60 * 60_000);
  });

  it("a rate limit during the video status poll stops polling with RATE_LIMITED", async () => {
    vi.useFakeTimers();
    const statusMock = vi.fn(() => graphError(4));
    stubGraph({
      container: () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }),
      status: statusMock,
    });

    const promise = failure(instagramClient.publishVideo(ctx("video/mp4")));
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await promise)?.code).toBe("RATE_LIMITED");
    expect(statusMock).toHaveBeenCalledTimes(1);
  });

  // R32 platform-clients L1: nothing is live before media_publish, so a brief
  // Meta error on the container is retried in-step like the other uploads.
  it("a container answered 500 once is retried in-step and the post goes out", async () => {
    vi.useFakeTimers();
    const container = vi
      .fn(() => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }))
      .mockImplementationOnce(() => new Response("{}", { status: 500 }));
    const publish = vi.fn(() => new Response(JSON.stringify({ id: "media-1" }), { status: 200 }));
    stubGraph({ container, publish });

    const promise = withTransientRetries(() => instagramClient.publishVideo(ctx("image/jpeg")), { sleep: async () => {} });
    await vi.advanceTimersByTimeAsync(3_000);

    await expect(promise).resolves.toBeTruthy();
    expect(container).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("a container failure carries its status, and a 400 is tried once", async () => {
    stubGraph({ container: () => new Response("{}", { status: 500 }) });
    expect(await failure(instagramClient.publishVideo(ctx("image/jpeg")))).toMatchObject({ code: "INSTAGRAM_CONTAINER_FAILED", status: 500 });

    const container = vi.fn(() => new Response("{}", { status: 400 }));
    stubGraph({ container });
    const refused = await failure(
      withTransientRetries(() => instagramClient.publishVideo(ctx("image/jpeg")), { sleep: async () => {} }),
    );
    expect(refused).toMatchObject({ code: "INSTAGRAM_CONTAINER_FAILED", status: 400 });
    expect(container).toHaveBeenCalledTimes(1);
  });

  it("suspected spam (code 4 / subcode 2207051) is not a rate limit: INSTAGRAM_CONTAINER_FAILED", async () => {
    stubGraph({ container: () => graphError(4, 2207051) });

    const error = await failure(instagramClient.publishVideo(ctx("image/jpeg")));

    expect(error?.code).toBe("INSTAGRAM_CONTAINER_FAILED");
  });

  // 2026-11-01 scale audit (jobs H6, Review Focus 5): `media_publish` is the
  // commit call. An ambiguous outcome there is PUBLISH_UNCONFIRMED and is never
  // re-run (a re-run would build a second container and post again).
  describe("commit call (media_publish)", () => {
    const containerOk = () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 });

    /** Run an image publish to completion (its container check answers at once). */
    async function publishFailure(ctxValue = ctx("image/jpeg")) {
      vi.useFakeTimers();
      const promise = failure(instagramClient.publishVideo(ctxValue));
      await vi.advanceTimersByTimeAsync(3_000);
      return promise;
    }

    it("media_publish 500 -> PUBLISH_UNCONFIRMED, without flagging the connection", async () => {
      const publish = vi.fn(() => new Response("{}", { status: 500 }));
      stubGraph({ container: containerOk, publish });

      const error = await publishFailure();

      expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
      expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it("media_publish 500 is not re-run by the in-step retry: one container, one publish", async () => {
      vi.useFakeTimers();
      const container = vi.fn(containerOk);
      const publish = vi.fn(() => new Response("{}", { status: 500 }));
      stubGraph({ container, publish });

      const promise = failure(
        withTransientRetries(() => instagramClient.publishVideo(ctx("image/jpeg")), { sleep: async () => {} }),
      );
      await vi.advanceTimersByTimeAsync(3_000);

      expect((await promise)?.code).toBe("PUBLISH_UNCONFIRMED");
      expect(container).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it("a connection dropped after media_publish was sent -> PUBLISH_UNCONFIRMED", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL) => {
          if (String(input).includes("/media_publish")) {
            return Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }));
          }
          if (String(input).includes("fields=status_code")) return Promise.resolve(finishedStatus());
          return Promise.resolve(containerOk());
        }),
      );

      expect((await publishFailure())?.code).toBe("PUBLISH_UNCONFIRMED");
    });

    it("a media_publish that never connected is rethrown unchanged (provably not sent)", async () => {
      const neverConnected = new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL) =>
          String(input).includes("/media_publish")
            ? Promise.reject(neverConnected)
            : Promise.resolve(String(input).includes("fields=status_code") ? finishedStatus() : containerOk()),
        ),
      );

      expect(await publishFailure()).toBe(neverConnected);
    });

    // Final review F4 (I2): a 2xx media_publish means the post may be live, so a
    // success body that cannot be read or parsed is PUBLISH_UNCONFIRMED.
    it.each([
      ["invalid JSON", () => new Response("<html>ok</html>", { status: 200 })],
      [
        "a body that errors mid-read",
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(new TypeError("terminated"));
              },
            }),
            { status: 200 },
          ),
      ],
    ] as const)("a 2xx media_publish with %s -> PUBLISH_UNCONFIRMED, published once", async (_name, make) => {
      const publish = vi.fn(make);
      stubGraph({ container: containerOk, publish });

      const error = await publishFailure();

      expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
      expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    // 2026-11-02 scale audit (jobs): media_publish answered 2xx ("created")
    // but the parsed body has no post id: PUBLISH_UNCONFIRMED, not a success with
    // an undefined externalPostId.
    it.each([
      ["{}", "{}"],
      ["an empty id", JSON.stringify({ id: "" })],
      ["a numeric id", JSON.stringify({ id: 17 })],
      ["a JSON null body", "null"],
    ])("a 2xx media_publish with %s -> PUBLISH_UNCONFIRMED, published once", async (_name, body) => {
      const publish = vi.fn(() => new Response(body, { status: 200 }));
      stubGraph({ container: containerOk, publish });

      const error = await publishFailure();

      expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
      expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it("a 2xx media_publish with an id succeeds with it as externalPostId", async () => {
      stubGraph({
        container: containerOk,
        publish: () => new Response(JSON.stringify({ id: "media-1" }), { status: 200 }),
      });
      vi.useFakeTimers();

      const promise = instagramClient.publishVideo(ctx("image/jpeg"));
      await vi.advanceTimersByTimeAsync(3_000);

      await expect(promise).resolves.toEqual({ externalPostId: "media-1" });
    });

    it("media_publish 400 keeps INSTAGRAM_PUBLISH_FAILED", async () => {
      stubGraph({ container: containerOk, publish: () => new Response("{}", { status: 400 }) });

      expect((await publishFailure())?.code).toBe("INSTAGRAM_PUBLISH_FAILED");
    });

    it("media_publish 401 keeps the reconnect error and still flags the connection", async () => {
      stubGraph({ container: containerOk, publish: () => new Response("{}", { status: 401 }) });

      const error = await publishFailure();

      expect(error?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
      expect(updateMock).toHaveBeenCalledTimes(1);
    });

    it("a 5xx on the container call (before the commit) is NOT unconfirmed", async () => {
      stubGraph({ container: () => new Response("{}", { status: 500 }) });

      expect((await publishFailure())?.code).toBe("INSTAGRAM_CONTAINER_FAILED");
    });
  });
});

// 2026-11-01 scale audit (step budget, Task 7): the in-step container poll
// (5 s x up to 30) is bounded by the step deadline. It stops while
// INSTAGRAM_PUBLISH_RESERVE_MS is still left for media_publish and ends with
// INSTAGRAM_VIDEO_TIMEOUT - nothing was published at that point, so a retry is
// safe. 2026-11-02 scale audit (jobs L5): it now serves only a caller with no
// upload-state store; a platform step polls across steps instead (next suite).
describe("waitForInstagramContainer", () => {
  type CodedError = Error & { code?: string };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e as CodedError,
    );

  const status = (statusCode: string) => new Response(JSON.stringify({ status_code: statusCode }), { status: 200 });

  /** A manual clock: `sleep` advances it, so a poll loop runs without real waiting. */
  function makeClock(start = Date.parse("2026-11-01T12:00:00Z")) {
    let time = start;
    return {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
  }

  function stubStatus(answer: (call: number) => Response) {
    let call = 0;
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(answer(++call)));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  const baseOptions = {
    containerId: "container-1",
    accessToken: "page-access-token",
    connection: { id: "conn-ig", accessToken: "page-access-token", refreshToken: null },
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the documented poll constants", () => {
    expect(INSTAGRAM_POLL_INTERVAL_MS).toBe(5_000);
    expect(INSTAGRAM_POLL_MAX_ATTEMPTS).toBe(30);
    expect(INSTAGRAM_PUBLISH_RESERVE_MS).toBe(20_000);
  });

  it("resolves once the container is FINISHED, after one interval per check", async () => {
    const clock = makeClock();
    const start = clock.now();
    const fetchMock = stubStatus((call) => status(call < 3 ? "IN_PROGRESS" : "FINISHED"));

    await waitForInstagramContainer({ ...baseOptions, sleep: clock.sleep, now: clock.now });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(clock.now() - start).toBe(3 * INSTAGRAM_POLL_INTERVAL_MS);
  });

  it("throws INSTAGRAM_VIDEO_PROCESSING_ERROR when Instagram reports ERROR", async () => {
    const clock = makeClock();
    stubStatus(() => status("ERROR"));

    const error = await failure(waitForInstagramContainer({ ...baseOptions, sleep: clock.sleep, now: clock.now }));

    expect(error?.code).toBe("INSTAGRAM_VIDEO_PROCESSING_ERROR");
  });

  it("without a deadline, gives up after INSTAGRAM_POLL_MAX_ATTEMPTS checks with INSTAGRAM_VIDEO_TIMEOUT", async () => {
    const clock = makeClock();
    const fetchMock = stubStatus(() => status("IN_PROGRESS"));

    const error = await failure(waitForInstagramContainer({ ...baseOptions, sleep: clock.sleep, now: clock.now }));

    expect(error?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
    expect(fetchMock).toHaveBeenCalledTimes(INSTAGRAM_POLL_MAX_ATTEMPTS);
  });

  it("keeps polling after a transient non-auth HTTP error", async () => {
    const clock = makeClock();
    const fetchMock = stubStatus((call) => (call === 1 ? new Response("{}", { status: 500 }) : status("FINISHED")));

    await waitForInstagramContainer({ ...baseOptions, sleep: clock.sleep, now: clock.now });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("flags the connection it was given and throws the reconnect error on a dead token", async () => {
    const clock = makeClock();
    stubStatus(() => new Response("{}", { status: 401 }));

    const error = await failure(waitForInstagramContainer({ ...baseOptions, sleep: clock.sleep, now: clock.now }));

    expect(error?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect((updateMock.mock.calls[0][0] as { where: { id: string } }).where).toEqual({ id: "conn-ig" });
  });

  it("does not flag, and throws CONNECTION_TOKEN_CHANGED, when the stored tokens changed since the poll started", async () => {
    const clock = makeClock();
    findUniqueMock.mockResolvedValue(ROTATED_TOKENS);
    stubStatus(() => new Response("{}", { status: 401 }));

    const error = await failure(waitForInstagramContainer({ ...baseOptions, sleep: clock.sleep, now: clock.now }));

    expect(error?.code).toBe("CONNECTION_TOKEN_CHANGED");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("with 40 s left and a container stuck IN_PROGRESS, stops with INSTAGRAM_VIDEO_TIMEOUT while the publish reserve is still left", async () => {
    const clock = makeClock();
    const deadline = clock.now() + 40_000;
    const fetchMock = stubStatus(() => status("IN_PROGRESS"));

    const error = await failure(
      waitForInstagramContainer({ ...baseOptions, deadline, sleep: clock.sleep, now: clock.now }),
    );

    expect(error?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
    // At least the media_publish reserve is still there for a retry-free hand-off.
    expect(deadline - clock.now()).toBeGreaterThanOrEqual(INSTAGRAM_PUBLISH_RESERVE_MS);
    // 40 s - 20 s reserve = 20 s of polling: checks at +5 s, +10 s and +15 s
    // (each needs the 5 s wait and a >= 5 s request window before the reserve).
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // media_publish is never requested by the poll.
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes("media_publish"))).toHaveLength(0);
  });

  it("clamps each status request to the time left before the publish reserve", async () => {
    const clock = makeClock();
    const deadline = clock.now() + 40_000;
    stubStatus(() => status("IN_PROGRESS"));
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    await failure(waitForInstagramContainer({ ...baseOptions, deadline, sleep: clock.sleep, now: clock.now }));

    // Before the reserve there are 15 s, 10 s and 5 s left at the three checks
    // (never the 30 s default): the check cannot eat the reserve.
    expect(setTimeoutSpy.mock.calls.map((c) => c[1])).toEqual([15_000, 10_000, 5_000]);
  });

  it("does not poll at all when the reserve plus one wait and request would not fit", async () => {
    const clock = makeClock();
    const deadline = clock.now() + INSTAGRAM_PUBLISH_RESERVE_MS + INSTAGRAM_POLL_INTERVAL_MS + MIN_REQUEST_WINDOW_MS - 1;
    const fetchMock = stubStatus(() => status("FINISHED"));

    const error = await failure(
      waitForInstagramContainer({ ...baseOptions, deadline, sleep: clock.sleep, now: clock.now }),
    );

    expect(error?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// 2026-11-02 scale audit (jobs L5): with an upload-state store a REELS video is
// not polled inside one step. Meta recommends one status query a minute for at
// most five minutes (https://developers.facebook.com/docs/instagram-platform/content-publishing),
// so the first step creates the container and saves { containerId, createdAt,
// checks: 0 }, and each later step makes ONE status check. Only a step that sees
// FINISHED calls media_publish (the commit), in that same claimed step.
describe("instagramClient.publishVideo — container polling across steps", () => {
  type CodedError = Error & { code?: string };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e as CodedError,
    );

  const NOW = Date.parse("2026-11-02T10:00:00Z");
  const KIND = "instagram_container";

  const containerOk = () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 });
  const status = (code: string) => new Response(JSON.stringify({ status_code: code }), { status: 200 });
  const publishOk = () => new Response(JSON.stringify({ id: "media-1" }), { status: 200 });
  const graphError = (code: number) =>
    new Response(JSON.stringify({ error: { message: "m", type: "OAuthException", code } }), { status: 400 });
  const AUTH_ERROR_BODY = JSON.stringify({
    error: { message: "Session has expired.", type: "OAuthException", code: 190 },
  });

  interface ContainerState {
    containerId: string;
    createdAt: string;
    checks: number;
  }

  /** A one-result store that behaves like uploadState.ts: it holds a snapshot per kind. */
  function makeStore(initial?: unknown) {
    const kept = new Map<string, UploadSnapshot<unknown, unknown>>();
    if (initial !== undefined) kept.set(KIND, { data: initial });
    const store = {
      load: vi.fn(async (kind: string) => kept.get(kind) ?? null),
      save: vi.fn(async (kind: string, snapshot: UploadSnapshot<unknown, unknown>) => {
        kept.set(kind, snapshot);
      }),
      clear: vi.fn(async () => {
        kept.clear();
      }),
    };
    return {
      store: store as unknown as UploadStateStore,
      mocks: store,
      /** What is saved for the container kind right now. */
      saved: () => kept.get(KIND) ?? null,
      savedData: () => (kept.get(KIND)?.data ?? null) as ContainerState | null,
    };
  }

  /** A saved state whose container was created `ageMs` ago (a minute by default). */
  const stateWith = (checks: number, ageMs = 60_000): ContainerState => ({
    containerId: "container-1",
    createdAt: new Date(NOW - ageMs).toISOString(),
    checks,
  });
  const HOUR = 3_600_000;

  function ctx(store: UploadStateStore | undefined, extra: { deadline?: number; mimeType?: string } = {}) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems() { return [this.mediaItem]; },
      mediaItem: {
        mimeType: extra.mimeType ?? "video/mp4",
        storageLocation: "https://blob.example.com/m",
        metadata: null,
      } as unknown as MediaItem,
      caption: "hello",
      deadline: extra.deadline,
      uploadState: store,
    };
  }

  type Route = () => Response | Promise<Response>;
  function stubGraph(routes: { container?: Route; status?: Route; publish?: Route }) {
    const container = vi.fn<Route>(routes.container ?? containerOk);
    const statusCheck = vi.fn<Route>(routes.status ?? (() => status("FINISHED")));
    const publish = vi.fn<Route>(routes.publish ?? publishOk);
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/media_publish")) return Promise.resolve(publish());
        if (url.includes("/ig-account-1/media")) return Promise.resolve(container());
        if (url.includes("fields=status_code")) return Promise.resolve(statusCheck());
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
    return { container, status: statusCheck, publish };
  }

  const continuation = { continuation: { resumeAt: NOW + 60_000 } };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("uses Meta's recommended cadence: once a minute, at most five checks", () => {
    expect(INSTAGRAM_STATUS_CHECK_INTERVAL_MS).toBe(60_000);
    expect(INSTAGRAM_STATUS_MAX_CHECKS).toBe(5);
  });

  it("treats a saved container as stale after 23 h, an hour short of Meta's 24 h expiry", () => {
    expect(INSTAGRAM_CONTAINER_MAX_AGE_MS).toBe(23 * HOUR);
  });

  describe("the first step (no saved state)", () => {
    it("creates the container once, saves checks 0, and continues in 60 s without publishing", async () => {
      const { store, savedData, saved } = makeStore();
      const graph = stubGraph({});

      const result = await instagramClient.publishVideo(ctx(store));

      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ continuation: { resumeAt: NOW + 60_000 } });
      expect(result.externalPostId).toBeUndefined();
      expect(savedData()).toEqual({ containerId: "container-1", createdAt: new Date(NOW).toISOString(), checks: 0 });
      // Nothing is secret, so nothing is sealed.
      expect(saved()).not.toHaveProperty("secret");
      // No status query and no commit call in this step.
      expect(graph.status).not.toHaveBeenCalled();
      expect(graph.publish).not.toHaveBeenCalled();
    });

    it("never stores the access token", async () => {
      const { store, mocks } = makeStore();
      stubGraph({});

      await instagramClient.publishVideo(ctx(store));

      expect(mocks.save).toHaveBeenCalledTimes(1);
      expect(mocks.save.mock.calls[0][0]).toBe(KIND);
      expect(JSON.stringify(mocks.save.mock.calls)).not.toContain("page-access-token");
    });

    it("starts over when the saved data is not a container state (nothing was published, so that is safe)", async () => {
      const { store, savedData } = makeStore({ containerId: 17, checks: "two" });
      const graph = stubGraph({});

      const result = await instagramClient.publishVideo(ctx(store));

      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(result.continuation).toEqual({ resumeAt: NOW + 60_000 });
      expect(savedData()).toMatchObject({ containerId: "container-1", checks: 0 });
    });

    it("a throttled container call is RATE_LIMITED and saves nothing", async () => {
      const { store, mocks } = makeStore();
      stubGraph({ container: () => graphError(80002) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe("RATE_LIMITED");
      expect(mocks.save).not.toHaveBeenCalled();
    });

    // A container answer without a usable id used to be saved as `containerId: undefined`;
    // the next step then started over, over and over, leaving a container behind each time.
    it.each([
      ["no id", "{}"],
      ["an empty id", JSON.stringify({ id: "" })],
      ["a numeric id", JSON.stringify({ id: 17 })],
      ["a null id", JSON.stringify({ id: null })],
      ["a JSON null body", "null"],
      ["a body that is not JSON", "<html>ok</html>"],
    ])("a 200 container answer with %s is INSTAGRAM_CONTAINER_FAILED and saves nothing", async (_name, body) => {
      const { store, mocks } = makeStore();
      const graph = stubGraph({ container: () => new Response(body, { status: 200 }) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe("INSTAGRAM_CONTAINER_FAILED");
      expect(mocks.save).not.toHaveBeenCalled();
      expect(graph.status).not.toHaveBeenCalled();
      expect(graph.publish).not.toHaveBeenCalled();
    });

    it("a 200 container answer without an id fails an image publish too, before media_publish", async () => {
      const { store } = makeStore();
      const graph = stubGraph({ container: () => new Response("{}", { status: 200 }) });

      const error = await failure(instagramClient.publishVideo(ctx(store, { mimeType: "image/jpeg" })));

      expect(error?.code).toBe("INSTAGRAM_CONTAINER_FAILED");
      expect(graph.publish).not.toHaveBeenCalled();
    });

    it("a failed save propagates: the step fails, the platform is never asked to publish", async () => {
      const { store, mocks } = makeStore();
      mocks.save.mockRejectedValueOnce(Object.assign(new Error("claim gone"), { code: "RESULT_CLAIM_LOST" }));
      const graph = stubGraph({});

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe("RESULT_CLAIM_LOST");
      expect(graph.publish).not.toHaveBeenCalled();
    });
  });

  describe("a later step (state present): one status check", () => {
    it("FINISHED: media_publish once, in this step, then success with the post id", async () => {
      const { store } = makeStore(stateWith(2));
      const graph = stubGraph({ status: () => status("FINISHED") });

      const result = await instagramClient.publishVideo(ctx(store));

      expect(result).toEqual({ externalPostId: "media-1" });
      expect(graph.status).toHaveBeenCalledTimes(1);
      expect(graph.publish).toHaveBeenCalledTimes(1);
      const fetchMock = vi.mocked(globalThis.fetch);
      const publishUrl = new URL(String(fetchMock.mock.calls.find((c) => String(c[0]).includes("/media_publish"))![0]));
      expect(publishUrl.searchParams.get("creation_id")).toBe("container-1");
      // Lost ack: the saved container is reused, never replaced.
      expect(graph.container).not.toHaveBeenCalled();
    });

    it("checks the status of the SAVED container, not a new one", async () => {
      const { store } = makeStore(stateWith(0));
      stubGraph({ status: () => status("IN_PROGRESS") });

      await instagramClient.publishVideo(ctx(store));

      const fetchMock = vi.mocked(globalThis.fetch);
      const statusCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("fields=status_code"));
      expect(statusCalls).toHaveLength(1);
      expect(String(statusCalls[0][0])).toContain("/container-1?");
    });

    it("IN_PROGRESS: counts the check, saves it, and continues in 60 s without publishing", async () => {
      const { store, savedData } = makeStore(stateWith(1));
      const graph = stubGraph({ status: () => status("IN_PROGRESS") });

      const result = await instagramClient.publishVideo(ctx(store));

      expect(result).toEqual(continuation);
      expect(savedData()).toMatchObject({ containerId: "container-1", checks: 2 });
      expect(graph.publish).not.toHaveBeenCalled();
      expect(graph.container).not.toHaveBeenCalled();
    });

    it("IN_PROGRESS on the 5th check: INSTAGRAM_VIDEO_TIMEOUT, and media_publish is never requested", async () => {
      const { store } = makeStore(stateWith(INSTAGRAM_STATUS_MAX_CHECKS - 1));
      const graph = stubGraph({ status: () => status("IN_PROGRESS") });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
      expect(graph.publish).not.toHaveBeenCalled();
    });

    it("FINISHED on the 5th check still publishes", async () => {
      const { store } = makeStore(stateWith(INSTAGRAM_STATUS_MAX_CHECKS - 1));
      const graph = stubGraph({ status: () => status("FINISHED") });

      await expect(instagramClient.publishVideo(ctx(store))).resolves.toEqual({ externalPostId: "media-1" });
      expect(graph.publish).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["ERROR", "INSTAGRAM_VIDEO_PROCESSING_ERROR"],
      ["EXPIRED", "INSTAGRAM_CONTAINER_EXPIRED"],
      // A container that is already PUBLISHED before our own media_publish was
      // published by something else or by a lost earlier try; either way we cannot say
      // what is live, and we do not call media_publish on it.
      ["PUBLISHED", "PUBLISH_UNCONFIRMED"],
    ])("%s -> %s, and media_publish is never requested", async (statusCode, code) => {
      const { store } = makeStore(stateWith(1));
      const graph = stubGraph({ status: () => status(statusCode) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe(code);
      expect(graph.publish).not.toHaveBeenCalled();
    });

    it("PUBLISHED carries the shared user-facing PUBLISH_UNCONFIRMED message", async () => {
      const { store } = makeStore(stateWith(1));
      stubGraph({ status: () => status("PUBLISHED") });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    });

    it("a Meta throttle (code 80002) is RATE_LIMITED, the state is kept untouched, and nothing is published", async () => {
      const { store, mocks, savedData } = makeStore(stateWith(2));
      const graph = stubGraph({ status: () => graphError(80002) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error).toMatchObject({ code: "RATE_LIMITED", platform: "instagram" });
      // Kept as it was: the throttled query told us nothing, so it is not counted.
      expect(savedData()).toEqual(stateWith(2));
      expect(mocks.save).not.toHaveBeenCalled();
      expect(mocks.clear).not.toHaveBeenCalled();
      expect(graph.publish).not.toHaveBeenCalled();
      expect(graph.container).not.toHaveBeenCalled();
    });

    it("an HTTP 429 on the status query is RATE_LIMITED too", async () => {
      const { store } = makeStore(stateWith(0));
      stubGraph({ status: () => new Response("{}", { status: 429 }) });

      expect((await failure(instagramClient.publishVideo(ctx(store))))?.code).toBe("RATE_LIMITED");
    });

    it("a rejected token (OAuthException 190) flags the connection and throws INSTAGRAM_RECONNECT_REQUIRED", async () => {
      const { store } = makeStore(stateWith(1));
      stubGraph({ status: () => new Response(AUTH_ERROR_BODY, { status: 400 }) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
      expect(updateMock).toHaveBeenCalledTimes(1);
      expect((updateMock.mock.calls[0][0] as { where: { id: string } }).where).toEqual({ id: "conn-ig" });
    });

    it("a 401 whose stored tokens changed meanwhile is CONNECTION_TOKEN_CHANGED and flags nothing", async () => {
      findUniqueMock.mockResolvedValue(ROTATED_TOKENS);
      const { store } = makeStore(stateWith(1));
      stubGraph({ status: () => new Response("{}", { status: 401 }) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe("CONNECTION_TOKEN_CHANGED");
      expect(updateMock).not.toHaveBeenCalled();
    });

    it.each([
      ["a 500", () => new Response("{}", { status: 500 })],
      ["a 400 that is not a throttle or a dead token", () => graphError(100)],
      ["a 200 whose body is not JSON", () => new Response("<html>hi</html>", { status: 200 })],
      ["a 200 without a status_code", () => new Response("{}", { status: 200 })],
      ["a status_code we do not know", () => status("SOMETHING_NEW")],
      ["a connection error", () => Promise.reject(new TypeError("fetch failed"))],
      [
        "a request timeout",
        () => Promise.reject(Object.assign(new Error("Request timed out"), { code: "FETCH_TIMEOUT" })),
      ],
    ] as const)("%s counts as a check and the poll continues", async (_name, answer) => {
      const { store, savedData } = makeStore(stateWith(1));
      const graph = stubGraph({ status: answer });

      const result = await instagramClient.publishVideo(ctx(store));

      expect(result).toEqual(continuation);
      expect(savedData()).toMatchObject({ checks: 2 });
      expect(graph.publish).not.toHaveBeenCalled();
    });

    it("an unanswered 5th check ends with INSTAGRAM_VIDEO_TIMEOUT, not an endless poll", async () => {
      const { store } = makeStore(stateWith(INSTAGRAM_STATUS_MAX_CHECKS - 1));
      stubGraph({ status: () => Promise.reject(new TypeError("fetch failed")) });

      expect((await failure(instagramClient.publishVideo(ctx(store))))?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
    });

    it("refuses to start the check once the step budget is spent (retry-safe, no request)", async () => {
      const { store } = makeStore(stateWith(1));
      const graph = stubGraph({});

      const error = await failure(
        instagramClient.publishVideo(ctx(store, { deadline: NOW + MIN_REQUEST_WINDOW_MS - 1 })),
      );

      expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
      expect(graph.status).not.toHaveBeenCalled();
      expect(graph.publish).not.toHaveBeenCalled();
    });
  });

  // A container is discarded by Meta 24 h after it was created (EXPIRED, "not published
  // within 24 hours"), and a deferral can last that long. A saved container older than
  // INSTAGRAM_CONTAINER_MAX_AGE_MS is never checked: it is cleared and replaced.
  describe("a saved container that is too old", () => {
    const secondContainer = () => new Response(JSON.stringify({ id: "container-2" }), { status: 200 });

    it("23 h and 1 ms old: cleared and replaced by a new container, with no status check on the old one", async () => {
      const { store, mocks, savedData } = makeStore(stateWith(1, INSTAGRAM_CONTAINER_MAX_AGE_MS + 1));
      const graph = stubGraph({ container: secondContainer });

      const result = await instagramClient.publishVideo(ctx(store));

      expect(mocks.clear).toHaveBeenCalledTimes(1);
      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(graph.status).not.toHaveBeenCalled();
      expect(graph.publish).not.toHaveBeenCalled();
      expect(result).toEqual(continuation);
      expect(savedData()).toEqual({
        containerId: "container-2",
        createdAt: new Date(NOW).toISOString(),
        checks: 0,
      });
    });

    it("22 h 59 min old: the saved container is still checked", async () => {
      const { store, mocks } = makeStore(stateWith(1, 23 * HOUR - 60_000));
      const graph = stubGraph({ status: () => status("FINISHED") });

      await expect(instagramClient.publishVideo(ctx(store))).resolves.toEqual({ externalPostId: "media-1" });

      expect(graph.container).not.toHaveBeenCalled();
      expect(graph.status).toHaveBeenCalledTimes(1);
      expect(mocks.clear).not.toHaveBeenCalled();
    });

    it("exactly 23 h old is not yet stale (older than, not at least)", async () => {
      const { store } = makeStore(stateWith(1, INSTAGRAM_CONTAINER_MAX_AGE_MS));
      const graph = stubGraph({ status: () => status("IN_PROGRESS") });

      await instagramClient.publishVideo(ctx(store));

      expect(graph.container).not.toHaveBeenCalled();
      expect(graph.status).toHaveBeenCalledTimes(1);
    });

    it("an old container on its last check is replaced rather than timed out", async () => {
      const { store } = makeStore(stateWith(INSTAGRAM_STATUS_MAX_CHECKS - 1, 24 * HOUR));
      const graph = stubGraph({ container: secondContainer });

      const result = await instagramClient.publishVideo(ctx(store));

      expect(result).toEqual(continuation);
      expect(graph.status).not.toHaveBeenCalled();
    });

    it.each([
      ["not a date", "not a date"],
      ["empty", ""],
      ["missing", undefined],
      ["a number", NOW - 60_000],
      ["null", null],
    ])("a createdAt that is %s counts as stale: a new container is created", async (_name, createdAt) => {
      const { store, savedData } = makeStore({ containerId: "container-1", checks: 1, createdAt });
      const graph = stubGraph({ container: secondContainer });

      const result = await instagramClient.publishVideo(ctx(store));

      expect(result).toEqual(continuation);
      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(graph.status).not.toHaveBeenCalled();
      expect(savedData()).toMatchObject({ containerId: "container-2", checks: 0 });
    });

    it("a createdAt in the future (clock skew) is not stale", async () => {
      const { store } = makeStore(stateWith(1, -5 * 60_000));
      const graph = stubGraph({ status: () => status("IN_PROGRESS") });

      await instagramClient.publishVideo(ctx(store));

      expect(graph.container).not.toHaveBeenCalled();
      expect(graph.status).toHaveBeenCalledTimes(1);
    });

    it("a clear that fails does not fail the step: the new container's state replaces the old one", async () => {
      const { store, mocks, savedData } = makeStore(stateWith(1, 24 * HOUR));
      mocks.clear.mockRejectedValueOnce(new Error("database blip"));
      stubGraph({ container: secondContainer });

      const result = await instagramClient.publishVideo(ctx(store));

      expect(result).toEqual(continuation);
      expect(savedData()).toMatchObject({ containerId: "container-2", checks: 0 });
    });

    it("a status-check throttle whose wait runs past 23 h ends in a new container at the deferred attempt", async () => {
      const { store, savedData } = makeStore(stateWith(2));
      const graph = stubGraph({
        status: () => graphError(80002),
        container: secondContainer,
      });

      const error = await failure(instagramClient.publishVideo(ctx(store)));
      expect(error?.code).toBe("RATE_LIMITED");
      expect(savedData()).toEqual(stateWith(2));

      // The deferred attempt runs more than 23 h later.
      vi.setSystemTime(NOW + 23 * HOUR + 60_000);
      const next = await instagramClient.publishVideo(ctx(store));

      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(graph.status).toHaveBeenCalledTimes(1);
      expect(next.continuation).toBeDefined();
      expect(savedData()).toMatchObject({ containerId: "container-2", checks: 0 });
    });
  });

  describe("the commit call (media_publish after FINISHED) keeps its rules", () => {
    it("a 5xx is PUBLISH_UNCONFIRMED and is not retried", async () => {
      const { store } = makeStore(stateWith(1));
      const graph = stubGraph({ publish: () => new Response("{}", { status: 500 }) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
      expect(graph.publish).toHaveBeenCalledTimes(1);
    });

    it("a 2xx without a post id is PUBLISH_UNCONFIRMED", async () => {
      const { store } = makeStore(stateWith(1));
      stubGraph({ publish: () => new Response("{}", { status: 200 }) });

      expect((await failure(instagramClient.publishVideo(ctx(store))))?.code).toBe("PUBLISH_UNCONFIRMED");
    });

    const dailyCap = () =>
      new Response(
        JSON.stringify({ error: { message: "m", type: "OAuthException", code: 9, error_subcode: 2207042 } }),
        { status: 400 },
      );

    // The 100-posts-a-day cap defers the result by 24 h. The refusal is definitive (nothing
    // was posted) and the container would be older than Meta's 24 h by the deferred attempt,
    // so the saved state is cleared and that attempt creates a new container.
    it("the 100-posts-a-day cap is a RATE_LIMITED daily_limit deferral and the saved container is cleared", async () => {
      const { store, mocks, saved } = makeStore(stateWith(1));
      stubGraph({ publish: dailyCap });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error).toMatchObject({ code: "RATE_LIMITED", kind: "daily_limit" });
      expect(mocks.clear).toHaveBeenCalledTimes(1);
      expect(saved()).toBeNull();
    });

    it("a daily-cap refusal is still RATE_LIMITED when clearing the state fails", async () => {
      const { store, mocks } = makeStore(stateWith(1));
      mocks.clear.mockRejectedValueOnce(new Error("database blip"));
      stubGraph({ publish: dailyCap });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error).toMatchObject({ code: "RATE_LIMITED", kind: "daily_limit" });
    });

    it("an ordinary media_publish throttle keeps the saved container for the later attempt", async () => {
      const { store, mocks, savedData } = makeStore(stateWith(1));
      stubGraph({ publish: () => graphError(80002) });

      const error = await failure(instagramClient.publishVideo(ctx(store)));

      expect(error).toMatchObject({ code: "RATE_LIMITED", kind: "rate_limited" });
      expect(mocks.clear).not.toHaveBeenCalled();
      expect(savedData()).toEqual(stateWith(1));
    });

    it("after the daily cap, the deferred attempt creates a NEW container and publishes it", async () => {
      const { store, savedData } = makeStore(stateWith(1));
      let published = 0;
      const graph = stubGraph({
        container: () => new Response(JSON.stringify({ id: "container-2" }), { status: 200 }),
        publish: () => (++published === 1 ? dailyCap() : publishOk()),
      });

      // The step that saw FINISHED and hit the cap.
      expect(await failure(instagramClient.publishVideo(ctx(store)))).toMatchObject({
        code: "RATE_LIMITED",
        kind: "daily_limit",
      });
      // 24 h later: the old container is gone from the state, so a new one is made.
      vi.setSystemTime(NOW + 24 * HOUR);
      const created = await instagramClient.publishVideo(ctx(store));
      expect(created.continuation).toEqual({ resumeAt: NOW + 24 * HOUR + 60_000 });
      expect(savedData()).toMatchObject({ containerId: "container-2", checks: 0 });
      // One minute later it is FINISHED and published.
      vi.setSystemTime(NOW + 24 * HOUR + 60_000);
      const done = await instagramClient.publishVideo(ctx(store));

      expect(done).toEqual({ externalPostId: "media-1" });
      expect(graph.container).toHaveBeenCalledTimes(1);
      // One check on the old container (FINISHED, then refused), one on the new one.
      expect(graph.status).toHaveBeenCalledTimes(2);
      expect(graph.publish).toHaveBeenCalledTimes(2);
      const urls = vi.mocked(globalThis.fetch).mock.calls.map((c) => String(c[0]));
      expect(urls.filter((u) => u.includes("/container-2?"))).toHaveLength(1);
      const lastPublish = urls.filter((u) => u.includes("/media_publish")).at(-1)!;
      expect(new URL(lastPublish).searchParams.get("creation_id")).toBe("container-2");
    });

    it("a rejected token flags the connection", async () => {
      const { store } = makeStore(stateWith(1));
      stubGraph({ publish: () => new Response(AUTH_ERROR_BODY, { status: 400 }) });

      expect((await failure(instagramClient.publishVideo(ctx(store))))?.code).toBe("INSTAGRAM_RECONNECT_REQUIRED");
      expect(updateMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("walking a whole run, one publishVideo call per step", () => {
    it("create, IN_PROGRESS, IN_PROGRESS, FINISHED: one container, one media_publish, success", async () => {
      const { store } = makeStore();
      const answers = ["IN_PROGRESS", "IN_PROGRESS", "FINISHED"];
      const graph = stubGraph({ status: () => status(answers.shift()!) });

      const outcomes = [];
      for (let step = 0; step < 4; step++) outcomes.push(await instagramClient.publishVideo(ctx(store)));

      expect(outcomes).toEqual([continuation, continuation, continuation, { externalPostId: "media-1" }]);
      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(graph.status).toHaveBeenCalledTimes(3);
      expect(graph.publish).toHaveBeenCalledTimes(1);
    });

    it("a container stuck IN_PROGRESS is given exactly five checks, then INSTAGRAM_VIDEO_TIMEOUT", async () => {
      const { store } = makeStore();
      const graph = stubGraph({ status: () => status("IN_PROGRESS") });

      const outcomes: unknown[] = [];
      for (let step = 0; step < 1 + INSTAGRAM_STATUS_MAX_CHECKS - 1; step++) {
        outcomes.push(await instagramClient.publishVideo(ctx(store)));
      }
      const last = await failure(instagramClient.publishVideo(ctx(store)));

      // The creating step plus four checks continue; the fifth check gives up.
      expect(outcomes).toHaveLength(INSTAGRAM_STATUS_MAX_CHECKS);
      expect(outcomes.every((o) => JSON.stringify(o) === JSON.stringify(continuation))).toBe(true);
      expect(last?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(graph.status).toHaveBeenCalledTimes(INSTAGRAM_STATUS_MAX_CHECKS);
      expect(graph.publish).not.toHaveBeenCalled();
    });

    it("a re-run of the creating step (its output was lost) finds the state and never makes a second container", async () => {
      const { store } = makeStore();
      const graph = stubGraph({ status: () => status("IN_PROGRESS") });

      await instagramClient.publishVideo(ctx(store)); // creates the container, saves checks 0
      await instagramClient.publishVideo(ctx(store)); // the same step again

      expect(graph.container).toHaveBeenCalledTimes(1);
    });
  });

  describe("without a store, or for an image: today's in-step behavior", () => {
    it("a video with no store still polls inside the step (the legacy path) and publishes", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const graph = stubGraph({ status: () => status("FINISHED") });

      const promise = instagramClient.publishVideo(ctx(undefined));
      await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS);

      await expect(promise).resolves.toEqual({ externalPostId: "media-1" });
      expect(graph.container).toHaveBeenCalledTimes(1);
      expect(graph.publish).toHaveBeenCalledTimes(1);
    });

    it("an image checks its container in the step and publishes; it never reads or writes the state", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { store, mocks } = makeStore();
      const graph = stubGraph({ status: () => status("FINISHED") });

      const promise = instagramClient.publishVideo(ctx(store, { mimeType: "image/jpeg" }));

      await expect(promise).resolves.toEqual({ externalPostId: "media-1" });
      // G1 (R2 L2): one check, made at once (it used to wait 3 s and not check).
      expect(graph.status).toHaveBeenCalledTimes(1);
      expect(graph.publish).toHaveBeenCalledTimes(1);
      expect(mocks.load).not.toHaveBeenCalled();
      expect(mocks.save).not.toHaveBeenCalled();
    });
  });
});

describe("instagramClient.publishVideo — step deadline", () => {
  type CodedError = Error & { code?: string };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e as CodedError,
    );

  function ctx(mimeType: string, deadline?: number) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems() { return [this.mediaItem]; },
      mediaItem: {
        mimeType,
        storageLocation: "https://blob.example.com/m",
        metadata: null,
      } as unknown as MediaItem,
      caption: "hello",
      deadline,
    };
  }

  const containerOk = () => new Response(JSON.stringify({ id: "container-1" }), { status: 200 });
  const inProgress = () => new Response(JSON.stringify({ status_code: "IN_PROGRESS" }), { status: 200 });
  const finished = () => new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 });
  const publishOk = () => new Response(JSON.stringify({ id: "media-1" }), { status: 200 });

  /** Resolve after `ms` of (fake) time, or reject if the request is aborted first. */
  const slow = (ms: number, make: () => Response) => (init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(make()), ms);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  /** Never answers: settles only when the request is aborted. */
  const hang = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });

  type Route = (init?: RequestInit) => Promise<Response>;
  function stubRoutes(routes: { container?: Route; status?: Route; publish?: Route }) {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      if (url.includes("/media_publish")) return (routes.publish ?? (async () => publishOk()))(init);
      if (url.includes("/ig-account-1/media")) return (routes.container ?? (async () => containerOk()))(init);
      if (url.includes("fields=status_code")) return (routes.status ?? (async () => finished()))(init);
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const callsTo = (fetchMock: ReturnType<typeof stubRoutes>, fragment: string) =>
    fetchMock.mock.calls.filter((c) => String(c[0]).includes(fragment));

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["reel", "video/mp4"],
    ["image", "image/jpeg"],
  ])("refuses to start a %s publish once the step budget is spent (no request at all)", async (_label, mimeType) => {
    const fetchMock = stubRoutes({});

    const error = await failure(
      instagramClient.publishVideo(ctx(mimeType, Date.now() + MIN_REQUEST_WINDOW_MS - 1)),
    );

    expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("clamps the container call, the photo's status check and media_publish to the time left", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const fetchMock = stubRoutes({});
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const promise = instagramClient.publishVideo(ctx("image/jpeg", start + 40_000));

    await expect(promise).resolves.toEqual({ externalPostId: "media-1" });
    // container, the status check (G1, R2 L2), media_publish, then the
    // best-effort permalink lookup (2026-11-08; unanswered here, so no link)
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[1][0])).toContain("fields=status_code");
    expect(String(fetchMock.mock.calls[3][0])).toContain("fields=permalink");
    // container timeout (30 s default), the check clamped to the time before
    // the publish reserve (40 s - 20 s), the media_publish timeout, then the
    // permalink lookup's own 5 s cap
    expect(setTimeoutSpy.mock.calls.map((c) => c[1])).toEqual([30_000, 20_000, 30_000, 5_000]);
  });

  it("a photo with no room left for its check before the publish reserve publishes nothing (retry-safe)", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const fetchMock = stubRoutes({});

    const error = await failure(
      instagramClient.publishVideo(ctx("image/jpeg", start + INSTAGRAM_PUBLISH_RESERVE_MS + MIN_REQUEST_WINDOW_MS - 1)),
    );

    expect(error?.code).toBe("INSTAGRAM_PHOTO_TIMEOUT");
    expect(callsTo(fetchMock, "fields=status_code")).toHaveLength(0);
    expect(callsTo(fetchMock, "/media_publish")).toHaveLength(0);
  });

  it("worst case: slow status checks on a container that never finishes end with INSTAGRAM_VIDEO_TIMEOUT before the publish reserve", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const deadline = start + PUBLISH_STEP_BUDGET_MS;
    const fetchMock = stubRoutes({ status: slow(20_000, inProgress) });

    let settledAt = 0;
    const promise = failure(instagramClient.publishVideo(ctx("video/mp4", deadline))).then((e) => {
      settledAt = Date.now();
      return e;
    });
    await vi.advanceTimersByTimeAsync(400_000);
    const error = await promise;

    // Unbounded this is 30 x (5 s + 20 s) = 750 s of polling.
    expect(error?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
    expect(deadline - settledAt).toBeGreaterThanOrEqual(INSTAGRAM_PUBLISH_RESERVE_MS);
    expect(callsTo(fetchMock, "/media_publish")).toHaveLength(0);
  });

  it("worst case: a container that finishes late and a hung media_publish still settle by the step deadline", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const deadline = start + PUBLISH_STEP_BUDGET_MS;
    let checks = 0;
    const fetchMock = stubRoutes({
      // 8 checks of 5 s + 20 s: FINISHED arrives at 200 s, 25 s before the deadline.
      status: (init) => slow(20_000, ++checks < 8 ? inProgress : finished)(init),
      publish: hang,
    });

    let settledAt = 0;
    const promise = failure(instagramClient.publishVideo(ctx("video/mp4", deadline))).then((e) => {
      settledAt = Date.now();
      return e;
    });
    await vi.advanceTimersByTimeAsync(400_000);
    const error = await promise;

    // media_publish got the 25 s left (not its 30 s default) and was cut off at the deadline.
    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(callsTo(fetchMock, "/media_publish")).toHaveLength(1);
    expect(settledAt).toBeLessThanOrEqual(deadline);
    expect(settledAt - start).toBeLessThan(240_000);
  });
});

// 07b: a post with several photos is one Instagram carousel
// (https://developers.facebook.com/docs/instagram-platform/content-publishing, "Carousel posts"):
// one container per photo with is_carousel_item=true, then a CAROUSEL container naming the
// children in order with the caption, then media_publish on it. The parent container waits
// across steps with the same saved state a REELS video uses.
describe("instagramClient.publishVideo — several photos (carousel)", () => {
  type CodedError = Error & { code?: string };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e as CodedError,
    );

  const NOW = Date.parse("2026-11-10T10:00:00Z");
  const KIND = "instagram_container";
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const savedAt = (ageMs: number, containerId = "carousel-1", checks = 0) => ({
    containerId,
    createdAt: new Date(NOW - ageMs).toISOString(),
    checks,
  });

  function makeStore(initial?: unknown) {
    const kept = new Map<string, UploadSnapshot<unknown, unknown>>();
    if (initial !== undefined) kept.set(KIND, { data: initial });
    const store = {
      load: vi.fn(async (kind: string) => kept.get(kind) ?? null),
      save: vi.fn(async (kind: string, snapshot: UploadSnapshot<unknown, unknown>) => {
        kept.set(kind, snapshot);
      }),
      clear: vi.fn(async () => {
        kept.clear();
      }),
    };
    return {
      store: store as unknown as UploadStateStore,
      mocks: store,
      savedData: () => kept.get(KIND)?.data ?? null,
    };
  }

  const photoUrl = (i: number) => `https://blob.example.com/p${i}`;
  /** R88-P item 3: the read of each stored photo's head for its shape, before the first container, as shortName names it. */
  const photoReads = (count: number) => Array.from({ length: count }, (_, i) => `p${i}?`);

  /** A post of `count` photos; the list carries file fields only, as the publish function builds it. */
  function ctx(
    count: number,
    extra: { store?: UploadStateStore; deadline?: number; mimeTypes?: string[]; caption?: string } = {},
  ) {
    const mediaItems = Array.from({ length: count }, (_, i) => ({
      mimeType: extra.mimeTypes?.[i] ?? (i % 2 ? "image/png" : "image/jpeg"),
      storageLocation: photoUrl(i),
      metadata: null,
      baseCaption: "",
      perPlatformOverrides: null,
    })) as unknown as MediaItem[];
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      mediaItem: { ...mediaItems[0], baseCaption: "base text" } as unknown as MediaItem,
      mediaItems,
      caption: extra.caption ?? "hello carousel",
      deadline: extra.deadline,
      uploadState: extra.store,
    };
  }

  type Route = (url: URL) => Response | Promise<Response>;
  /**
   * Graph stub. Children answer child-1, child-2, ... in creation order; the parent
   * answers carousel-1. Every request is kept, in order, for the exact-sequence checks.
   */
  function stubGraph(routes: { child?: Route; parent?: Route; status?: Route; publish?: Route } = {}) {
    let children = 0;
    const requests: URL[] = [];
    const fetchMock = vi.fn((input: string | URL) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname.endsWith("/media_publish")) {
        return Promise.resolve((routes.publish ?? (() => json({ id: "media-9" })))(url));
      }
      if (url.pathname.endsWith("/ig-account-1/media")) {
        if (url.searchParams.get("is_carousel_item") === "true") {
          children += 1;
          const n = children;
          return Promise.resolve((routes.child ?? (() => json({ id: `child-${n}` })))(url));
        }
        return Promise.resolve((routes.parent ?? (() => json({ id: "carousel-1" })))(url));
      }
      if (url.searchParams.get("fields") === "status_code") {
        return Promise.resolve((routes.status ?? (() => json({ status_code: "FINISHED" })))(url));
      }
      if (url.searchParams.get("fields") === "permalink") {
        return Promise.resolve(json({ permalink: "https://www.instagram.com/p/abc/" }));
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const isChild = (u: URL) => u.searchParams.get("is_carousel_item") === "true";
    const isParent = (u: URL) => u.pathname.endsWith("/ig-account-1/media") && !isChild(u);
    return {
      fetchMock,
      requests,
      childRequests: () => requests.filter(isChild),
      parentRequests: () => requests.filter(isParent),
      statusRequests: () => requests.filter((u) => u.searchParams.get("fields") === "status_code"),
      publishRequests: () => requests.filter((u) => u.pathname.endsWith("/media_publish")),
    };
  }

  /** The photo a child container hands Instagram: the app's signed, fitted copy of the stored photo. */
  function expectFittedPhoto(child: URL, i: number) {
    const imageUrl = new URL(String(child.searchParams.get("image_url")));
    expect(`${imageUrl.origin}${imageUrl.pathname}`).toBe("https://vibesocials.wtf/api/instagram-photo");
    expect(imageUrl.searchParams.get("src")).toBe(photoUrl(i));
    expect(
      verifyInstagramPhotoRequest(
        imageUrl.searchParams.get("src"),
        imageUrl.searchParams.get("exp"),
        imageUrl.searchParams.get("sig"),
      ),
    ).toBe(true);
  }

  /** The exact fields of each child container, in order. */
  function expectChildren(childRequests: URL[], count: number) {
    expect(childRequests).toHaveLength(count);
    childRequests.forEach((child, i) => {
      expect(child.pathname.endsWith("/ig-account-1/media")).toBe(true);
      expect([...child.searchParams.keys()].sort()).toEqual(["access_token", "image_url", "is_carousel_item"]);
      expect(child.searchParams.get("is_carousel_item")).toBe("true");
      expect(child.searchParams.get("access_token")).toBe("page-access-token");
      expectFittedPhoto(child, i);
    });
  }

  function expectParent(parent: URL, count: number, caption = "hello carousel") {
    expect([...parent.searchParams.keys()].sort()).toEqual(["access_token", "caption", "children", "media_type"]);
    expect(parent.searchParams.get("media_type")).toBe("CAROUSEL");
    expect(parent.searchParams.get("children")).toBe(
      Array.from({ length: count }, (_, i) => `child-${i + 1}`).join(","),
    );
    expect(parent.searchParams.get("caption")).toBe(caption);
    expect(parent.searchParams.get("access_token")).toBe("page-access-token");
  }

  const continuation = { continuation: { resumeAt: NOW + 60_000 } };
  const published = { externalPostId: "media-9", externalPostUrl: "https://www.instagram.com/p/abc/" };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.stubEnv("NEXTAUTH_URL", "https://vibesocials.wtf");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** A request's last path segment and its `fields`, e.g. "carousel-1?status_code". */
  const shortName = (u: URL) => {
    if (u.searchParams.get("is_carousel_item") === "true") return "child";
    if (u.pathname.endsWith("/ig-account-1/media")) return "parent";
    return `${u.pathname.split("/").pop()}?${u.searchParams.get("fields") ?? ""}`;
  };

  /** Exactly one media_publish, with exactly these fields. */
  function expectOnePublish(publishRequests: URL[]) {
    expect(publishRequests).toHaveLength(1);
    const publish = publishRequests[0];
    expect(publish.pathname.endsWith("/ig-account-1/media_publish")).toBe(true);
    expect([...publish.searchParams.keys()].sort()).toEqual(["access_token", "creation_id"]);
    expect(publish.searchParams.get("creation_id")).toBe("carousel-1");
    expect(publish.searchParams.get("access_token")).toBe("page-access-token");
  }

  // R61 platform-clients-2 L1: a carousel's caption is cut before it is fitted too.
  it("a carousel: mentions past the 2,200 cut are not named as sent", async () => {
    const { store } = makeStore();
    const graph = stubGraph();
    const first20 = Array.from({ length: 20 }, (_, i) => `@u${i + 1}`).join(" ");
    const caption = `${first20} ${"a".repeat(2300)} @surfer21 @surfer22`;

    const result = await instagramClient.publishVideo(ctx(2, { store, caption }));

    expect(graph.parentRequests()[0].searchParams.get("caption")).not.toContain("surfer");
    expect(result.note ?? "").not.toMatch(/surfer|plain text/);
  });

  it.each([2, 10])(
    "%i photos ready at once: children in order, one CAROUSEL container, one status check and one media_publish, all in the first step",
    async (count) => {
      const { store, savedData } = makeStore();
      const graph = stubGraph();

      const result = await instagramClient.publishVideo(ctx(count, { store }));

      expect(result).toEqual(published);
      expect(graph.requests.map(shortName)).toEqual([
        // R88-P item 3: before the first container, the head of each photo is
        // read for its shape (the crop note); this stub answers none, so no note.
        ...photoReads(count),
        ...Array<string>(count).fill("child"),
        "parent",
        "carousel-1?status_code",
        "media_publish?",
        "media-9?permalink",
      ]);
      expectChildren(graph.childRequests(), count);
      expectParent(graph.parentRequests()[0], count);
      expectOnePublish(graph.publishRequests());
      expect(JSON.stringify(savedData())).not.toContain("page-access-token");
    },
  );

  it.each([2, 10])(
    "%i photos not ready at once: the first step waits; the next one checks, then makes one media_publish with the post id and link",
    async (count) => {
      const { store, savedData } = makeStore();
      const answers = ["IN_PROGRESS", "FINISHED"];
      const graph = stubGraph({ status: () => json({ status_code: answers.shift() }) });

      const first = await instagramClient.publishVideo(ctx(count, { store }));

      expect(first).toEqual(continuation);
      expect(graph.requests.map(shortName)).toEqual([
        ...photoReads(count),
        ...Array<string>(count).fill("child"),
        "parent",
        "carousel-1?status_code",
      ]);
      expect(savedData()).toEqual(savedAt(0, "carousel-1", 1));
      expect(JSON.stringify(savedData())).not.toContain("page-access-token");

      graph.requests.length = 0;
      const second = await instagramClient.publishVideo(ctx(count, { store }));

      expect(second).toEqual(published);
      // The saved carousel carries the crop answer: no photo is read again.
      expect(graph.requests.map(shortName)).toEqual(["carousel-1?status_code", "media_publish?", "media-9?permalink"]);
      expectOnePublish(graph.publishRequests());
    },
  );

  it("saves the carousel before its first status check, so a step that dies after it resumes the same carousel", async () => {
    const { store, savedData } = makeStore();
    let savedAtCheck: unknown = "not checked";
    const graph = stubGraph({
      status: () => {
        savedAtCheck = savedData();
        return json({ status_code: "FINISHED" });
      },
    });

    await instagramClient.publishVideo(ctx(2, { store }));

    expect(savedAtCheck).toEqual(savedAt(0));
    expectOnePublish(graph.publishRequests());
  });

  it("a step that runs again after the carousel was saved checks it and never creates a second one", async () => {
    // The first step's output was lost after the save (its check said IN_PROGRESS).
    const { store } = makeStore();
    const answers = ["IN_PROGRESS", "FINISHED"];
    const graph = stubGraph({ status: () => json({ status_code: answers.shift() }) });

    await instagramClient.publishVideo(ctx(3, { store }));
    const again = await instagramClient.publishVideo(ctx(3, { store }));

    expect(again).toEqual(published);
    expect(graph.childRequests()).toHaveLength(3);
    expect(graph.parentRequests()).toHaveLength(1);
    expectOnePublish(graph.publishRequests());
  });

  it("with too little of the step left for a check and the publish, saves the carousel and continues", async () => {
    const { store, savedData } = makeStore();
    // Enough for the three container calls (the clock does not move), not for the reserve.
    const graph = stubGraph();

    const result = await instagramClient.publishVideo(
      ctx(2, { store, deadline: NOW + INSTAGRAM_PUBLISH_RESERVE_MS + MIN_REQUEST_WINDOW_MS - 1 }),
    );

    expect(result).toEqual(continuation);
    expect(graph.statusRequests()).toHaveLength(0);
    expect(graph.publishRequests()).toHaveLength(0);
    expect(savedData()).toEqual(savedAt(0));
  });

  it("the daily cap on the carousel's publish clears it; the deferred attempt makes new photo containers and a new carousel", async () => {
    const { store, savedData } = makeStore();
    let publishes = 0;
    const graph = stubGraph({
      publish: () =>
        ++publishes === 1
          ? json({ error: { message: "m", type: "OAuthException", code: 9, error_subcode: 2207042 } }, 400)
          : json({ id: "media-9" }),
    });

    const error = await failure(instagramClient.publishVideo(ctx(2, { store })));

    expect(error?.code).toBe("RATE_LIMITED");
    expect((error as { kind?: string } | null)?.kind).toBe("daily_limit");
    expect(savedData()).toBeNull();

    graph.requests.length = 0;
    const deferred = await instagramClient.publishVideo(ctx(2, { store }));

    expect(deferred).toEqual(published);
    expect(graph.requests.map(shortName)).toEqual([
      ...photoReads(2),
      "child",
      "child",
      "parent",
      "carousel-1?status_code",
      "media_publish?",
      "media-9?permalink",
    ]);
    // Children numbered on from the first attempt: new containers, not the old ones.
    expect(graph.parentRequests()[0].searchParams.get("children")).toBe("child-3,child-4");
  });

  it("takes the text from ctx.caption (cut to Instagram's limit), never from the list entries", async () => {
    const graph = stubGraph();
    const long = "x".repeat(2_300);

    await instagramClient.publishVideo(ctx(2, { store: makeStore().store, caption: long }));

    expectParent(graph.parentRequests()[0], 2, computeInstagramCaption(long));
  });

  it("without a store, waits for the parent inside the step and publishes once", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const graph = stubGraph();

    const promise = instagramClient.publishVideo(ctx(3));
    await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS);

    await expect(promise).resolves.toEqual(published);
    expectChildren(graph.childRequests(), 3);
    expect(graph.parentRequests()).toHaveLength(1);
    expect(graph.statusRequests()[0].pathname.endsWith("/carousel-1")).toBe(true);
    expect(graph.publishRequests()).toHaveLength(1);
  });

  it("the second photo failing: one clear message, no parent, no publish, nothing saved", async () => {
    const { store, savedData } = makeStore();
    let n = 0;
    const graph = stubGraph({
      child: () =>
        ++n === 2 ? json({ error: { message: "m", type: "OAuthException", code: 100 } }, 400) : json({ id: `child-${n}` }),
    });

    const error = await failure(instagramClient.publishVideo(ctx(3, { store })));

    expect(error?.code).toBe("INSTAGRAM_CAROUSEL_ITEM_FAILED");
    expect(error?.message).toBe("Instagram did not accept photo 2 of 3, so nothing was posted. Please retry.");
    expect(graph.childRequests()).toHaveLength(2);
    expect(graph.parentRequests()).toHaveLength(0);
    expect(graph.publishRequests()).toHaveLength(0);
    expect(savedData()).toBeNull();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("a photo answered without a container id fails the same way", async () => {
    let n = 0;
    const graph = stubGraph({ child: () => (++n === 2 ? json({}) : json({ id: `child-${n}` })) });

    const error = await failure(instagramClient.publishVideo(ctx(2, { store: makeStore().store })));

    expect(error?.code).toBe("INSTAGRAM_CAROUSEL_ITEM_FAILED");
    expect(graph.parentRequests()).toHaveLength(0);
  });

  // R32 lead follow-up: nothing is live before media_publish, so a photo's
  // brief Meta error is retried in-step; the photo's sentence stays the same.
  it("a photo answered 500 once is retried in-step and the carousel goes out", async () => {
    vi.useFakeTimers();
    let n = 0;
    const graph = stubGraph({
      child: () => (++n === 2 ? json({ error: { message: "m" } }, 500) : json({ id: `child-${n}` })),
    });

    const promise = withTransientRetries(() => instagramClient.publishVideo(ctx(2, { store: makeStore().store })), {
      sleep: async () => {},
    });
    await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS);

    await expect(promise).resolves.toBeTruthy();
    expect(graph.childRequests()).toHaveLength(4);
    expect(graph.publishRequests()).toHaveLength(1);
  });

  it("a photo's failure carries the status as a property: the text is unchanged, a 400 is tried once", async () => {
    stubGraph({ child: () => json({}, 503) });
    const down = await failure(instagramClient.publishVideo(ctx(2, { store: makeStore().store })));
    expect(down).toMatchObject({ code: "INSTAGRAM_CAROUSEL_ITEM_FAILED", status: 503 });
    expect(down?.message).toBe("Instagram did not accept photo 1 of 2, so nothing was posted. Please retry.");

    const graph = stubGraph({ child: () => json({ error: { message: "m", type: "OAuthException", code: 100 } }, 400) });
    const refused = await failure(
      withTransientRetries(() => instagramClient.publishVideo(ctx(2, { store: makeStore().store })), {
        sleep: async () => {},
      }),
    );
    expect(refused).toMatchObject({ code: "INSTAGRAM_CAROUSEL_ITEM_FAILED", status: 400 });
    expect(refused?.message).toBe("Instagram did not accept photo 1 of 2, so nothing was posted. Please retry.");
    expect(publishErrorMessage("instagram", refused!)).toBe(
      "Instagram did not accept photo 1 of 2, so nothing was posted. Please retry.",
    );
    expect(graph.childRequests()).toHaveLength(1);
  });

  it("a throttled photo stays RATE_LIMITED, and a dead token stays the reconnect error", async () => {
    stubGraph({ child: () => json({ error: { message: "m", type: "OAuthException", code: 80002 } }, 400) });
    expect((await failure(instagramClient.publishVideo(ctx(2, { store: makeStore().store }))))?.code).toBe(
      "RATE_LIMITED",
    );

    stubGraph({ child: () => json({ error: { message: "m", type: "OAuthException", code: 190 } }, 400) });
    expect((await failure(instagramClient.publishVideo(ctx(2, { store: makeStore().store }))))?.code).toBe(
      "INSTAGRAM_RECONNECT_REQUIRED",
    );
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("a failed CAROUSEL container: INSTAGRAM_CONTAINER_FAILED, nothing saved, no publish", async () => {
    const { store, savedData } = makeStore();
    const graph = stubGraph({ parent: () => json({}, 400) });

    const error = await failure(instagramClient.publishVideo(ctx(2, { store })));

    expect(error?.code).toBe("INSTAGRAM_CONTAINER_FAILED");
    expect(savedData()).toBeNull();
    expect(graph.publishRequests()).toHaveLength(0);
  });

  it("media_publish answering 500 is PUBLISH_UNCONFIRMED and is not sent again by the in-step retry", async () => {
    const { store } = makeStore(savedAt(60_000));
    const graph = stubGraph({ publish: () => json({}, 500) });

    const error = await failure(
      withTransientRetries(() => instagramClient.publishVideo(ctx(2, { store })), { sleep: async () => {} }),
    );

    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    expect(graph.publishRequests()).toHaveLength(1);
    expect(graph.childRequests()).toHaveLength(0);
  });

  it.each([["video/mp4"], ["image/gif"]])("a %s among several photos: refused before any request", async (bad) => {
    const graph = stubGraph();
    const { store, mocks } = makeStore();

    const error = await failure(
      instagramClient.publishVideo(ctx(3, { store, mimeTypes: ["image/jpeg", bad, "image/png"] })),
    );

    expect(error?.code).toBe("INSTAGRAM_CAROUSEL_UNSUPPORTED_MEDIA");
    expect(error?.message).toBe(
      "Instagram can only post several JPG, PNG or WebP photos together. Remove file 2 and try again.",
    );
    expect(graph.fetchMock).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("accepts WebP photos (Instagram is handed the app's JPEG copy)", async () => {
    const graph = stubGraph();

    const result = await instagramClient.publishVideo(
      ctx(2, { store: makeStore().store, mimeTypes: ["image/webp", "image/webp"] }),
    );

    expect(result).toEqual(published);
    expectChildren(graph.childRequests(), 2);
  });

  it("a parent not ready before the step ends continues in the next step and publishes once", async () => {
    const { store } = makeStore();
    // The first answer is the creating step's own check.
    const answers = ["IN_PROGRESS", "IN_PROGRESS", "IN_PROGRESS", "FINISHED"];
    const graph = stubGraph({ status: () => json({ status_code: answers.shift() }) });

    const outcomes = [];
    for (let step = 0; step < 4; step++) outcomes.push(await instagramClient.publishVideo(ctx(4, { store })));

    expect(outcomes).toEqual([continuation, continuation, continuation, published]);
    expect(graph.childRequests()).toHaveLength(4);
    expect(graph.parentRequests()).toHaveLength(1);
    expect(graph.statusRequests()).toHaveLength(4);
    expectOnePublish(graph.publishRequests());
  });

  it("a re-run of the creating step (its output was lost) checks the saved carousel instead of making a second", async () => {
    const { store } = makeStore();
    const graph = stubGraph({ status: () => json({ status_code: "IN_PROGRESS" }) });

    await instagramClient.publishVideo(ctx(2, { store }));
    await instagramClient.publishVideo(ctx(2, { store }));

    expect(graph.childRequests()).toHaveLength(2);
    expect(graph.parentRequests()).toHaveLength(1);
  });

  it("a carousel stuck IN_PROGRESS gets five checks, then fails with a photo message and no publish", async () => {
    const { store } = makeStore();
    const graph = stubGraph({ status: () => json({ status_code: "IN_PROGRESS" }) });

    // The creating step makes the first check, so four steps continue and the fifth check gives up.
    for (let step = 0; step < INSTAGRAM_STATUS_MAX_CHECKS - 1; step++) {
      expect(await instagramClient.publishVideo(ctx(2, { store }))).toEqual(continuation);
    }
    const error = await failure(instagramClient.publishVideo(ctx(2, { store })));

    expect(error?.code).toBe("INSTAGRAM_CAROUSEL_TIMEOUT");
    expect(error?.message).toBe("Instagram took too long to process the photos, so nothing was posted. Please retry.");
    expect(graph.statusRequests()).toHaveLength(INSTAGRAM_STATUS_MAX_CHECKS);
    expect(graph.publishRequests()).toHaveLength(0);
  });

  it("a carousel Instagram reports as ERROR fails with a photo message and no publish", async () => {
    const { store } = makeStore(savedAt(60_000));
    const graph = stubGraph({ status: () => json({ status_code: "ERROR" }) });

    const error = await failure(instagramClient.publishVideo(ctx(2, { store })));

    expect(error?.code).toBe("INSTAGRAM_CAROUSEL_PROCESSING_ERROR");
    expect(error?.message).toBe(
      "Instagram could not process the photos, so nothing was posted. Try again; if it fails again, use other photos.",
    );
    expect(graph.publishRequests()).toHaveLength(0);
  });

  it("a carousel Instagram reports as EXPIRED keeps the code with a photo message, and no publish", async () => {
    const { store } = makeStore(savedAt(60_000));
    const graph = stubGraph({ status: () => json({ status_code: "EXPIRED" }) });

    const error = await failure(instagramClient.publishVideo(ctx(2, { store })));

    expect(error?.code).toBe("INSTAGRAM_CONTAINER_EXPIRED");
    expect(error?.message).toBe("Instagram discarded the photos before they were posted. Please retry.");
    expect(graph.publishRequests()).toHaveLength(0);
  });

  it("a saved carousel already PUBLISHED is PUBLISH_UNCONFIRMED and is never sent to media_publish", async () => {
    const { store } = makeStore(savedAt(60_000));
    const graph = stubGraph({ status: () => json({ status_code: "PUBLISHED" }) });

    const error = await failure(instagramClient.publishVideo(ctx(2, { store })));

    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    expect(graph.publishRequests()).toHaveLength(0);
    expect(graph.childRequests()).toHaveLength(0);
  });

  it("a saved carousel older than 23 h is replaced by a new one, not checked", async () => {
    const { store, savedData } = makeStore(savedAt(INSTAGRAM_CONTAINER_MAX_AGE_MS + 1, "old-carousel", 1));
    const graph = stubGraph({ status: () => json({ status_code: "IN_PROGRESS" }) });

    expect(await instagramClient.publishVideo(ctx(2, { store }))).toEqual(continuation);
    // Only the new carousel is checked.
    expect(graph.statusRequests().map((u) => u.pathname.split("/").pop())).toEqual(["carousel-1"]);
    expect(graph.childRequests()).toHaveLength(2);
    expect(savedData()).toEqual(savedAt(0, "carousel-1", 1));
  });

  it("a spent step budget before the first photo is retry-safe: PUBLISH_TIME_BUDGET_EXCEEDED, no request", async () => {
    const graph = stubGraph();

    const error = await failure(
      instagramClient.publishVideo(ctx(2, { store: makeStore().store, deadline: NOW + MIN_REQUEST_WINDOW_MS - 1 })),
    );

    expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
    expect(graph.fetchMock).not.toHaveBeenCalled();
  });
});

// 2026-11-10: a Story is the single-file path with a STORIES container: no
// caption, the uncropped photo copy, then the same status check, media_publish
// and permalink lookup as a feed post, with the same saved container state.
describe("instagramClient.publishVideo — Story", () => {
  const NOW = Date.parse("2026-11-02T10:00:00Z");
  const STORY = { placement: "story" } as const;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NEXTAUTH_URL", "https://vibesocials.wtf");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function makeStore() {
    const kept = new Map<string, UploadSnapshot<unknown, unknown>>();
    const store = {
      load: vi.fn(async (kind: string) => kept.get(kind) ?? null),
      save: vi.fn(async (kind: string, snapshot: UploadSnapshot<unknown, unknown>) => {
        kept.set(kind, snapshot);
      }),
      clear: vi.fn(async () => {
        kept.clear();
      }),
    };
    return { store: store as unknown as UploadStateStore, mocks: store };
  }

  function ctx(
    mimeType: string,
    extra: { instagramMetadata?: { placement: "feed" | "story" }; uploadState?: UploadStateStore } = {},
  ) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems(): MediaItem[] { return [this.mediaItem]; },
      mediaItem: {
        mimeType,
        storageLocation: "https://blob.example.com/m",
        metadata: null,
      } as unknown as MediaItem,
      caption: "Two spots left today",
      ...extra,
    };
  }

  /** The params of the container request; the container fails, so the publish stops there. */
  async function containerParamsFor(c: ReturnType<typeof ctx>): Promise<Record<string, string>> {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("/ig-account-1/media")) return Promise.resolve(new Response("{}", { status: 400 }));
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await instagramClient.publishVideo(c).catch(() => null);
    // R88-P item 3: a feed photo's head is read for its shape first (refused here: no note).
    const graphCalls = fetchMock.mock.calls.filter(([input]) => String(input).includes("/ig-account-1/"));
    expect(graphCalls).toHaveLength(1);
    return Object.fromEntries(new URL(String(graphCalls[0][0])).searchParams);
  }

  it("a photo Story: STORIES container, no caption, the uncropped signed copy", async () => {
    const params = await containerParamsFor(ctx("image/jpeg", { instagramMetadata: STORY }));

    expect(Object.keys(params).sort()).toEqual(["access_token", "image_url", "media_type"]);
    expect(params.media_type).toBe("STORIES");
    const imageUrl = new URL(params.image_url);
    expect(`${imageUrl.origin}${imageUrl.pathname}`).toBe("https://vibesocials.wtf/api/instagram-photo");
    expect(imageUrl.searchParams.get("fit")).toBe("story");
    expect(
      verifyInstagramPhotoRequest(
        imageUrl.searchParams.get("src"),
        imageUrl.searchParams.get("exp"),
        imageUrl.searchParams.get("sig"),
        NOW,
        imageUrl.searchParams.get("fit"),
      ),
    ).toBe(true);
  });

  it("a video Story: STORIES container with the stored video URL and no caption", async () => {
    const params = await containerParamsFor(ctx("video/mp4", { instagramMetadata: STORY }));

    expect(params).toEqual({
      access_token: "page-access-token",
      media_type: "STORIES",
      video_url: "https://blob.example.com/m",
    });
  });

  it.each(["image/jpeg", "video/mp4"])(
    "feed (%s): the requests are unchanged when the field is absent or feed",
    async (mimeType) => {
      const absent = await containerParamsFor(ctx(mimeType));
      const feed = await containerParamsFor(ctx(mimeType, { instagramMetadata: { placement: "feed" } }));

      expect(feed).toEqual(absent);
      expect(absent.caption).toBe("Two spots left today");
      if (mimeType === "video/mp4") {
        expect(absent).toEqual({
          access_token: "page-access-token",
          caption: "Two spots left today",
          media_type: "REELS",
          video_url: "https://blob.example.com/m",
        });
      } else {
        expect(Object.keys(absent).sort()).toEqual(["access_token", "caption", "image_url"]);
        expect(new URL(absent.image_url).searchParams.has("fit")).toBe(false);
      }
    },
  );

  it("a video Story across steps: one container, one media_publish, then the permalink", async () => {
    const { store } = makeStore();
    let containers = 0;
    let publishes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/media_publish")) {
          publishes++;
          return Promise.resolve(new Response(JSON.stringify({ id: "media-1" }), { status: 200 }));
        }
        if (url.includes("/ig-account-1/media")) {
          containers++;
          return Promise.resolve(new Response(JSON.stringify({ id: "container-1" }), { status: 200 }));
        }
        if (url.includes("fields=status_code")) {
          return Promise.resolve(new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 }));
        }
        if (url.includes("fields=permalink")) {
          return Promise.resolve(
            new Response(JSON.stringify({ permalink: "https://www.instagram.com/stories/acme/1/" }), { status: 200 }),
          );
        }
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
    const step = () =>
      instagramClient.publishVideo(ctx("video/mp4", { instagramMetadata: STORY, uploadState: store }));

    // Step 1 creates the Story container and continues.
    expect(await step()).toEqual({ continuation: { resumeAt: NOW + 60_000 } });
    // Step 2 checks the saved container and publishes it.
    expect(await step()).toEqual({
      externalPostId: "media-1",
      externalPostUrl: "https://www.instagram.com/stories/acme/1/",
    });
    expect(containers).toBe(1);
    expect(publishes).toBe(1);
  });

  it("a re-run of the creating step (its output was lost) checks the saved Story container instead of making a second", async () => {
    const { store } = makeStore();
    const container = vi.fn(() => new Response(JSON.stringify({ id: "container-1" }), { status: 200 }));
    const status = vi.fn(() => new Response(JSON.stringify({ status_code: "IN_PROGRESS" }), { status: 200 }));
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/media_publish")) throw new Error("must not publish");
        if (url.includes("/ig-account-1/media")) return Promise.resolve(container());
        if (url.includes("fields=status_code")) return Promise.resolve(status());
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
    const step = () =>
      instagramClient.publishVideo(ctx("video/mp4", { instagramMetadata: STORY, uploadState: store }));

    await step();
    await step();

    expect(container).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("media_publish answering 500 for a Story is PUBLISH_UNCONFIRMED and is not sent again", async () => {
    const { store } = makeStore();
    await store.save("instagram_container", {
      data: { containerId: "container-1", createdAt: new Date(NOW - 60_000).toISOString(), checks: 0 },
    });
    const publish = vi.fn(() => new Response("oops", { status: 500 }));
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/media_publish")) return Promise.resolve(publish());
        if (url.includes("fields=status_code")) {
          return Promise.resolve(new Response(JSON.stringify({ status_code: "FINISHED" }), { status: 200 }));
        }
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );

    await expect(
      withTransientRetries(
        () => instagramClient.publishVideo(ctx("video/mp4", { instagramMetadata: STORY, uploadState: store })),
        { sleep: async () => {} },
      ),
    ).rejects.toMatchObject({ message: PUBLISH_UNCONFIRMED_MESSAGE });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("several photos with Story chosen are refused before any request (the route refuses them too)", async () => {
    const fetchMock = vi.fn(() => {
      throw new Error("no request expected");
    });
    vi.stubGlobal("fetch", fetchMock);
    const two = {
      ...ctx("image/jpeg", { instagramMetadata: STORY }),
      mediaItems: [
        { mimeType: "image/jpeg", storageLocation: "https://blob.example.com/1" },
        { mimeType: "image/jpeg", storageLocation: "https://blob.example.com/2" },
      ] as unknown as MediaItem[],
    };

    await expect(instagramClient.publishVideo(two)).rejects.toMatchObject({ code: "INSTAGRAM_STORY_ONE_FILE" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// 07d: alt text. IG User Media reference (read 2026-11-10): `alt_text`, "up to 1000
// character", "for image posts only", "on a single image or image media in a
// carousel"; "Reels and stories are not supported". A photo without a description
// sends exactly the container it sent before.
describe("instagramClient.publishVideo — alt text (07d)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NEXTAUTH_URL", "https://vibesocials.wtf");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function single(mimeType: string, altText: string | null, story = false) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems(): MediaItem[] { return [this.mediaItem]; },
      mediaItem: {
        mimeType,
        storageLocation: "https://blob.example.com/m",
        metadata: null,
        altText,
      } as unknown as MediaItem,
      caption: "Two spots left today",
      ...(story ? { instagramMetadata: { placement: "story" as const } } : {}),
    };
  }

  /** The params of every container request; containers fail after `failAfter` of them. */
  async function containerParams(c: Parameters<typeof instagramClient.publishVideo>[0], failAfter = 0) {
    let n = 0;
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("/ig-account-1/media")) {
        n += 1;
        return Promise.resolve(
          n <= failAfter
            ? new Response(JSON.stringify({ id: `child-${n}` }), { status: 200 })
            : new Response("{}", { status: 400 }),
        );
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await instagramClient.publishVideo(c).catch(() => null);
    // R88-P item 3: the read of each feed photo's head for its shape (refused here) is not a container.
    return fetchMock.mock.calls
      .filter(([input]) => String(input).includes("/ig-account-1/"))
      .map(([input]) => Object.fromEntries(new URL(String(input)).searchParams));
  }

  it("a photo with a description: alt_text on its container", async () => {
    const [params] = await containerParams(single("image/jpeg", "A dog on a beach."));

    expect(Object.keys(params).sort()).toEqual(["access_token", "alt_text", "caption", "image_url"]);
    expect(params.alt_text).toBe("A dog on a beach.");
  });

  it("cuts the description to Instagram's 1,000 characters at a word boundary", async () => {
    const [params] = await containerParams(single("image/jpeg", `${"word ".repeat(199)}lastword`));

    expect(params.alt_text.length).toBeLessThanOrEqual(1000);
    expect(params.alt_text.endsWith("word")).toBe(true);
  });

  it("a photo without one sends exactly today's container", async () => {
    for (const altText of [null, "", "   "]) {
      const [params] = await containerParams(single("image/jpeg", altText));
      expect(Object.keys(params).sort()).toEqual(["access_token", "caption", "image_url"]);
    }
  });

  it("a video (Reel) never gets one", async () => {
    const [params] = await containerParams(single("video/mp4", "A clip."));

    expect(params.alt_text).toBeUndefined();
  });

  it("a Story never gets one", async () => {
    const [params] = await containerParams(single("image/jpeg", "A dog.", true));

    expect(Object.keys(params).sort()).toEqual(["access_token", "image_url", "media_type"]);
  });

  it("a carousel: each child carries its own photo's description; the parent none", async () => {
    const mediaItems = ["First photo.", null, "Third photo."].map((altText, i) => ({
      mimeType: "image/jpeg",
      storageLocation: `https://blob.example.com/p${i}`,
      metadata: null,
      baseCaption: "",
      perPlatformOverrides: null,
      altText,
    })) as unknown as MediaItem[];

    const requests = await containerParams(
      {
        user: { id: "user-1" } as unknown as User,
        socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
        mediaItem: mediaItems[0],
        mediaItems,
        caption: "hello carousel",
      },
      3,
    );

    expect(requests).toHaveLength(4);
    expect(requests.slice(0, 3).map((p) => p.alt_text)).toEqual(["First photo.", undefined, "Third photo."]);
    expect(Object.keys(requests[1]).sort()).toEqual(["access_token", "image_url", "is_carousel_item"]);
    expect(requests[3].media_type).toBe("CAROUSEL");
    expect(requests[3].alt_text).toBeUndefined();
  });
});

// G1 (R2 publishing L2): a single photo, feed or Story, checks its container
// before media_publish (it used to wait a fixed 3 s and publish blind).
describe("instagramClient.publishVideo — a single photo checks its container first", () => {
  type CodedError = Error & { code?: string };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const status = (code: string) => json({ status_code: code });

  function ctx(story = false) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems(): MediaItem[] { return [this.mediaItem]; },
      mediaItem: {
        mimeType: "image/jpeg",
        storageLocation: "https://blob.example.com/p.jpg",
        metadata: null,
      } as unknown as MediaItem,
      caption: "hello",
      ...(story ? { instagramMetadata: { placement: "story" as const } } : {}),
    };
  }

  function stubGraph(statusCheck: () => Response | Promise<Response>) {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("fields=permalink")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (url.includes("/media_publish")) return Promise.resolve(json({ id: "media-1" }));
      if (url.includes("/ig-account-1/media")) return Promise.resolve(json({ id: "container-1" }));
      if (url.includes("fields=status_code")) return Promise.resolve(statusCheck());
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const calls = (fragment: string) => fetchMock.mock.calls.filter((c) => String(c[0]).includes(fragment));
    return { status: () => calls("fields=status_code"), publish: () => calls("/media_publish") };
  }

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  for (const story of [false, true]) {
    const label = story ? "Story" : "feed";

    it(`${label}: ready on the first check publishes at once, with no wait`, async () => {
      vi.useFakeTimers();
      const graph = stubGraph(() => status("FINISHED"));

      // No timer is advanced: the first check is made right after the container.
      await expect(instagramClient.publishVideo(ctx(story))).resolves.toEqual({ externalPostId: "media-1" });
      expect(graph.status()).toHaveLength(1);
      expect(graph.publish()).toHaveLength(1);
    });

    it(`${label}: ready on the second check publishes after one poll interval`, async () => {
      vi.useFakeTimers();
      const answers = ["IN_PROGRESS", "FINISHED"];
      const graph = stubGraph(() => status(answers.shift() ?? "FINISHED"));

      const promise = instagramClient.publishVideo(ctx(story));
      await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS);

      await expect(promise).resolves.toEqual({ externalPostId: "media-1" });
      expect(graph.status()).toHaveLength(2);
      expect(graph.publish()).toHaveLength(1);
    });

    it(`${label}: never ready fails with a plain sentence and publishes nothing`, async () => {
      vi.useFakeTimers();
      const graph = stubGraph(() => status("IN_PROGRESS"));

      const promise = instagramClient.publishVideo(ctx(story)).then(
        () => null,
        (e: unknown) => e as CodedError,
      );
      await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS * (INSTAGRAM_POLL_MAX_ATTEMPTS + 1));
      const error = await promise;

      expect(error?.code).toBe("INSTAGRAM_PHOTO_TIMEOUT");
      expect(error?.message).toBe("Instagram was still processing the photo. Try again in a minute.");
      expect(graph.status()).toHaveLength(INSTAGRAM_POLL_MAX_ATTEMPTS);
      expect(graph.publish()).toHaveLength(0);
    });
  }

  // G1 review: a status request that fails (a timeout, a dropped connection)
  // says nothing about the photo, so the poll goes on, as for a carousel.
  const dropped = () => Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }));

  it("one failed status request, then FINISHED: publishes", async () => {
    vi.useFakeTimers();
    let checks = 0;
    const graph = stubGraph(() => (++checks === 1 ? dropped() : status("FINISHED")));

    const promise = instagramClient.publishVideo(ctx());
    await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS);

    await expect(promise).resolves.toEqual({ externalPostId: "media-1" });
    expect(graph.status()).toHaveLength(2);
    expect(graph.publish()).toHaveLength(1);
  });

  it("every status request fails: the processing sentence, nothing published", async () => {
    vi.useFakeTimers();
    const graph = stubGraph(dropped);

    const promise = instagramClient.publishVideo(ctx()).then(
      () => null,
      (e: unknown) => e as CodedError,
    );
    await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS * (INSTAGRAM_POLL_MAX_ATTEMPTS + 1));
    const error = await promise;

    expect(error?.code).toBe("INSTAGRAM_PHOTO_TIMEOUT");
    expect(error?.message).toBe("Instagram was still processing the photo. Try again in a minute.");
    expect(graph.status()).toHaveLength(INSTAGRAM_POLL_MAX_ATTEMPTS);
    expect(graph.publish()).toHaveLength(0);
  });

  it("a photo Instagram could not process says photo, not video", async () => {
    stubGraph(() => status("ERROR"));

    const error = await instagramClient.publishVideo(ctx()).then(
      () => null,
      (e: unknown) => e as CodedError,
    );

    expect(error?.code).toBe("INSTAGRAM_PHOTO_PROCESSING_ERROR");
    expect(error?.message).not.toMatch(/video/i);
    expect(error?.message).toBe(
      "Instagram could not process the photo, so nothing was posted. Try again; if it fails again, use another photo.",
    );
  });
});

// G1 (R2 publishing L3): Instagram refuses a caption with more than 30 hashtags
// or 20 @mentions.
describe("fitInstagramTags", () => {
  const tags = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `#tag${from + i}`).join(" ");
  const mentions = (count: number) => Array.from({ length: count }, (_, i) => `@user${i + 1}`).join(" ");

  it("leaves a caption within both limits exactly as it is", () => {
    const caption = `Surf today ${tags(1, 30)} with ${mentions(20)}\n\nFor more info visit example.com`;
    expect(fitInstagramTags(caption)).toEqual({ caption, plainMentions: [], droppedHashtags: [] });
  });

  it("drops the footer hashtags first: they come last", () => {
    const caption = `Surf today ${tags(1, 25)}\n\nFor more info visit example.com\n\n${tags(26, 35)}`;
    expect(fitInstagramTags(caption).caption).toBe(
      `Surf today ${tags(1, 25)}\n\nFor more info visit example.com\n\n${tags(26, 30)}`,
    );
  });

  it("drops the whole footer line when the caption alone has 30, then caption hashtags past the 30th", () => {
    const caption = `Surf ${tags(1, 32)} today\n\n${tags(33, 40)}`;
    expect(fitInstagramTags(caption).caption).toBe(`Surf ${tags(1, 30)} today`);
  });

  // R3-publishing L2: the dropped hashtags are named for the result's note.
  it("names the hashtags it dropped, in caption order, each once", () => {
    const caption = `Surf ${tags(1, 31)} today

${tags(32, 33)} #tag32`;
    expect(fitInstagramTags(caption).droppedHashtags).toEqual(["#tag31", "#tag32", "#tag33"]);
    expect(fitInstagramTags(`Surf ${tags(1, 30)}`).droppedHashtags).toEqual([]);
  });

  // H2 review: a repeat of a tag that is still in the post is not "left out",
  // and #Surf / #surf are the same tag.
  it("does not name a dropped repeat of a tag the post still has, ignoring case", () => {
    const caption = `Surf ${tags(1, 30)}

#TAG5 #tag31 #Tag31`;
    expect(fitInstagramTags(caption).droppedHashtags).toEqual(["#tag31"]);
  });

  it("does not count # inside a word or an HTML entity", () => {
    const caption = `${tags(1, 30)} C# and issue#4 and &#39;`;
    expect(fitInstagramTags(caption).caption).toBe(caption);
  });

  it("keeps the first 20 @mentions and posts the rest without the @, naming them", () => {
    const caption = `Thanks ${mentions(22)}!`;
    const fitted = fitInstagramTags(caption);
    expect(fitted.caption).toBe(`Thanks ${mentions(20)} user21 user22!`);
    expect(fitted.plainMentions).toEqual(["user21", "user22"]);
  });

  it("an email address is not a mention", () => {
    const caption = `${mentions(20)} write to hello@example.com`;
    expect(fitInstagramTags(caption)).toEqual({ caption, plainMentions: [], droppedHashtags: [] });
  });
});

describe("instagramClient.publishVideo — hashtag and mention limits", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the fitted caption and says which mentions went out as plain text", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("fields=permalink")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (url.includes("/media_publish")) return Promise.resolve(json({ id: "media-1" }));
      if (url.includes("/ig-account-1/media")) return Promise.resolve(json({ id: "container-1" }));
      if (url.includes("fields=status_code")) return Promise.resolve(json({ status_code: "FINISHED" }));
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const caption = `Hi ${Array.from({ length: 21 }, (_, i) => `@u${i + 1}`).join(" ")}`;

    const result = await instagramClient.publishVideo({
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems() { return [this.mediaItem]; },
      mediaItem: { mimeType: "image/jpeg", storageLocation: "https://blob.example.com/p.jpg", metadata: null } as unknown as MediaItem,
      caption,
    });

    const containerUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(containerUrl.searchParams.get("caption")).toMatch(/@u20 u21$/);
    expect(result).toEqual({
      externalPostId: "media-1",
      note: "Instagram allows 20 @mentions in a post, so these went out as plain text without the @: u21.",
    });
  });

  // R61 platform-clients-2 L1: the caption is cut to 2,200 first and fitted
  // after, so a note names only tags and mentions in the text actually sent.
  function stubSingle() {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("fields=permalink")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (url.includes("/media_publish")) return Promise.resolve(json({ id: "media-1" }));
      if (url.includes("/ig-account-1/media")) return Promise.resolve(json({ id: "container-1" }));
      if (url.includes("fields=status_code")) return Promise.resolve(json({ status_code: "FINISHED" }));
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const single = (caption: string) =>
    instagramClient.publishVideo({
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems() { return [this.mediaItem]; },
      mediaItem: { mimeType: "image/jpeg", storageLocation: "https://blob.example.com/p.jpg", metadata: null } as unknown as MediaItem,
      caption,
    });

  it("mentions past the 2,200 cut are not named as sent", async () => {
    const fetchMock = stubSingle();
    const first20 = Array.from({ length: 20 }, (_, i) => `@u${i + 1}`).join(" ");
    const past = Array.from({ length: 6 }, (_, i) => `@surfer${i + 21}`).join(" ");
    const caption = `${first20} ${"a".repeat(2300)} ${past}`;

    const result = await single(caption);

    const sent = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("caption") ?? "";
    expect(sent).not.toContain("surfer");
    expect(result).toEqual({ externalPostId: "media-1" });
  });

  it("a 31st tag inside the cut is still dropped and named; tags past the cut are not named", async () => {
    const fetchMock = stubSingle();
    const inside = Array.from({ length: 31 }, (_, i) => `#t${i + 1}`).join(" ");
    const caption = `${inside} ${"a".repeat(2300)} #t32 #t33`;

    const result = await single(caption);

    const sent = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("caption") ?? "";
    expect(sent).not.toMatch(/#t31\b/);
    expect(result).toEqual({
      externalPostId: "media-1",
      note: "Instagram allows 30 hashtags in a post, so these were left out: #t31.",
    });
  });

  // R62 platform-clients L1: the cut is at the last whole word, so the note
  // names only tags that were written.
  const fortyTags = Array.from({ length: 40 }, (_, i) => `#surfschool${i + 1}`).join(" ");
  /** A caption whose 2,200 limit falls 4 characters into the tag named. */
  const cutInside = (tag: string) => {
    const at = fortyTags.indexOf(`${tag} `);
    return `${"a".repeat(2200 - 4 - at - 1)} ${fortyTags}`;
  };

  it("the cut falls inside the 31st tag: no piece of it is sent or named", async () => {
    const fetchMock = stubSingle();

    const result = await single(cutInside("#surfschool31"));

    const sent = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("caption") ?? "";
    expect(sent.endsWith(" #surfschool30")).toBe(true);
    expect(result).toEqual({ externalPostId: "media-1" });
  });

  it("the cut falls inside the 32nd tag: the note names only the whole 31st", async () => {
    const fetchMock = stubSingle();

    const result = await single(cutInside("#surfschool32"));

    const sent = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("caption") ?? "";
    expect(sent.endsWith(" #surfschool30")).toBe(true);
    expect(result).toEqual({
      externalPostId: "media-1",
      note: "Instagram allows 30 hashtags in a post, so these were left out: #surfschool31.",
    });
  });

  it("a short caption: sent as written, with no note", async () => {
    const fetchMock = stubSingle();

    const result = await single("Dawn patrol #surf @kai");

    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("caption")).toBe("Dawn patrol #surf @kai");
    expect(result).toEqual({ externalPostId: "media-1" });
  });

  it("says which hashtags were left out past the 30th", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("fields=permalink")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (url.includes("/media_publish")) return Promise.resolve(json({ id: "media-1" }));
      if (url.includes("/ig-account-1/media")) return Promise.resolve(json({ id: "container-1" }));
      if (url.includes("fields=status_code")) return Promise.resolve(json({ status_code: "FINISHED" }));
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const caption = `Hi ${Array.from({ length: 32 }, (_, i) => `#t${i + 1}`).join(" ")}`;

    const result = await instagramClient.publishVideo({
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems() { return [this.mediaItem]; },
      mediaItem: { mimeType: "image/jpeg", storageLocation: "https://blob.example.com/p.jpg", metadata: null } as unknown as MediaItem,
      caption,
    });

    const containerUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(containerUrl.searchParams.get("caption")).toMatch(/#t30$/);
    expect(result).toEqual({
      externalPostId: "media-1",
      note: "Instagram allows 30 hashtags in a post, so these were left out: #t31 #t32.",
    });
  });
});

// R17-publishing addendum L1: a Reel or video Story that Instagram cannot
// process, or is still processing, said only "Instagram video processing
// failed" / "... timeout" beside a Retry that fails the same way. Limits from
// Instagram's content-publishing docs (checked by the lead 2026-11-15).
describe("instagramClient.publishVideo — video failure wording (R17)", () => {
  type CodedError = Error & { code?: string };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e as CodedError,
    );
  const NOW = Date.parse("2026-11-02T10:00:00Z");
  const KIND = "instagram_container";
  const status = (code: string) => new Response(JSON.stringify({ status_code: code }), { status: 200 });

  function storeWith(checks: number) {
    const kept = new Map<string, UploadSnapshot<unknown, unknown>>([
      [KIND, { data: { containerId: "container-1", createdAt: new Date(NOW - 60_000).toISOString(), checks } }],
    ]);
    return {
      load: vi.fn(async (kind: string) => kept.get(kind) ?? null),
      save: vi.fn(async (kind: string, snapshot: UploadSnapshot<unknown, unknown>) => {
        kept.set(kind, snapshot);
      }),
      clear: vi.fn(async () => kept.clear()),
    } as unknown as UploadStateStore;
  }

  function ctx(story: boolean, store: UploadStateStore | undefined) {
    return {
      user: { id: "user-1" } as unknown as User,
      socialConnection: makeConnection({ id: "conn-ig", expiresAt: null }),
      get mediaItems(): MediaItem[] { return [this.mediaItem]; },
      mediaItem: { mimeType: "video/mp4", storageLocation: "https://blob.example.com/m", metadata: null } as unknown as MediaItem,
      caption: "hello",
      uploadState: store,
      ...(story ? { instagramMetadata: { placement: "story" as const } } : {}),
    };
  }

  function stubStatus(code: string) {
    const publish = vi.fn(() => new Response(JSON.stringify({ id: "media-1" }), { status: 200 }));
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/media_publish")) return Promise.resolve(publish());
        if (url.includes("/ig-account-1/media")) return Promise.resolve(new Response(JSON.stringify({ id: "container-1" })));
        if (url.includes("fields=status_code")) return Promise.resolve(status(code));
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
    return publish;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NEXTAUTH_URL", "https://vibesocials.wtf");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const REEL_FAILED =
    "Instagram could not process this video, so nothing was posted. Instagram takes an MP4 or MOV between 3 seconds and 15 minutes long and under 300 MB, at most 1920 pixels wide and 23 to 60 frames a second. Export it at 1080p and 30 fps and try again.";
  const STORY_FAILED =
    "Instagram could not process this video for your Story, so nothing was posted. Instagram takes an MP4 or MOV between 3 and 60 seconds long and under 100 MB, at most 1920 pixels wide and 23 to 60 frames a second. Export it at 1080p and 30 fps and try again.";
  const REEL_TIMEOUT = "Instagram was still processing the video, so nothing was posted. Try again in a few minutes.";
  const STORY_TIMEOUT =
    "Instagram was still processing the Story video, so nothing was posted. Try again in a few minutes.";

  it.each([
    ["Reel", false, REEL_FAILED],
    ["video Story", true, STORY_FAILED],
  ])("a %s Instagram could not process keeps INSTAGRAM_VIDEO_PROCESSING_ERROR and says what to try", async (_l, story, text) => {
    const publish = stubStatus("ERROR");

    const error = await failure(instagramClient.publishVideo(ctx(story, storeWith(1))));

    expect(error?.code).toBe("INSTAGRAM_VIDEO_PROCESSING_ERROR");
    expect(error?.message).toBe(text);
    expect(publishErrorMessage("instagram", error!)).toBe(text);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ["Reel", false, REEL_TIMEOUT],
    ["video Story", true, STORY_TIMEOUT],
  ])("a %s still processing at the last check keeps INSTAGRAM_VIDEO_TIMEOUT and says to try again later", async (_l, story, text) => {
    const publish = stubStatus("IN_PROGRESS");

    const error = await failure(instagramClient.publishVideo(ctx(story, storeWith(INSTAGRAM_STATUS_MAX_CHECKS - 1))));

    expect(error?.code).toBe("INSTAGRAM_VIDEO_TIMEOUT");
    expect(error?.message).toBe(text);
    expect(publishErrorMessage("instagram", error!)).toBe(text);
    expect(publish).not.toHaveBeenCalled();
  });

  it("the in-step poll (no store) words a Reel's processing error the same way", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    stubStatus("ERROR");

    const promise = failure(instagramClient.publishVideo(ctx(false, undefined)));
    await vi.advanceTimersByTimeAsync(INSTAGRAM_POLL_INTERVAL_MS);
    const error = await promise;

    expect(error?.code).toBe("INSTAGRAM_VIDEO_PROCESSING_ERROR");
    expect(error?.message).toBe(REEL_FAILED);
  });

  it("a photo keeps its own wording", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/ig-account-1/media")) return Promise.resolve(new Response(JSON.stringify({ id: "container-1" })));
        if (url.includes("fields=status_code")) return Promise.resolve(status("ERROR"));
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
    const base = ctx(false, undefined);

    const error = await failure(
      instagramClient.publishVideo({ ...base, mediaItem: { ...base.mediaItem, mimeType: "image/jpeg" } as MediaItem }),
    );

    expect(error?.code).toBe("INSTAGRAM_PHOTO_PROCESSING_ERROR");
  });
});
