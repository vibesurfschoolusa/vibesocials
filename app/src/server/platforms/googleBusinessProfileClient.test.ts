import type { MediaItem, SocialConnection, User } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishErrorMessage, sentenceForRecipient } from "@/lib/publishFailureText";
import { abortSignalTimeoutOnFakeClock, bodyBreaksOff, bodyNeverEnds } from "@/lib/stallingFetch.testkit";
import { PUBLISH_UNCONFIRMED_MESSAGE } from "@/lib/publishOutcomes";
import {
  buildLocalPostBody,
  computeGbpPostSummary,
  googleBusinessProfileClient,
} from "@/server/platforms/googleBusinessProfileClient";
import {
  MIN_REQUEST_WINDOW_MS,
  PUBLISH_BUDGET_EXCEEDED_CODE,
  PUBLISH_STEP_BUDGET_MS,
} from "@/server/platforms/publishBudget";
import { withTransientRetries } from "@/server/platforms/transientRetry";
import { withGoogleAccountId } from "@/server/platforms/googleAccount";
import type { PublishContext } from "@/server/platforms/types";

// Google Business Profile photo publishing. No real Google endpoint and no
// database: every call goes through a stubbed global fetch (googleTokens.ts
// resolves prisma lazily - through this mock - and only when a token expired).
const { updateMock, workspaceFindUniqueMock, refreshConnectionTokenMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  // The workspace's default Google button (2026-11-10). None unless a test sets one.
  workspaceFindUniqueMock: vi.fn<(args: unknown) => Promise<unknown>>(async () => null),
  // The per-connection refresh lock has its own suite (connectionRefresh.test.ts):
  // here it is a pass-through spy, so the refresh itself still runs.
  refreshConnectionTokenMock: vi.fn<
    (
      snapshot: unknown,
      refresh: (current: unknown) => Promise<unknown>,
      opts?: { deadline?: number },
    ) => Promise<unknown>
  >((snapshot, refresh) => refresh(snapshot)),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: {
      update: updateMock,
    },
    workspace: {
      findUnique: workspaceFindUniqueMock,
    },
  },
}));

vi.mock("@/server/platforms/connectionRefresh", () => ({
  refreshConnectionToken: refreshConnectionTokenMock,
}));

const { flagRejectedTokenMock } = vi.hoisted(() => ({ flagRejectedTokenMock: vi.fn() }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: flagRejectedTokenMock,
}));

const NOW = Date.parse("2026-11-01T12:00:00Z");

function makeContext(): PublishContext {
  return {
    user: { id: "user-1" } as unknown as User,
    socialConnection: {
      id: "conn-gbp",
      platform: "google_business_profile",
      workspaceId: "ws-1",
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: null,
      metadata: { locationName: "accounts/111/locations/999" },
    } as unknown as SocialConnection,
    get mediaItems() { return [this.mediaItem]; },
    mediaItem: {
      mimeType: "image/jpeg",
      storageLocation: "https://blob.example.com/photo.jpg",
      originalFilename: "photo.jpg",
    } as unknown as MediaItem,
    caption: "hello",
  };
}

function stubMediaCreate(response: () => Response) {
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const url = String(input);
    if (url.includes("mybusiness.googleapis.com/v4/accounts/111/locations/999/localPosts")) {
      return Promise.resolve(response());
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

type CodedError = Error & {
  code?: string;
  kind?: string;
  platform?: string;
  retryAt?: number | null;
  status?: number;
};

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => e as CodedError,
  );

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("googleBusinessProfileClient.publishVideo", () => {
  it("publishes a photo as a post and returns its resource name", async () => {
    const fetchMock = stubMediaCreate(
      () => new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" }), { status: 200 }),
    );

    await expect(googleBusinessProfileClient.publishVideo(makeContext())).resolves.toEqual({
      externalPostId: "accounts/111/locations/999/localPosts/p1",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the sanitized GBP_CREATE_POST_FAILED for a non-limit failure", async () => {
    stubMediaCreate(() => new Response("permission denied SECRET_TOKEN", { status: 403 }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error?.code).toBe("GBP_CREATE_POST_FAILED");
    expect(error?.status).toBe(403);
    expect(error?.message).not.toContain("SECRET_TOKEN");
  });
});

// 2026-11-08: a photo is a Business Profile post (an "Update" with the caption),
// not a caption-less gallery photo; a video still goes to the gallery.
describe("googleBusinessProfileClient.publishVideo — what is posted", () => {
  const POSTS_URL = "https://mybusiness.googleapis.com/v4/accounts/111/locations/999/localPosts";
  const MEDIA_URL = "https://mybusiness.googleapis.com/v4/accounts/111/locations/999/media";

  function stubAny(response: () => Response) {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(response()));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const sentBody = (fetchMock: ReturnType<typeof stubAny>) =>
    JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;
  // 2 Dec 2026: a video is read from storage and uploaded as bytes first
  // (googleBusinessProfileClient.videoUpload.test.ts); `create` answers the media create.
  function stubVideo(create: () => Response) {
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = String(input);
      if (url.startsWith("https://blob.example.com/")) return Promise.resolve(new Response(new Uint8Array(16)));
      if (url.endsWith("/media:startUpload")) return Promise.resolve(Response.json({ resourceName: "ref-1" }));
      if (url.includes("/upload/v1/media/")) return Promise.resolve(Response.json({}));
      return Promise.resolve(create());
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("posts a photo with the caption as a STANDARD post", async () => {
    const fetchMock = stubAny(
      () => new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1", state: "LIVE" })),
    );

    await googleBusinessProfileClient.publishVideo({ ...makeContext(), caption: "Surf's up!\n\n#surf" });

    expect(String(fetchMock.mock.calls[0][0])).toBe(POSTS_URL);
    expect(sentBody(fetchMock)).toEqual({
      languageCode: "en-US",
      topicType: "STANDARD",
      summary: "Surf's up!\n\n#surf",
      media: [{ mediaFormat: "PHOTO", sourceUrl: "https://blob.example.com/photo.jpg" }],
    });
  });

  it("cuts a caption over 1,500 characters the way the preview shows it", async () => {
    const fetchMock = stubAny(() => new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" })));

    await googleBusinessProfileClient.publishVideo({ ...makeContext(), caption: "🌊".repeat(1600) });

    const summary = String(sentBody(fetchMock).summary);
    expect(summary).toBe(`${"🌊".repeat(1497)}...`);
    expect(computeGbpPostSummary("🌊".repeat(1600))).toBe(summary);
  });

  it("sends a photo with no caption without an empty summary", async () => {
    const fetchMock = stubAny(() => new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" })));

    await googleBusinessProfileClient.publishVideo({ ...makeContext(), caption: "   " });

    expect(sentBody(fetchMock)).not.toHaveProperty("summary");
  });

  it("fails GBP_POST_REJECTED when Google rejects the post under its content policy", async () => {
    stubAny(
      () => new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1", state: "REJECTED" })),
    );

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error?.code).toBe("GBP_POST_REJECTED");
  });

  it("still adds a video to the gallery (posts take photos only)", async () => {
    const fetchMock = stubVideo(() => new Response(JSON.stringify({ name: "accounts/111/locations/999/media/v1" })));
    const base = makeContext();

    await expect(
      googleBusinessProfileClient.publishVideo({
        ...base,
        mediaItem: { ...base.mediaItem, mimeType: "video/mp4", storageLocation: "https://blob.example.com/clip.mp4" },
      }),
    ).resolves.toEqual({ externalPostId: "accounts/111/locations/999/media/v1" });

    const create = fetchMock.mock.calls.at(-1)!;
    expect(String(create[0])).toBe(MEDIA_URL);
    expect(JSON.parse(String(create[1]?.body))).toEqual({
      mediaFormat: "VIDEO",
      locationAssociation: { category: "ADDITIONAL" },
      dataRef: { resourceName: "ref-1" },
    });
  });

  // R17 CC2: Google's photo and video guidelines (support.google.com/business/answer/6103862,
  // checked 2026-11-15). A 400 on the create call says what Google accepts.
  // Google's 400 doesn't say which part it refused, and an event or offer post
  // can be refused for its details, so the text names those too.
  const PHOTO_REFUSED =
    "Google did not accept this post, so nothing was posted. Check the photo meets Google's rules: JPG or PNG, between 10 KB and 5 MB, at least 250 by 250 pixels. If it does, check the caption, the button link and any event or offer details.";
  const VIDEO_REFUSED =
    "Google didn't accept this video for your Business Profile, so nothing was posted there. Google takes videos up to 30 seconds and 75 MB, at 720p or higher. If yours fits, retry it in Activity; if it fails again, post it as a photo or skip Google for this post.";

  it("a photo post Google refuses with 400 says what Google accepts, keeping the code and status", async () => {
    stubAny(() => new Response(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT" } }), { status: 400 }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error?.code).toBe("GBP_CREATE_POST_FAILED");
    expect(error?.status).toBe(400);
    expect(error?.message).toBe(PHOTO_REFUSED);
    expect(publishErrorMessage("google_business_profile", error!)).toBe(PHOTO_REFUSED);
  });

  it("a video Google refuses with 400 says what Google accepts, keeping the code and status", async () => {
    stubVideo(() =>new Response(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT" } }), { status: 400 }));
    const base = makeContext();

    const error = await failure(
      googleBusinessProfileClient.publishVideo({ ...base, mediaItem: { ...base.mediaItem, mimeType: "video/mp4" } }),
    );

    expect(error?.code).toBe("GBP_CREATE_MEDIA_FAILED");
    expect(error?.status).toBe(400);
    expect(error?.message).toBe(VIDEO_REFUSED);
    expect(publishErrorMessage("google_business_profile", error!)).toBe(VIDEO_REFUSED);
  });

  it("a 403 is not about the media: the access sentence", async () => {
    stubAny(() => new Response("denied", { status: 403 }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error?.message).toBe(GBP_ACCESS_REFUSED);
  });

  it("keeps GBP_CREATE_MEDIA_FAILED for a refused video", async () => {
    stubVideo(() =>new Response("denied", { status: 403 }));
    const base = makeContext();

    const error = await failure(
      googleBusinessProfileClient.publishVideo({
        ...base,
        mediaItem: { ...base.mediaItem, mimeType: "video/mp4" },
      }),
    );

    expect(error?.code).toBe("GBP_CREATE_MEDIA_FAILED");
  });
});

// 2026-11-01 scale audit (platform limits, V17): GBP allows 300 QPM per API and
// 10 edits/min per profile and answers an excess with HTTP 429 (Retry-After is
// not documented, so retryAt may be null).
describe("googleBusinessProfileClient.publishVideo — rate limits (RATE_LIMITED)", () => {
  it("post create 429 with Retry-After: 30 -> retryAt = now + 30 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    stubMediaCreate(() => new Response("", { status: 429, headers: { "Retry-After": "30" } }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error).toMatchObject({
      code: "RATE_LIMITED",
      platform: "google_business_profile",
      kind: "rate_limited",
      retryAt: NOW + 30_000,
    });
    expect(error?.message).toBe("Google Business Profile is limiting requests right now.");
  });

  it("post create 429 without Retry-After -> retryAt null", async () => {
    stubMediaCreate(() => new Response("", { status: 429 }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error).toMatchObject({ code: "RATE_LIMITED", retryAt: null });
  });
});

// 2026-11-01 scale audit (jobs H6, Review Focus 5): `POST .../localPosts` is the
// commit call. A 5xx, a timeout or a dropped connection there may already have
// created the media item, so it is PUBLISH_UNCONFIRMED and is never re-run.
describe("googleBusinessProfileClient.publishVideo — commit call (POST .../localPosts)", () => {
  it("post create 500 -> PUBLISH_UNCONFIRMED, requested once", async () => {
    const fetchMock = stubMediaCreate(() => new Response("internal", { status: 500 }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("post create 500 is not re-run by the in-step retry", async () => {
    const fetchMock = stubMediaCreate(() => new Response("internal", { status: 500 }));

    await expect(
      withTransientRetries(() => googleBusinessProfileClient.publishVideo(makeContext()), { sleep: async () => {} }),
    ).rejects.toMatchObject({ code: "PUBLISH_UNCONFIRMED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a connection dropped after the request was sent -> PUBLISH_UNCONFIRMED", async () => {
    stubMediaCreate(() => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    });

    expect((await failure(googleBusinessProfileClient.publishVideo(makeContext())))?.code).toBe(
      "PUBLISH_UNCONFIRMED",
    );
  });

  it("a timeout -> PUBLISH_UNCONFIRMED", async () => {
    stubMediaCreate(() => {
      throw Object.assign(new Error("Request timed out after 30000ms"), { code: "FETCH_TIMEOUT" });
    });

    expect((await failure(googleBusinessProfileClient.publishVideo(makeContext())))?.code).toBe(
      "PUBLISH_UNCONFIRMED",
    );
  });

  it("a connection that was never made is rethrown unchanged (provably not sent)", async () => {
    const neverConnected = new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    stubMediaCreate(() => {
      throw neverConnected;
    });

    expect(await failure(googleBusinessProfileClient.publishVideo(makeContext()))).toBe(neverConnected);
  });

  // Final review F4 (I2): a 2xx media create means the item may exist, so a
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
  ] as const)("a 2xx post create with %s -> PUBLISH_UNCONFIRMED, requested once", async (_name, make) => {
    const fetchMock = stubMediaCreate(make);

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 2026-11-02 scale audit (jobs): the media create answered 2xx ("created")
  // but the parsed body has no resource `name`: PUBLISH_UNCONFIRMED, not a
  // success with a null externalPostId.
  it.each([
    ["{}", "{}"],
    ["an empty name", JSON.stringify({ name: "" })],
    ["a numeric name", JSON.stringify({ name: 3 })],
    ["a JSON null body", "null"],
  ])("a 2xx post create with %s -> PUBLISH_UNCONFIRMED, requested once", async (_name, body) => {
    const fetchMock = stubMediaCreate(() => new Response(body, { status: 200 }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a 429 is still RATE_LIMITED and a 403 still GBP_CREATE_POST_FAILED", async () => {
    stubMediaCreate(() => new Response("", { status: 429 }));
    expect((await failure(googleBusinessProfileClient.publishVideo(makeContext())))?.code).toBe("RATE_LIMITED");

    stubMediaCreate(() => new Response("denied", { status: 403 }));
    expect((await failure(googleBusinessProfileClient.publishVideo(makeContext())))?.code).toBe(
      "GBP_CREATE_POST_FAILED",
    );
  });
});

// 2026-11-01 scale audit (step budget, Task 7): every GBP request - the token
// refresh, the store-code lookups and the media create - ends by the step
// deadline, and none is started with under 5 s left.
describe("googleBusinessProfileClient.publishVideo — step deadline", () => {
  const MEDIA_URL_FRAGMENT = "mybusiness.googleapis.com/v4/accounts/111/locations/999/localPosts";
  const TOKEN_URL_FRAGMENT = "oauth2.googleapis.com/token";
  const ACCOUNTS_URL_FRAGMENT = "mybusinessaccountmanagement.googleapis.com/v1/accounts";
  const LOCATIONS_URL_FRAGMENT = "mybusinessbusinessinformation.googleapis.com";
  // Any media create (the matching account differs per test).
  const ANY_MEDIA_URL_FRAGMENT = "mybusiness.googleapis.com/v4/";

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const tokenOk = () => json({ access_token: "fresh-token", expires_in: 3600, token_type: "Bearer" });
  const mediaOk = () => json({ name: "accounts/111/locations/999/localPosts/p1" });
  const noLocations = () => json({ locations: [] });
  const matchingLocation = () => json({ locations: [{ name: "locations/999", storeCode: "STORE-1" }] });
  const accountsList = (count: number) =>
    json({ accounts: Array.from({ length: count }, (_, i) => ({ name: `accounts/${111 + i}` })) });

  /** The default context, with the connection's expiry / location overridden. */
  function ctx(
    overrides: { deadline?: number; expired?: boolean; locationName?: string } = {},
  ): PublishContext {
    const base = makeContext();
    return {
      ...base,
      deadline: overrides.deadline,
      socialConnection: {
        ...base.socialConnection,
        expiresAt: overrides.expired ? new Date("2020-01-01T00:00:00Z") : null,
        // R115-G: its Google account is known, so a refresh makes no tokeninfo call.
        metadata: withGoogleAccountId({ locationName: overrides.locationName ?? "accounts/111/locations/999" }, "g-1", "refresh-token"),
      } as SocialConnection,
    };
  }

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
  function stubRoutes(routes: Record<string, Route>) {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      const route = Object.entries(routes).find(([fragment]) => url.includes(fragment));
      if (!route) throw new Error(`Unexpected fetch in test: ${url}`);
      return route[1](init);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    updateMock.mockReset();
    updateMock.mockImplementation((args: { data: Record<string, unknown> }) =>
      // The persisted row keeps the connection's metadata (the store code the refresh test publishes with).
      Promise.resolve({ ...makeContext().socialConnection, metadata: { locationName: "STORE-1" }, ...args.data }),
    );
    vi.stubEnv("GOOGLE_GBP_CLIENT_ID", "test-client-id");
    vi.stubEnv("GOOGLE_GBP_CLIENT_SECRET", "test-client-secret");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses to start once the step budget is spent (no request at all)", async () => {
    const fetchMock = stubRoutes({ [MEDIA_URL_FRAGMENT]: async () => mediaOk() });

    const error = await failure(
      googleBusinessProfileClient.publishVideo(ctx({ deadline: Date.now() + MIN_REQUEST_WINDOW_MS - 1 })),
    );

    expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to refresh an expired token with under 5 s left (no token request)", async () => {
    const fetchMock = stubRoutes({ [TOKEN_URL_FRAGMENT]: async () => tokenOk() });

    const error = await failure(
      googleBusinessProfileClient.publishVideo(
        ctx({ expired: true, deadline: Date.now() + MIN_REQUEST_WINDOW_MS - 1 }),
      ),
    );

    expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("clamps the token refresh, both store-code lookups and the media create to the time left (each <= 12 s)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const fetchMock = stubRoutes({
      [TOKEN_URL_FRAGMENT]: async () => tokenOk(),
      [ACCOUNTS_URL_FRAGMENT]: async () => accountsList(1),
      [LOCATIONS_URL_FRAGMENT]: async () => matchingLocation(),
      [MEDIA_URL_FRAGMENT]: async () => mediaOk(),
    });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    await expect(
      googleBusinessProfileClient.publishVideo(
        ctx({ expired: true, locationName: "STORE-1", deadline: NOW + 12_000 }),
      ),
    ).resolves.toEqual({ externalPostId: "accounts/111/locations/999/localPosts/p1" });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const timeouts = setTimeoutSpy.mock.calls.map((c) => c[1] as number);
    // token refresh, accounts list, location lookup, media create
    expect(timeouts).toHaveLength(4);
    for (const timeout of timeouts) {
      expect(timeout).toBeLessThanOrEqual(12_000);
      expect(timeout).toBeGreaterThanOrEqual(MIN_REQUEST_WINDOW_MS);
    }
  });

  it("worst case: slow store-code lookups across many accounts still settle by the step deadline", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const deadline = start + PUBLISH_STEP_BUDGET_MS;
    const fetchMock = stubRoutes({
      [ACCOUNTS_URL_FRAGMENT]: async () => accountsList(12),
      [LOCATIONS_URL_FRAGMENT]: slow(29_000, noLocations),
      [ANY_MEDIA_URL_FRAGMENT]: async () => mediaOk(),
    });

    let settledAt = 0;
    const promise = failure(
      googleBusinessProfileClient.publishVideo(ctx({ locationName: "STORE-1", deadline })),
    ).then((e) => {
      settledAt = Date.now();
      return e;
    });
    await vi.advanceTimersByTimeAsync(500_000);
    const error = await promise;

    // 12 lookups x 29 s = 348 s unbounded; the 8th was cut off at the deadline.
    expect(error?.code).toBe("FETCH_TIMEOUT");
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes(ANY_MEDIA_URL_FRAGMENT))).toHaveLength(0);
    expect(settledAt).toBeLessThanOrEqual(deadline);
    expect(settledAt - start).toBeLessThan(240_000);
  });

  it("worst case: slow lookups and a hung media create still settle by the step deadline", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const deadline = start + PUBLISH_STEP_BUDGET_MS;
    let lookups = 0;
    const fetchMock = stubRoutes({
      [ACCOUNTS_URL_FRAGMENT]: async () => accountsList(7),
      // The last of 7 accounts holds the store code: 7 x 29 s = 203 s.
      [LOCATIONS_URL_FRAGMENT]: (init) => slow(29_000, ++lookups === 7 ? matchingLocation : noLocations)(init),
      [ANY_MEDIA_URL_FRAGMENT]: hang,
    });

    let settledAt = 0;
    const promise = failure(
      googleBusinessProfileClient.publishVideo(ctx({ locationName: "STORE-1", deadline })),
    ).then((e) => {
      settledAt = Date.now();
      return e;
    });
    await vi.advanceTimersByTimeAsync(500_000);
    const error = await promise;

    // The media create got the 22 s left (not its 30 s default).
    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes(ANY_MEDIA_URL_FRAGMENT))).toHaveLength(1);
    expect(settledAt).toBeLessThanOrEqual(deadline);
    expect(settledAt - start).toBeLessThan(240_000);
  });
});

// 2026-11-01 scale audit (jobs, token refresh): every GBP refresh goes through
// refreshConnectionToken (connectionRefresh.ts), which serializes it per
// connection and hands back the stored row when another process refreshed first.
describe("googleBusinessProfileClient — serialized token refresh", () => {
  const MEDIA_URL = "mybusiness.googleapis.com/v4/accounts/111/locations/999/localPosts";

  function expiredContext(deadline?: number): PublishContext {
    const base = makeContext();
    return {
      ...base,
      deadline,
      socialConnection: { ...base.socialConnection, expiresAt: new Date("2020-01-01T00:00:00Z") },
    } as PublishContext;
  }

  beforeEach(() => {
    refreshConnectionTokenMock.mockClear();
    updateMock.mockReset();
    vi.stubEnv("GOOGLE_GBP_CLIENT_ID", "test-client-id");
    vi.stubEnv("GOOGLE_GBP_CLIENT_SECRET", "test-client-secret");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("publishVideo routes an expired token's refresh through refreshConnectionToken with the snapshot and the step deadline", async () => {
    const fetchMock = vi.fn<typeof fetch>((input) => {
      if (String(input).includes(MEDIA_URL)) {
        return Promise.resolve(new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" })));
      }
      throw new Error(`Unexpected fetch in test: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    // Another process refreshed first: the lock hands back its row, no token request is made.
    refreshConnectionTokenMock.mockResolvedValueOnce({
      ...makeContext().socialConnection,
      accessToken: "winner-access-token",
    });
    const deadline = Date.now() + 60_000;
    const ctx = expiredContext(deadline);

    await googleBusinessProfileClient.publishVideo(ctx);

    expect(refreshConnectionTokenMock).toHaveBeenCalledTimes(1);
    expect(refreshConnectionTokenMock.mock.calls[0][0]).toBe(ctx.socialConnection);
    expect(refreshConnectionTokenMock.mock.calls[0][2]).toEqual({ deadline });
    expect(updateMock).not.toHaveBeenCalled();
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer winner-access-token");
  });

  it("publishVideo does not take the lock for a token that is still fresh", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" }))),
      ),
    );

    await googleBusinessProfileClient.publishVideo(makeContext());

    expect(refreshConnectionTokenMock).not.toHaveBeenCalled();
  });

  // R22 platform-clients L1: as LinkedIn, TikTok and Pinterest, a token in its
  // last 5 minutes is refreshed first, so a slow store-code lookup never sends a dead one.
  const expiringIn = (ms: number): PublishContext => {
    const base = makeContext();
    return { ...base, socialConnection: { ...base.socialConnection, expiresAt: new Date(Date.now() + ms) } } as PublishContext;
  };
  const posted = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() =>
        Promise.resolve(new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" }))),
      ),
    );

  it("publishVideo refreshes a token with 4 minutes left, through the lock", async () => {
    posted();
    refreshConnectionTokenMock.mockResolvedValueOnce({ ...makeContext().socialConnection, accessToken: "fresh" });
    const ctx = expiringIn(4 * 60_000);

    await googleBusinessProfileClient.publishVideo(ctx);

    expect(refreshConnectionTokenMock).toHaveBeenCalledTimes(1);
    expect(refreshConnectionTokenMock.mock.calls[0][0]).toBe(ctx.socialConnection);
  });

  it("publishText refreshes a token with 4 minutes left, through the lock", async () => {
    workspaceFindUniqueMock.mockImplementation(async () => null);
    posted();
    refreshConnectionTokenMock.mockResolvedValueOnce({ ...makeContext().socialConnection, accessToken: "fresh" });
    const { mediaItem: _m, mediaItems: _ms, ...rest } = expiringIn(4 * 60_000);
    void _m;
    void _ms;

    await googleBusinessProfileClient.publishText!({ ...rest, caption: "Open today", baseCaption: "Open today" });

    expect(refreshConnectionTokenMock).toHaveBeenCalledTimes(1);
  });

  it("leaves a token with 10 minutes left alone", async () => {
    posted();

    await googleBusinessProfileClient.publishVideo(expiringIn(10 * 60_000));

    expect(refreshConnectionTokenMock).not.toHaveBeenCalled();
  });

  // Lead review (R23): a token still valid serves the post when the early
  // refresh fails. Only an expired one fails.
  it("a failed refresh of a token with 4 minutes left posts with the stored token", async () => {
    posted();
    refreshConnectionTokenMock.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY" }));
    const ctx = expiringIn(4 * 60_000);

    await googleBusinessProfileClient.publishVideo(ctx);

    const calls = vi.mocked(fetch).mock.calls;
    const last = calls[calls.length - 1][1] as RequestInit;
    expect((last.headers as Record<string, string>).Authorization).toBe(`Bearer ${ctx.socialConnection.accessToken}`);
  });

  it("a failed refresh of an expired token fails as today", async () => {
    posted();
    const failure = Object.assign(new Error("Reconnect Google"), { code: "RECONNECT_REQUIRED" });
    refreshConnectionTokenMock.mockRejectedValueOnce(failure);

    await expect(googleBusinessProfileClient.publishVideo(expiringIn(-60_000))).rejects.toBe(failure);
  });

  it("refreshToken (the health sweep's hook) forwards its deadline to the Google refresh", async () => {
    updateMock.mockImplementation((args: { data: Record<string, unknown> }) =>
      Promise.resolve({ ...makeContext().socialConnection, ...args.data }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response(JSON.stringify({ access_token: "swept", expires_in: 3600, token_type: "Bearer" })),
        ),
      ),
    );
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    // R115-G: its Google account is known, so the refresh makes no tokeninfo call.
    const known = { ...makeContext().socialConnection, metadata: withGoogleAccountId({ locationName: "accounts/111/locations/999" }, "g-1", "refresh-token") };
    await googleBusinessProfileClient.refreshToken!(known as SocialConnection, {
      deadline: Date.now() + 8_000,
    });

    const timeouts = setTimeoutSpy.mock.calls.map((c) => c[1] as number);
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toBeLessThanOrEqual(8_000);
    setTimeoutSpy.mockRestore();
  });
});

// 2026-11-10: a Google post can carry a button, or be an event or an offer, in
// the shapes Google's LocalPost reference gives (CallToAction, LocalPostEvent
// with a TimeInterval schedule, LocalPostOffer).
describe("buildLocalPostBody — post options", () => {
  const PHOTO = "https://blob.example.com/photo.jpg";
  const TODAY = {
    languageCode: "en-US",
    topicType: "STANDARD",
    summary: "hello",
    media: [{ mediaFormat: "PHOTO", sourceUrl: PHOTO }],
  };
  const date = (year: number, month: number, day: number) => ({ year, month, day });
  const time = (hours: number, minutes: number) => ({ hours, minutes, seconds: 0, nanos: 0 });

  it("with no options gives today's body exactly", () => {
    expect(buildLocalPostBody("hello", PHOTO)).toEqual(TODAY);
    expect(buildLocalPostBody("hello", PHOTO, undefined)).toEqual(TODAY);
  });

  it("an update with no button is today's body", () => {
    expect(buildLocalPostBody("hello", PHOTO, { postType: "update" })).toEqual(TODAY);
  });

  it.each(["BOOK", "ORDER", "SHOP", "LEARN_MORE", "SIGN_UP"] as const)(
    "an update with a %s button carries it with its link",
    (type) => {
      expect(
        buildLocalPostBody("hello", PHOTO, { postType: "update", button: { type, url: "https://e.com/x" } }),
      ).toEqual({ ...TODAY, callToAction: { actionType: type, url: "https://e.com/x" } });
    },
  );

  it("a CALL button has no url", () => {
    expect(buildLocalPostBody("hello", PHOTO, { postType: "update", button: { type: "CALL" } })).toEqual({
      ...TODAY,
      callToAction: { actionType: "CALL" },
    });
  });

  it("an event with times", () => {
    expect(
      buildLocalPostBody("hello", PHOTO, {
        postType: "event",
        event: {
          title: "Full moon paddle",
          startDate: "2026-11-20",
          endDate: "2026-11-21",
          startTime: "18:30",
          endTime: "09:05",
        },
        button: { type: "SIGN_UP", url: "https://e.com/s" },
      }),
    ).toEqual({
      ...TODAY,
      topicType: "EVENT",
      event: {
        title: "Full moon paddle",
        schedule: {
          startDate: date(2026, 11, 20),
          startTime: time(18, 30),
          endDate: date(2026, 11, 21),
          endTime: time(9, 5),
        },
      },
      callToAction: { actionType: "SIGN_UP", url: "https://e.com/s" },
    });
  });

  it("an event without times runs all day (Google needs every TimeInterval field)", () => {
    const body = buildLocalPostBody("hello", PHOTO, {
      postType: "event",
      event: { title: "Open day", startDate: "2026-12-01", endDate: "2026-12-01" },
    });
    expect(body.event).toEqual({
      title: "Open day",
      schedule: {
        startDate: date(2026, 12, 1),
        startTime: time(0, 0),
        endDate: date(2026, 12, 1),
        endTime: time(23, 59),
      },
    });
    expect(body).not.toHaveProperty("callToAction");
  });

  it("an offer: title and whole days in event, the rest in offer, never a button", () => {
    expect(
      buildLocalPostBody("hello", PHOTO, {
        postType: "offer",
        offer: {
          title: "20% off lessons",
          startDate: "2026-11-20",
          endDate: "2026-11-30",
          couponCode: "SURF20",
          redeemUrl: "https://e.com/r",
          terms: "One per customer.",
        },
        // Not accepted by the validator; ignored here too, as Google does.
        button: { type: "BOOK", url: "https://e.com/b" },
      }),
    ).toEqual({
      ...TODAY,
      topicType: "OFFER",
      event: {
        title: "20% off lessons",
        schedule: {
          startDate: date(2026, 11, 20),
          startTime: time(0, 0),
          endDate: date(2026, 11, 30),
          endTime: time(23, 59),
        },
      },
      offer: { couponCode: "SURF20", redeemOnlineUrl: "https://e.com/r", termsConditions: "One per customer." },
    });
  });

  it("an offer with no optional fields sends no empty offer object", () => {
    const body = buildLocalPostBody("hello", PHOTO, {
      postType: "offer",
      offer: { title: "Deal", startDate: "2026-11-20", endDate: "2026-11-20" },
    });
    expect(body.topicType).toBe("OFFER");
    expect(body).not.toHaveProperty("offer");
  });
});

describe("googleBusinessProfileClient.publishVideo — post options and the workspace default", () => {
  function stubOk() {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" }))),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const sentBody = (fetchMock: ReturnType<typeof stubOk>) =>
    JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;

  beforeEach(() => {
    workspaceFindUniqueMock.mockClear();
  });

  it("sends the post's own options", async () => {
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo({
      ...makeContext(),
      googleBusinessProfileMetadata: { postType: "update", button: { type: "CALL" } },
    });
    expect(sentBody(fetchMock).callToAction).toEqual({ actionType: "CALL" });
    // The post chose for itself: the workspace default is not read.
    expect(workspaceFindUniqueMock).not.toHaveBeenCalled();
  });

  it("gives a post with no options the workspace's default button", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({ googleButtonType: "BOOK", googleButtonUrl: "https://e.com/book" });
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo(makeContext());
    expect(workspaceFindUniqueMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      select: { googleButtonType: true, googleButtonUrl: true, companyWebsite: true, trackWebsiteLinks: true },
    });
    expect(sentBody(fetchMock)).toEqual({
      languageCode: "en-US",
      topicType: "STANDARD",
      summary: "hello",
      media: [{ mediaFormat: "PHOTO", sourceUrl: "https://blob.example.com/photo.jpg" }],
      callToAction: { actionType: "BOOK", url: "https://e.com/book" },
    });
  });

  it("when reading the workspace default fails, sends nothing to Google and throws for the publish code", async () => {
    const dbError = new Error("Timed out fetching a new connection from the pool");
    workspaceFindUniqueMock.mockRejectedValueOnce(dbError);
    const fetchMock = stubOk();

    await expect(googleBusinessProfileClient.publishVideo(makeContext())).rejects.toBe(dbError);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not add the default when the user chose No button", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({ googleButtonType: "BOOK", googleButtonUrl: "https://e.com/book" });
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo({
      ...makeContext(),
      googleBusinessProfileMetadata: { postType: "update" },
    });
    expect(sentBody(fetchMock)).not.toHaveProperty("callToAction");
  });

  it("a video ignores the options and the default (it goes to the gallery, not a post)", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({ googleButtonType: "BOOK", googleButtonUrl: "https://e.com/book" });
    // 2 Dec 2026: storage, startUpload and the byte upload come before the media create.
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = String(input);
      if (url.startsWith("https://blob.example.com/")) return Promise.resolve(new Response(new Uint8Array(16)));
      if (url.endsWith("/media:startUpload")) return Promise.resolve(Response.json({ resourceName: "ref-1" }));
      return Promise.resolve(Response.json({ name: "accounts/111/locations/999/media/v1" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const base = makeContext();
    await googleBusinessProfileClient.publishVideo({
      ...base,
      mediaItem: { ...base.mediaItem, mimeType: "video/mp4", storageLocation: "https://blob.example.com/clip.mp4" },
      googleBusinessProfileMetadata: {
        postType: "event",
        event: { title: "x", startDate: "2026-11-20", endDate: "2026-11-20" },
        button: { type: "CALL" },
      },
    });
    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)![1]?.body))).toEqual({
      mediaFormat: "VIDEO",
      locationAssociation: { category: "ADDITIONAL" },
      dataRef: { resourceName: "ref-1" },
    });
    expect(workspaceFindUniqueMock).not.toHaveBeenCalled();
    workspaceFindUniqueMock.mockReset();
    workspaceFindUniqueMock.mockImplementation(async () => null);
  });
});

// 20: tracking tags. The button is tagged as a Google visit only when it links
// to the workspace website's own site and the setting is on.
describe("googleBusinessProfileClient.publishVideo — tracking tags on the button", () => {
  const TAGS = "utm_source=google&utm_medium=social&utm_campaign=vibesocials";
  function stubOk() {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/p1" }))),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const sentButton = (fetchMock: ReturnType<typeof stubOk>) =>
    (JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>).callToAction;
  const ownButton = (url: string) => ({
    ...makeContext(),
    googleBusinessProfileMetadata: { postType: "update" as const, button: { type: "BOOK" as const, url } },
  });

  afterEach(() => {
    workspaceFindUniqueMock.mockReset();
    workspaceFindUniqueMock.mockImplementation(async () => null);
  });

  it("tags the post's own button when it links to the workspace website", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({ companyWebsite: "vibesurfschool.com", trackWebsiteLinks: true });
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo(ownButton("https://www.vibesurfschool.com/book"));
    expect(sentButton(fetchMock)).toEqual({
      actionType: "BOOK",
      url: `https://www.vibesurfschool.com/book?${TAGS}`,
    });
  });

  it("tags the workspace's default button the same way", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({
      googleButtonType: "LEARN_MORE",
      googleButtonUrl: "https://vibesurfschool.com",
      companyWebsite: "vibesurfschool.com",
      trackWebsiteLinks: true,
    });
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo(makeContext());
    expect(sentButton(fetchMock)).toEqual({ actionType: "LEARN_MORE", url: `https://vibesurfschool.com/?${TAGS}` });
  });

  it("leaves a button on another site alone", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({ companyWebsite: "vibesurfschool.com", trackWebsiteLinks: true });
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo(ownButton("https://booking.example.org/vibe"));
    expect(sentButton(fetchMock)).toEqual({ actionType: "BOOK", url: "https://booking.example.org/vibe" });
  });

  // Fix round 1: the read is only for the tags, so a failed read counts as
  // "setting off" for a post with its own button and never stops the publish.
  it("sends the post's own button unchanged when the workspace read fails", async () => {
    workspaceFindUniqueMock.mockRejectedValueOnce(new Error("Timed out fetching a new connection from the pool"));
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo(ownButton("https://vibesurfschool.com/book"));
    expect(sentButton(fetchMock)).toEqual({ actionType: "BOOK", url: "https://vibesurfschool.com/book" });
  });

  it("with the setting off sends the button as today", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({ companyWebsite: "vibesurfschool.com", trackWebsiteLinks: false });
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo(ownButton("https://vibesurfschool.com/book"));
    expect(sentButton(fetchMock)).toEqual({ actionType: "BOOK", url: "https://vibesurfschool.com/book" });
  });

  it("with the setting off sends the default button as today", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({
      googleButtonType: "BOOK",
      googleButtonUrl: "https://vibesurfschool.com/book",
      companyWebsite: "vibesurfschool.com",
      trackWebsiteLinks: false,
    });
    const fetchMock = stubOk();
    await googleBusinessProfileClient.publishVideo(makeContext());
    expect(sentButton(fetchMock)).toEqual({ actionType: "BOOK", url: "https://vibesurfschool.com/book" });
  });
});

describe("googleBusinessProfileClient.publishText - a post without a photo", () => {
  function textCtx(extra: Record<string, unknown> = {}) {
    const { mediaItem: _m, mediaItems: _ms, ...rest } = makeContext();
    void _m;
    void _ms;
    return { ...rest, caption: "Lessons cancelled today", baseCaption: "Lessons cancelled today", ...extra };
  }
  const created = () =>
    new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/t1" }), { status: 200 });
  const bodyOf = (fetchMock: ReturnType<typeof stubMediaCreate>) =>
    JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;

  beforeEach(() => {
    workspaceFindUniqueMock.mockReset();
    workspaceFindUniqueMock.mockImplementation(async () => null);
  });

  it("creates a standard local post with the summary and no media, and nothing else", async () => {
    const fetchMock = stubMediaCreate(created);

    await expect(googleBusinessProfileClient.publishText!(textCtx())).resolves.toEqual({
      externalPostId: "accounts/111/locations/999/localPosts/t1",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://mybusiness.googleapis.com/v4/accounts/111/locations/999/localPosts",
    );
    expect(bodyOf(fetchMock)).toEqual({ languageCode: "en-US", topicType: "STANDARD", summary: "Lessons cancelled today" });
  });

  it("applies the workspace's default button when the post has no options", async () => {
    workspaceFindUniqueMock.mockResolvedValueOnce({ googleButtonType: "BOOK", googleButtonUrl: "https://e.com/book" });
    const fetchMock = stubMediaCreate(created);

    await googleBusinessProfileClient.publishText!(textCtx());

    expect(bodyOf(fetchMock)).toEqual({
      languageCode: "en-US",
      topicType: "STANDARD",
      summary: "Lessons cancelled today",
      callToAction: { actionType: "BOOK", url: "https://e.com/book" },
    });
  });

  it("sends the post's own button, offer and event as for a photo post", async () => {
    const offer = {
      postType: "offer" as const,
      offer: { title: "Half price", startDate: "2026-12-01", endDate: "2026-12-07", couponCode: "WIND" },
    };
    let fetchMock = stubMediaCreate(created);
    await googleBusinessProfileClient.publishText!(textCtx({ googleBusinessProfileMetadata: offer }));
    expect(bodyOf(fetchMock)).toEqual(buildLocalPostBody("Lessons cancelled today", null, offer));
    expect(bodyOf(fetchMock)).toMatchObject({ topicType: "OFFER", offer: { couponCode: "WIND" } });
    expect(bodyOf(fetchMock)).not.toHaveProperty("media");

    const event = {
      postType: "event" as const,
      button: { type: "CALL" as const },
      event: { title: "Beach day", startDate: "2026-12-01", endDate: "2026-12-01", startTime: "09:00" },
    };
    vi.unstubAllGlobals();
    fetchMock = stubMediaCreate(created);
    await googleBusinessProfileClient.publishText!(textCtx({ googleBusinessProfileMetadata: event }));
    expect(bodyOf(fetchMock)).toMatchObject({ topicType: "EVENT", callToAction: { actionType: "CALL" } });
    expect(bodyOf(fetchMock)).not.toHaveProperty("media");
  });

  it.each([
    ["a 503", () => new Response("down", { status: 503 })],
    ["a 200 without a name", () => new Response("{}", { status: 200 })],
  ] as const)("a lost answer (%s) is PUBLISH_UNCONFIRMED, requested once", async (_name, answer) => {
    const fetchMock = stubMediaCreate(answer);

    const error = await failure(googleBusinessProfileClient.publishText!(textCtx()));

    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a post Google rejects under its content policy fails with the sentence", async () => {
    stubMediaCreate(
      () => new Response(JSON.stringify({ name: "accounts/111/locations/999/localPosts/t1", state: "REJECTED" }), { status: 200 }),
    );
    expect((await failure(googleBusinessProfileClient.publishText!(textCtx())))?.code).toBe("GBP_POST_REJECTED");
  });

  // R23 platform-clients L2: Google's 400 on a text-only post names what to
  // check (no photo clause); code and status stay, so retrying is unchanged.
  it("a 400 says to check the caption, the button link and any event or offer details", async () => {
    stubMediaCreate(() => new Response(JSON.stringify({ error: { status: "INVALID_ARGUMENT" } }), { status: 400 }));

    const error = (await failure(googleBusinessProfileClient.publishText!(textCtx()))) as
      | (Error & { code?: string; status?: number })
      | undefined;

    expect(error?.code).toBe("GBP_CREATE_POST_FAILED");
    expect(error?.status).toBe(400);
    expect(error?.message).toBe(
      "Google did not accept this post, so nothing was posted. Check the caption, the button link and any event or offer details.",
    );
    expect(error?.message).not.toMatch(/photo/i);
  });

  it("a 403 on a text-only post: the access sentence, not the caption", async () => {
    stubMediaCreate(() => new Response("denied", { status: 403 }));

    const error = await failure(googleBusinessProfileClient.publishText!(textCtx()));

    expect(error?.code).toBe("GBP_CREATE_POST_FAILED");
    expect(error?.message).toBe(GBP_ACCESS_REFUSED);
    expect(error?.message).not.toContain("Check the caption");
  });

  // R38 platform-clients L1: the same rule as the photo post.
  it("a 403 on a text-only post whose body can't be read: the try-later text, status kept", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubMediaCreate(() => bodyBreaksOff(403));

    const error = await failure(googleBusinessProfileClient.publishText!(textCtx()));

    expect(error).toMatchObject({ code: "GBP_CREATE_POST_FAILED", status: 403 });
    expect(error?.message).toBe(
      "Google Business Profile isn't answering for Vibe Socials right now, so nothing was posted. Try again later.",
    );
  });

  it("a text post does not go to the gallery", () => {
    expect(buildLocalPostBody("hi", null)).toEqual({ languageCode: "en-US", topicType: "STANDARD", summary: "hi" });
  });
});

// R6 third review: a reconnect with another Google account clears the location
// until the owner chooses one; a post due meanwhile fails with the sentence
// that says to set it, and nothing is sent to Google.
describe("googleBusinessProfileClient: no location chosen", () => {
  it("a scheduled post fails with the existing choose-a-location sentence", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const context = makeContext();
    context.socialConnection = { ...context.socialConnection, metadata: { locationName: null, locationTitle: null } } as SocialConnection;

    const error = await failure(googleBusinessProfileClient.publishVideo(context));

    expect(error?.code).toBe("GBP_NO_LOCATION_NAME");
    expect(error?.message).toBe("Google Business Profile location is not configured. Choose the Business Profile location in Settings, then retry.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// R25 platform-clients L2: Google answering 401 to the post flags the row,
// guarded by the token that call sent, so Settings shows Reconnect.
describe("googleBusinessProfileClient: a token Google refuses flags the row", () => {
  const SNAPSHOT = { id: "conn-gbp", accessToken: "access-token", refreshToken: "refresh-token" };
  const textCtx = () => {
    const { mediaItem: _m, ...ctx } = makeContext();
    void _m;
    return ctx as unknown as Parameters<NonNullable<typeof googleBusinessProfileClient.publishText>>[0];
  };

  beforeEach(() => {
    flagRejectedTokenMock.mockReset();
    flagRejectedTokenMock.mockResolvedValue("flagged");
  });

  it.each([
    ["a photo post", () => googleBusinessProfileClient.publishVideo(makeContext())],
    ["a text post", () => googleBusinessProfileClient.publishText!(textCtx())],
  ])("a 401 on %s flags the row and reads Reconnect", async (_label, publish) => {
    stubMediaCreate(() => new Response("{}", { status: 401 }));

    const error = await failure(publish());

    expect(flagRejectedTokenMock).toHaveBeenCalledWith(SNAPSHOT, "GBP_RECONNECT_REQUIRED");
    expect(error?.code).toBe("GBP_RECONNECT_REQUIRED");
    expect(publishErrorMessage("google_business_profile", error!)).toMatch(/^Reconnect Google Business Profile in Settings/);
  });

  // R25 (lead follow-up): the store-code lookup's 401 flags the row too.
  it("a 401 while the saved store code is looked up flags the row and reads Reconnect", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    const ctx = makeContext();
    (ctx.socialConnection as { metadata: unknown }).metadata = { locationName: "STORE-1" };

    const error = await failure(googleBusinessProfileClient.publishVideo(ctx));

    expect(flagRejectedTokenMock).toHaveBeenCalledWith(SNAPSHOT, "GOOGLE_API_TOKEN_REJECTED");
    expect(publishErrorMessage("google_business_profile", error!)).toMatch(/^Reconnect Google Business Profile in Settings/);
  });

  // R26 platform-clients L1: the early refresh failed and the stored token ran
  // out before the store-code lookup reached Google: one refresh, one retry,
  // and the post goes out with the new token.
  it("a 401 in the store-code lookup on a token that ran out on the way: refreshed once, retried, posted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx = makeContext();
    ctx.socialConnection = {
      ...ctx.socialConnection,
      expiresAt: new Date(Date.now() + 60 * 1000),
      metadata: { locationName: "STORE-1" },
    } as SocialConnection;
    refreshConnectionTokenMock
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY" }))
      .mockResolvedValueOnce({ ...ctx.socialConnection, accessToken: "fresh", expiresAt: new Date(Date.now() + 3_600_000) });
    const auth: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const bearer = new Headers(init?.headers).get("Authorization");
        auth.push(bearer);
        if (bearer === "Bearer access-token") {
          vi.setSystemTime(Date.now() + 2 * 60 * 1000);
          return new Response("{}", { status: 401 });
        }
        if (url.endsWith("/v1/accounts") || url.includes("/v1/accounts?")) return Response.json({ accounts: [{ name: "accounts/111" }] });
        if (url.includes("/accounts/111/locations?")) return Response.json({ locations: [{ name: "locations/999", storeCode: "STORE-1" }] });
        if (url.includes("/localPosts")) return Response.json({ name: "accounts/111/locations/999/localPosts/p1" });
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );

    await expect(googleBusinessProfileClient.publishVideo(ctx)).resolves.toEqual({
      externalPostId: "accounts/111/locations/999/localPosts/p1",
    });
    expect(auth[0]).toBe("Bearer access-token");
    expect(auth.slice(1).every((value) => value === "Bearer fresh")).toBe(true);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  it("tokens that changed meanwhile: nothing flagged, a retryable failure", async () => {
    flagRejectedTokenMock.mockResolvedValue("superseded");
    stubMediaCreate(() => new Response("{}", { status: 401 }));

    expect((await failure(googleBusinessProfileClient.publishVideo(makeContext())))?.code).toBe("CONNECTION_TOKEN_CHANGED");
  });

  it.each([429, 503])("a %i flags nothing", async (status) => {
    stubMediaCreate(() => new Response("{}", { status }));

    expect(await failure(googleBusinessProfileClient.publishVideo(makeContext()))).not.toBeNull();
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });
});

// R26 lead follow-up: the sign-in is on the Google Business Profile card in Settings.
const GBP_ACCESS_REFUSED =
  "Google refused this post, so nothing was posted: the connected Google account may no longer manage this Business Profile listing. Sign in to Google again on the Google Business Profile card in Settings, with the account that manages this listing, then retry.";

// R26 platform-clients L4: a 403 is access (the account no longer manages the
// listing), not the post breaking Google's rules. Quota and our own API setup stay as they were.
describe("googleBusinessProfileClient: a 403 on a post", () => {
  const googleError = (reason: string) =>
    new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason }] } }), { status: 403 });

  it("without a quota reason: the access sentence, code and status kept, and the member's wording", async () => {
    stubMediaCreate(() => googleError("PERMISSION_DENIED"));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error).toMatchObject({ code: "GBP_CREATE_POST_FAILED", status: 403 });
    expect(publishErrorMessage("google_business_profile", error!)).toBe(GBP_ACCESS_REFUSED);
    expect(publishErrorMessage("google_business_profile", error!)).not.toMatch(/rules/);
    expect(sentenceForRecipient(GBP_ACCESS_REFUSED, "google_business_profile", "member")).toBe(
      "Google refused this post, so nothing was posted: the connected Google account may no longer manage this Business Profile listing. The workspace owner can sign in to Google again with the account that manages this listing; then retry.",
    );
  });

  // R38 platform-clients L1: a post's 403 whose body broke off says nothing
  // about access, so it follows the connect rule (googlePublish403 with the
  // unreadable flag): still a failed post, nothing flagged, the try-later text.
  it("a 403 whose body can't be read: failed, the try-later text, nothing flagged", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    flagRejectedTokenMock.mockReset();
    stubMediaCreate(() => bodyBreaksOff(403));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error).toMatchObject({ code: "GBP_CREATE_POST_FAILED", status: 403 });
    expect(publishErrorMessage("google_business_profile", error!)).toBe(
      "Google Business Profile isn't answering for Vibe Socials right now, so nothing was posted. Try again later.",
    );
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  // R26 lead review: one 403 rule for both Google clients. Our own API setup or
  // quota is no refusal of the post: try later, and it is logged.
  it.each(["QUOTA_EXCEEDED", "SERVICE_DISABLED", "rateLimitExceeded"])(
    "a %s 403: try later (our setup), logged, code and status kept",
    async (reason) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      stubMediaCreate(() => googleError(reason));

      const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

      expect(error).toMatchObject({ code: "GBP_CREATE_POST_FAILED", status: 403 });
      expect(publishErrorMessage("google_business_profile", error!)).toBe(
        "Google Business Profile isn't answering for Vibe Socials right now, so nothing was posted. Try again later.",
      );
      expect(warn).toHaveBeenCalledWith(
        "[Google] publish refused by our own API setup or quota",
        expect.objectContaining({ platform: "google_business_profile", status: 403 }),
      );
    },
  );
});

// R27 platform-clients L2: a 403 while the saved store code is looked up
// follows the same 403 rule as the post (googlePublish403), never "post rules".
describe("googleBusinessProfileClient: a 403 in the store-code lookup", () => {
  const googleError = (reason: string) =>
    new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason }] } }), { status: 403 });
  const storeCodeCtx = () => {
    const ctx = makeContext();
    (ctx.socialConnection as { metadata: unknown }).metadata = { locationName: "STORE-1" };
    return ctx;
  };

  // R37 platform-clients L1: an account whose 403 body can't be read failed
  // (gbpLocation.ts), so the post fails before anything is sent with the
  // try-again text, never "store code not found" or "access refused", and
  // nothing is flagged. The failed post can be retried.
  const TRY_AGAIN =
    "Google Business Profile isn't answering for Vibe Socials right now, so nothing was posted. Try again later.";
  const TWO_ACCOUNTS = { accounts: [{ name: "accounts/111" }, { name: "accounts/222" }] };
  const lookupAnswering = (accounts: unknown, first: () => Response, others: () => Response = () => Response.json({ locations: [] })) => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("accounts/111/locations")) return first();
      if (url.includes("/locations")) return others();
      return Response.json(accounts);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const posted = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.some(([input]) => String(input).includes("localPosts"));

  it.each([
    ["the only account", { accounts: [{ name: "accounts/111" }] }],
    ["the one of two holding the code", TWO_ACCOUNTS],
  ])("%s answering a 403 whose body can't be read: the try-again text, nothing sent, nothing flagged", async (_label, accounts) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    flagRejectedTokenMock.mockReset();
    const fetchMock = lookupAnswering(accounts, () => bodyBreaksOff(403));

    const error = await failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));

    expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
    expect(publishErrorMessage("google_business_profile", error!)).toBe(TRY_AGAIN);
    expect(posted(fetchMock)).toBe(false);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  // R37 lead follow-up: the lookup is bounded headers and body, so a 403
  // whose body stalls is unreadable after its 30 s: the try-again text.
  it("the account holding the code answering a 403 whose body stalls: the try-again text after 30 s, nothing sent, nothing flagged", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    abortSignalTimeoutOnFakeClock();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    flagRejectedTokenMock.mockReset();
    try {
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("accounts/111/locations")) {
          const res = await bodyNeverEnds(url, init);
          return new Response(res.body, { status: 403 });
        }
        if (url.includes("/locations")) return Response.json({ locations: [] });
        return Response.json(TWO_ACCOUNTS);
      });
      vi.stubGlobal("fetch", fetchMock);

      const settled = failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));
      await vi.advanceTimersByTimeAsync(30_000);
      const error = await settled;

      expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
      expect(publishErrorMessage("google_business_profile", error!)).toBe(TRY_AGAIN);
      expect(posted(fetchMock)).toBe(false);
      expect(flagRejectedTokenMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the same post retried once Google answers: posted", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    lookupAnswering(TWO_ACCOUNTS, () => bodyBreaksOff(403));
    await failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));

    const ctx = storeCodeCtx();
    const fetchMock = lookupAnswering(
      TWO_ACCOUNTS,
      () => Response.json({ locations: [{ name: "locations/999", storeCode: "STORE-1" }] }),
    );
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: string | URL | Request) =>
      String(input).includes("localPosts") ? Response.json({ name: "accounts/111/locations/999/localPosts/1" }) : base(input),
    );
    await googleBusinessProfileClient.publishVideo(ctx).catch(() => undefined);
    expect(posted(fetchMock)).toBe(true);
  });

  it("a readable access 403 on one of two accounts, the code nowhere else: unchanged (not found)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    flagRejectedTokenMock.mockReset();
    const fetchMock = lookupAnswering(TWO_ACCOUNTS, () => googleError("PERMISSION_DENIED"));

    const error = await failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));

    expect(error).toMatchObject({ code: "GBP_STORE_CODE_NOT_FOUND" });
    expect(posted(fetchMock)).toBe(false);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  it("the code in no readable account: unchanged (not found)", async () => {
    const fetchMock = lookupAnswering(TWO_ACCOUNTS, () => Response.json({ locations: [] }));

    const error = await failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));

    expect(error).toMatchObject({ code: "GBP_STORE_CODE_NOT_FOUND" });
    expect(posted(fetchMock)).toBe(false);
  });

  it.each([
    ["the accounts list", (reason: string) => () => googleError(reason)],
    [
      "every account's locations",
      (reason: string) => (url: string) =>
        url.includes("/locations") ? googleError(reason) : Response.json({ accounts: [{ name: "accounts/111" }] }),
    ],
  ])("%s refused for access: the access sentence, code and status kept", async (_label, answer) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reply = answer("PERMISSION_DENIED");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => reply(String(input))));

    const error = await failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));

    expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
    expect(publishErrorMessage("google_business_profile", error!)).toBe(GBP_ACCESS_REFUSED);
  });

  it.each([
    ["the accounts list", (reason: string) => () => googleError(reason)],
    [
      "every account's locations",
      (reason: string) => (url: string) =>
        url.includes("/locations") ? googleError(reason) : Response.json({ accounts: [{ name: "accounts/111" }] }),
    ],
  ])("%s missing the permission (row flagged): a coded reconnect error, never the post's rules", async (_label, answer) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    flagRejectedTokenMock.mockResolvedValue("flagged");
    const reply = answer("ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => reply(String(input))));

    const error = await failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));

    expect(error).toMatchObject({ code: "GBP_RECONNECT_REQUIRED", status: 403 });
    expect(error!.message).toBe("Reconnect Google Business Profile in Settings and allow access, then retry.");
    const owner = publishErrorMessage("google_business_profile", error!);
    expect(owner).toBe("Reconnect Google Business Profile in Settings, then retry.");
    expect(owner).not.toMatch(/rules/);
    expect(sentenceForRecipient(owner, "google_business_profile", "member")).toBe(
      "The workspace owner can reconnect Google Business Profile; then retry.",
    );
  });

  it.each([
    ["the accounts list", (reason: string) => () => googleError(reason)],
    [
      "every account's locations",
      (reason: string) => (url: string) =>
        url.includes("/locations") ? googleError(reason) : Response.json({ accounts: [{ name: "accounts/111" }] }),
    ],
  ])("%s refused by our own setup: try later, code and status kept", async (_label, answer) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reply = answer("SERVICE_DISABLED");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => reply(String(input))));

    const error = await failure(googleBusinessProfileClient.publishVideo(storeCodeCtx()));

    expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
    expect(publishErrorMessage("google_business_profile", error!)).toBe(
      "Google Business Profile isn't answering for Vibe Socials right now, so nothing was posted. Try again later.",
    );
  });
});

// R26 lead review: the post itself sent after the token expired (the early
// refresh failed, then a long store-code lookup). A 401 means Google created
// nothing: one refresh, the POST once more, and a flag only when the refresh is
// terminal (the refresh flags) or a fresh token's 401 repeats.
describe("googleBusinessProfileClient: a 401 on the post with a token that ran out on the way", () => {
  const MINUTE = 60 * 1000;
  const expiring = () => {
    const ctx = makeContext();
    ctx.socialConnection = { ...ctx.socialConnection, expiresAt: new Date(Date.now() + MINUTE) } as SocialConnection;
    return ctx;
  };
  const renewed = () => ({ ...makeContext().socialConnection, accessToken: "fresh", expiresAt: new Date(Date.now() + 60 * MINUTE) });
  const busy = () => Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY" });
  const auth: (string | null)[] = [];
  function stubPost(answer: (bearer: string | null) => Response) {
    auth.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const bearer = new Headers(init?.headers).get("Authorization");
        auth.push(bearer);
        return answer(bearer);
      }),
    );
  }
  const expiredAnswer = (ok: () => Response) => (bearer: string | null) => {
    if (bearer === "Bearer access-token") {
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      return new Response("{}", { status: 401 });
    }
    return ok();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    flagRejectedTokenMock.mockReset();
    flagRejectedTokenMock.mockResolvedValue("flagged");
    refreshConnectionTokenMock.mockReset();
  });
  afterEach(() => {
    refreshConnectionTokenMock.mockReset();
    refreshConnectionTokenMock.mockImplementation((snapshot, refresh) => refresh(snapshot));
  });

  it.each([
    ["a photo post", (ctx: PublishContext) => googleBusinessProfileClient.publishVideo(ctx)],
    [
      "a text post",
      (ctx: PublishContext) => {
        const { mediaItem: _m, ...text } = ctx;
        void _m;
        return googleBusinessProfileClient.publishText!(text as unknown as Parameters<NonNullable<typeof googleBusinessProfileClient.publishText>>[0]);
      },
    ],
  ])("%s: refreshed once, sent once more with the new token, posted, nothing flagged", async (_label, publish) => {
    refreshConnectionTokenMock.mockRejectedValueOnce(busy()).mockResolvedValueOnce(renewed());
    stubPost(expiredAnswer(() => Response.json({ name: "accounts/111/locations/999/localPosts/p1" })));

    await expect(publish(expiring())).resolves.toEqual({ externalPostId: "accounts/111/locations/999/localPosts/p1" });
    expect(auth).toEqual(["Bearer access-token", "Bearer fresh"]);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  it("the refresh is terminal: its failure (the refresh flags the row itself), no second post", async () => {
    const dead = Object.assign(new Error("Failed to refresh Google access token (status 400)"), {
      code: "GOOGLE_TOKEN_REFRESH_FAILED",
      status: 400,
      oauthError: "invalid_grant",
    });
    refreshConnectionTokenMock.mockRejectedValueOnce(busy()).mockRejectedValueOnce(dead);
    stubPost(expiredAnswer(() => Response.json({ name: "never" })));

    await expect(googleBusinessProfileClient.publishVideo(expiring())).rejects.toBe(dead);
    expect(auth).toHaveLength(1);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  it("the fresh token's 401 repeats: flagged with the new token, Reconnect", async () => {
    refreshConnectionTokenMock.mockRejectedValueOnce(busy()).mockResolvedValueOnce(renewed());
    stubPost(expiredAnswer(() => new Response("{}", { status: 401 })));

    await expect(googleBusinessProfileClient.publishVideo(expiring())).rejects.toMatchObject({ code: "GBP_RECONNECT_REQUIRED" });
    expect(flagRejectedTokenMock).toHaveBeenCalledTimes(1);
    expect(flagRejectedTokenMock).toHaveBeenCalledWith(
      { id: "conn-gbp", accessToken: "fresh", refreshToken: "refresh-token" },
      "GBP_RECONNECT_REQUIRED",
    );
  });
});

/** A caption whose cut at `budget` (the limit less the ellipsis) falls inside "#surfschool", after "#sur". */
function tagCutCaption(budget: number): { caption: string; wholeWords: string } {
  const wholeWords = "Waves ".repeat(Math.ceil(budget / 6)).slice(0, budget - 6) + "!";
  return { caption: `${wholeWords} #surfschool #floridasurf`, wholeWords };
}

// R64 platform-clients L1: the 1,500-character summary cut ends at a whole word.
describe("computeGbpPostSummary cuts at a whole word", () => {
  it("a cut inside \"#surfschool\" ends at the word before it", () => {
    const { caption, wholeWords } = tagCutCaption(1497);
    expect(computeGbpPostSummary(caption)).toBe(`${wholeWords}...`);
  });

  it("a script with no spaces keeps the plain cut", () => {
    expect(computeGbpPostSummary(`Surf school ${"波".repeat(2000)}`)).toBe(`Surf school ${"波".repeat(1485)}...`);
  });
});

// R105-P item 2: a 404 on the chosen location's own calls (a post, the video's
// start and its gallery item) means Google can't find the location any more,
// not a refusal of the post; choosing the location again is the step.
describe("googleBusinessProfileClient: a 404 on the location's calls", () => {
  const LOCATION_GONE =
    "Google Business Profile can't find the chosen location any more, so nothing was posted. Choose the location again in Settings, then retry.";
  const notFound = () =>
    new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND" } }), { status: 404 });
  const video = () => {
    const base = makeContext();
    return { ...base, mediaItem: { ...base.mediaItem, mimeType: "video/mp4" } } as PublishContext;
  };

  it("a photo post (localPosts): the location sentence, code and status kept", async () => {
    stubMediaCreate(notFound);

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error).toMatchObject({ code: "GBP_CREATE_POST_FAILED", status: 404, message: LOCATION_GONE });
    expect(publishErrorMessage("google_business_profile", error!)).toBe(LOCATION_GONE);
    expect(sentenceForRecipient(LOCATION_GONE, "google_business_profile", "member")).toBe(
      "Google Business Profile can't find the chosen location any more, so nothing was posted. The workspace owner can choose the location again; then retry.",
    );
  });

  it("a text post (localPosts)", async () => {
    stubMediaCreate(notFound);
    const { mediaItem: _m, mediaItems: _ms, ...rest } = makeContext();
    void _m;
    void _ms;

    const error = await failure(googleBusinessProfileClient.publishText!({ ...rest, baseCaption: "hello" }));

    expect(error).toMatchObject({ code: "GBP_CREATE_POST_FAILED", status: 404, message: LOCATION_GONE });
  });

  // Fix round 2: after startUpload worked on the same location, a 404 on the
  // media create is more likely the uploaded file than the location.
  it("a video's gallery item (media): not the location sentence", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input) => {
        const url = String(input);
        if (url.startsWith("https://blob.example.com/")) return Promise.resolve(new Response(new Uint8Array(16)));
        if (url.endsWith("/media:startUpload")) return Promise.resolve(Response.json({ resourceName: "ref-1" }));
        if (url.includes("/upload/v1/media/")) return Promise.resolve(Response.json({}));
        return Promise.resolve(notFound());
      }),
    );

    const error = await failure(googleBusinessProfileClient.publishVideo(video()));

    expect(error).toMatchObject({ code: "GBP_CREATE_MEDIA_FAILED", status: 404 });
    expect(error?.message).not.toBe(LOCATION_GONE);
    expect(publishErrorMessage("google_business_profile", error!)).not.toBe(LOCATION_GONE);
  });

  it("an HTML 404 page (not Google's JSON error) on localPosts: not the location sentence", async () => {
    stubMediaCreate(() => new Response("<html><body>404 Not Found</body></html>", { status: 404 }));

    const error = await failure(googleBusinessProfileClient.publishVideo(makeContext()));

    expect(error).toMatchObject({ code: "GBP_CREATE_POST_FAILED", status: 404 });
    expect(error?.message).not.toBe(LOCATION_GONE);
  });

  it("a video's upload start on the location (media:startUpload)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input) => {
        const url = String(input);
        if (url.startsWith("https://blob.example.com/")) return Promise.resolve(new Response(new Uint8Array(16)));
        if (url.endsWith("/media:startUpload")) return Promise.resolve(notFound());
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );

    const error = await failure(googleBusinessProfileClient.publishVideo(video()));

    expect(error).toMatchObject({ code: "GBP_START_UPLOAD_FAILED", status: 404, message: LOCATION_GONE });
  });

  it("a 404 on the byte upload (not the location's own call) keeps the video sentence", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input) => {
        const url = String(input);
        if (url.startsWith("https://blob.example.com/")) return Promise.resolve(new Response(new Uint8Array(16)));
        if (url.endsWith("/media:startUpload")) return Promise.resolve(Response.json({ resourceName: "ref-1" }));
        if (url.includes("/upload/v1/media/")) return Promise.resolve(notFound());
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );

    const error = await failure(googleBusinessProfileClient.publishVideo(video()));

    expect(error?.code).toBe("GBP_UPLOAD_VIDEO_FAILED");
    expect(error?.message).not.toBe(LOCATION_GONE);
  });

  it("400 and 403 are unchanged", async () => {
    stubMediaCreate(() => new Response(JSON.stringify({ error: { code: 400 } }), { status: 400 }));
    const refused = await failure(googleBusinessProfileClient.publishVideo(makeContext()));
    expect(refused?.message).toMatch(/^Google did not accept this post/);

    stubMediaCreate(() => new Response("denied", { status: 403 }));
    const forbidden = await failure(googleBusinessProfileClient.publishVideo(makeContext()));
    expect(forbidden?.message).toBe(GBP_ACCESS_REFUSED);
  });
});
