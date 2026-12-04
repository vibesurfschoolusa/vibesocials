import type { MediaItem, SocialConnection, User } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FETCH_TIMEOUT_CODE } from "@/lib/fetchWithTimeout";
import { publishErrorMessage, storageReadFailedMessage } from "@/lib/publishFailureText";
import { PUBLISH_UNCONFIRMED_MESSAGE } from "@/lib/publishOutcomes";
import { googleBusinessProfileClient } from "@/server/platforms/googleBusinessProfileClient";
import { MIN_REQUEST_WINDOW_MS, PUBLISH_BUDGET_EXCEEDED_CODE } from "@/server/platforms/publishBudget";
import { isTransientPublishError, withTransientRetries } from "@/server/platforms/transientRetry";
import type { PublishContext } from "@/server/platforms/types";

// 2 Dec 2026: Google refused a 43.9 MB video sent as a link ("Media fetch
// response bytes too large (max: 26214400B)"). Every video now goes to Google
// as bytes, in Google's three steps: startUpload, the byte upload, then the
// media create (the commit call). No real endpoint and no database here.
const { updateMock, workspaceFindUniqueMock, refreshConnectionTokenMock, flagRejectedTokenMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  workspaceFindUniqueMock: vi.fn<(args: unknown) => Promise<unknown>>(async () => null),
  refreshConnectionTokenMock: vi.fn<
    (snapshot: unknown, refresh: (current: unknown) => Promise<unknown>, opts?: { deadline?: number }) => Promise<unknown>
  >((snapshot, refresh) => refresh(snapshot)),
  flagRejectedTokenMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { update: updateMock },
    workspace: { findUnique: workspaceFindUniqueMock },
  },
}));
vi.mock("@/server/platforms/connectionRefresh", () => ({ refreshConnectionToken: refreshConnectionTokenMock }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: flagRejectedTokenMock,
}));

const BLOB = "https://blob.example.com/clip.mov";
const LOCATION = "accounts/111/locations/999";
const START = `https://mybusiness.googleapis.com/v4/${LOCATION}/media:startUpload`;
const RESOURCE = "AF1QipExampleDataRef";
const UPLOAD = `https://mybusiness.googleapis.com/upload/v1/media/${RESOURCE}?upload_type=media`;
const CREATE = `https://mybusiness.googleapis.com/v4/${LOCATION}/media`;
const MIB = 1024 * 1024;
const VIDEO_REFUSED =
  "Google didn't accept this video for your Business Profile, so nothing was posted there. Google takes videos up to 30 seconds and 75 MB, at 720p or higher. If yours fits, retry it in Activity; if it fails again, post it as a photo or skip Google for this post.";

function videoContext(overrides: { sizeBytes?: number | null; deadline?: number; expiresAt?: Date | null } = {}): PublishContext {
  const bytes = overrides.sizeBytes === undefined ? 2048 : overrides.sizeBytes;
  return {
    user: { id: "user-1" } as unknown as User,
    socialConnection: {
      id: "conn-gbp",
      platform: "google_business_profile",
      workspaceId: "ws-1",
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: overrides.expiresAt ?? null,
      metadata: { locationName: LOCATION },
    } as unknown as SocialConnection,
    get mediaItems() {
      return [this.mediaItem];
    },
    mediaItem: {
      mimeType: "video/quicktime",
      storageLocation: BLOB,
      originalFilename: "clip.mov",
      ...(bytes === null ? {} : { sizeBytes: bytes }),
    } as unknown as MediaItem,
    caption: "hello",
    deadline: overrides.deadline,
  };
}

type Route = (init?: RequestInit) => Response | Promise<Response>;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The happy answers for every step; a test overrides one. */
function stub(overrides: Partial<Record<"blob" | "start" | "upload" | "create", Route>> = {}, blobBytes = 2048) {
  const routes: Record<string, Route> = {
    [BLOB]: overrides.blob ?? (() => new Response(new Uint8Array(blobBytes), { status: 200 })),
    [START]: overrides.start ?? (() => json({ resourceName: RESOURCE })),
    [UPLOAD]: overrides.upload ?? (() => json({})),
    [CREATE]: overrides.create ?? (() => json({ name: `${LOCATION}/media/v1` })),
  };
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const route = routes[url];
    if (!route) throw new Error(`Unexpected fetch in test: ${url}`);
    return route(init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const urls = (fetchMock: ReturnType<typeof stub>) => fetchMock.mock.calls.map((c) => String(c[0]));
const googleCalls = (fetchMock: ReturnType<typeof stub>) => urls(fetchMock).filter((u) => u !== BLOB);
const callTo = (fetchMock: ReturnType<typeof stub>, url: string) => fetchMock.mock.calls.find((c) => String(c[0]) === url);

type CodedError = Error & { code?: string; status?: number };
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => e as CodedError,
  );

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  flagRejectedTokenMock.mockReset();
  flagRejectedTokenMock.mockResolvedValue("flagged");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  refreshConnectionTokenMock.mockReset();
  refreshConnectionTokenMock.mockImplementation((snapshot, refresh) => refresh(snapshot));
});

describe("googleBusinessProfileClient.publishVideo: a video is uploaded as bytes", () => {
  it("calls startUpload, uploads the bytes to the returned resource, then creates the media item with dataRef and no sourceUrl", async () => {
    const fetchMock = stub();

    await expect(googleBusinessProfileClient.publishVideo(videoContext())).resolves.toEqual({
      externalPostId: `${LOCATION}/media/v1`,
    });

    expect(googleCalls(fetchMock)).toEqual([START, UPLOAD, CREATE]);
    const start = callTo(fetchMock, START)!;
    expect(start[1]?.method).toBe("POST");
    expect(start[1]?.body ?? null).toBeNull();
    expect(new Headers(start[1]?.headers).get("Authorization")).toBe("Bearer access-token");

    const upload = callTo(fetchMock, UPLOAD)!;
    const uploadHeaders = new Headers(upload[1]?.headers);
    expect(upload[1]?.method).toBe("POST");
    expect(uploadHeaders.get("Content-Type")).toBe("video/quicktime");
    expect(uploadHeaders.get("Authorization")).toBe("Bearer access-token");
    expect((upload[1]?.body as Uint8Array).byteLength).toBe(2048);

    const create = callTo(fetchMock, CREATE)!;
    expect(JSON.parse(String(create[1]?.body))).toEqual({
      mediaFormat: "VIDEO",
      locationAssociation: { category: "ADDITIONAL" },
      dataRef: { resourceName: RESOURCE },
    });
  });

  it("the 2 Dec case: a 43.9 MB video takes the byte path and is posted; the link body is never sent", async () => {
    const size = Math.round(43.9 * MIB);
    const fetchMock = stub({}, size);

    await expect(googleBusinessProfileClient.publishVideo(videoContext({ sizeBytes: size }))).resolves.toEqual({
      externalPostId: `${LOCATION}/media/v1`,
    });

    expect((callTo(fetchMock, UPLOAD)![1]?.body as Uint8Array).byteLength).toBe(size);
    for (const [, init] of fetchMock.mock.calls) {
      if (typeof init?.body === "string") expect(init.body).not.toContain("sourceUrl");
    }
  });

  it("never logs the resource name or the token, and logs the size", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    stub();

    await googleBusinessProfileClient.publishVideo(videoContext());

    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain(RESOURCE);
    expect(logged).not.toContain("access-token");
    expect(logged).toContain("2048");
  });
});

describe("googleBusinessProfileClient.publishVideo: startUpload failures (nothing visible exists yet)", () => {
  it("a 5xx is an ordinary retryable failure, never PUBLISH_UNCONFIRMED, and no media create", async () => {
    const fetchMock = stub({ start: () => new Response("busy", { status: 503 }) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.code).not.toBe("PUBLISH_UNCONFIRMED");
    expect(error?.status).toBe(503);
    expect(isTransientPublishError(error)).toBe(true);
    expect(urls(fetchMock)).not.toContain(CREATE);
  });

  it("a 5xx is retried in-step, and the second try posts", async () => {
    let starts = 0;
    stub({ start: () => (++starts === 1 ? new Response("busy", { status: 503 }) : json({ resourceName: RESOURCE })) });

    await expect(
      withTransientRetries(() => googleBusinessProfileClient.publishVideo(videoContext()), { sleep: async () => {} }),
    ).resolves.toEqual({ externalPostId: `${LOCATION}/media/v1` });
    expect(starts).toBe(2);
  });

  it("a 429 is a rate limit, never PUBLISH_UNCONFIRMED", async () => {
    const fetchMock = stub({ start: () => new Response("", { status: 429 }) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.code).toBe("RATE_LIMITED");
    expect(urls(fetchMock)).not.toContain(CREATE);
  });

  it("a 401 on a token that ran out on the way refreshes once, then calls startUpload again with the new token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const MINUTE = 60_000;
    const renewed = { ...videoContext().socialConnection, accessToken: "fresh", expiresAt: new Date(Date.now() + 60 * MINUTE) };
    refreshConnectionTokenMock
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY" }))
      .mockResolvedValueOnce(renewed);
    const bearers: (string | null)[] = [];
    const fetchMock = stub({
      start: (init) => {
        const bearer = new Headers(init?.headers).get("Authorization");
        bearers.push(bearer);
        if (bearer === "Bearer access-token") {
          vi.setSystemTime(Date.now() + 2 * MINUTE);
          return new Response("{}", { status: 401 });
        }
        return json({ resourceName: RESOURCE });
      },
    });

    await expect(
      googleBusinessProfileClient.publishVideo(videoContext({ expiresAt: new Date(Date.now() + MINUTE) })),
    ).resolves.toEqual({ externalPostId: `${LOCATION}/media/v1` });

    expect(bearers).toEqual(["Bearer access-token", "Bearer fresh"]);
    expect(refreshConnectionTokenMock).toHaveBeenCalledTimes(2);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
    // The later steps send the renewed token too.
    expect(new Headers(callTo(fetchMock, UPLOAD)![1]?.headers).get("Authorization")).toBe("Bearer fresh");
    expect(new Headers(callTo(fetchMock, CREATE)![1]?.headers).get("Authorization")).toBe("Bearer fresh");
  });

  it("a 400 reads as the video refusal, and no upload or create follows", async () => {
    const fetchMock = stub({ start: () => json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, 400) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.status).toBe(400);
    expect(error?.message).toBe(VIDEO_REFUSED);
    expect(publishErrorMessage("google_business_profile", error!)).toBe(VIDEO_REFUSED);
    expect(googleCalls(fetchMock)).toEqual([START]);
  });

  it("a 403 reads like the media create's 403 (the access sentence)", async () => {
    stub({ create: () => new Response("denied", { status: 403 }) });
    const commit = await failure(googleBusinessProfileClient.publishVideo(videoContext()));
    stub({ start: () => new Response("denied", { status: 403 }) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.status).toBe(403);
    expect(error?.message).toBe(commit?.message);
    expect(error?.message).not.toBe(VIDEO_REFUSED);
  });

  it("a 2xx without a resource name is a plain failure, and no upload or create follows", async () => {
    const fetchMock = stub({ start: () => json({}) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.code).not.toBe("PUBLISH_UNCONFIRMED");
    expect(googleCalls(fetchMock)).toEqual([START]);
  });
});

describe("googleBusinessProfileClient.publishVideo: byte upload failures (nothing visible exists yet)", () => {
  it("a 5xx is retryable, not PUBLISH_UNCONFIRMED, and no media create", async () => {
    const fetchMock = stub({ upload: () => new Response("busy", { status: 502 }) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.code).not.toBe("PUBLISH_UNCONFIRMED");
    expect(error?.status).toBe(502);
    expect(isTransientPublishError(error)).toBe(true);
    expect(urls(fetchMock)).not.toContain(CREATE);
  });

  it("a timeout is our own time limit, not PUBLISH_UNCONFIRMED, and no media create", async () => {
    vi.useFakeTimers();
    const fetchMock = stub({
      upload: (init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
        }),
    });

    const settled = failure(googleBusinessProfileClient.publishVideo(videoContext({ deadline: Date.now() + 200_000 })));
    await vi.advanceTimersByTimeAsync(200_000);
    const error = await settled;

    expect(error?.code).toBe(FETCH_TIMEOUT_CODE);
    expect(urls(fetchMock)).not.toContain(CREATE);
  }, 5_000);

  it("a 400 reads as the video refusal", async () => {
    const fetchMock = stub({ upload: () => json({ error: { code: 400 } }, 400) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.status).toBe(400);
    expect(error?.message).toBe(VIDEO_REFUSED);
    expect(urls(fetchMock)).not.toContain(CREATE);
  });
});

describe("googleBusinessProfileClient.publishVideo: the media create stays the commit call", () => {
  it("a 5xx is PUBLISH_UNCONFIRMED and is not re-run by the in-step retry", async () => {
    const fetchMock = stub({ create: () => new Response("internal", { status: 500 }) });

    const error = await failure(
      withTransientRetries(() => googleBusinessProfileClient.publishVideo(videoContext()), { sleep: async () => {} }),
    );

    expect(error?.code).toBe("PUBLISH_UNCONFIRMED");
    expect(error?.message).toBe(PUBLISH_UNCONFIRMED_MESSAGE);
    expect(urls(fetchMock).filter((u) => u === CREATE)).toHaveLength(1);
  });

  it("a timeout after sending is PUBLISH_UNCONFIRMED", async () => {
    vi.useFakeTimers();
    stub({
      create: (init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
        }),
    });

    const settled = failure(googleBusinessProfileClient.publishVideo(videoContext({ deadline: Date.now() + 200_000 })));
    await vi.advanceTimersByTimeAsync(200_000);

    expect((await settled)?.code).toBe("PUBLISH_UNCONFIRMED");
  }, 5_000);

  it("a 400 reads as the video refusal, with GBP_CREATE_MEDIA_FAILED kept", async () => {
    stub({ create: () => json({ error: { code: 400 } }, 400) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.code).toBe("GBP_CREATE_MEDIA_FAILED");
    expect(error?.status).toBe(400);
    expect(error?.message).toBe(VIDEO_REFUSED);
  });

  it("a 429 is RATE_LIMITED", async () => {
    stub({ create: () => new Response("", { status: 429 }) });

    expect((await failure(googleBusinessProfileClient.publishVideo(videoContext())))?.code).toBe("RATE_LIMITED");
  });

  it("a 2xx without a name is PUBLISH_UNCONFIRMED", async () => {
    stub({ create: () => json({}) });

    expect((await failure(googleBusinessProfileClient.publishVideo(videoContext())))?.code).toBe("PUBLISH_UNCONFIRMED");
  });
});

describe("googleBusinessProfileClient.publishVideo: reading the video from storage", () => {
  it("a storage failure reads as the storage sentence, and Google is never called", async () => {
    const fetchMock = stub({ blob: () => new Response("gone", { status: 404 }) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(error?.message).toBe(storageReadFailedMessage("video"));
    expect(publishErrorMessage("google_business_profile", error!)).toBe(storageReadFailedMessage("video"));
    expect(googleCalls(fetchMock)).toEqual([]);
  });

  it("a storage 5xx still reads as the storage sentence, not Google's problem", async () => {
    stub({ blob: () => new Response("busy", { status: 503 }) });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext()));

    expect(publishErrorMessage("google_business_profile", error!)).toBe(storageReadFailedMessage("video"));
  });

  it("a stalled download ends by its own limit, and Google is never called", async () => {
    vi.useFakeTimers();
    const fetchMock = stub({
      blob: (init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
        }),
    });

    const settled = failure(googleBusinessProfileClient.publishVideo(videoContext({ deadline: Date.now() + 200_000 })));
    await vi.advanceTimersByTimeAsync(200_000);

    expect(await settled).not.toBeNull();
    expect(googleCalls(fetchMock)).toEqual([]);
  }, 5_000);
});

describe("googleBusinessProfileClient.publishVideo: a video over Google's 75 MB", () => {
  const CAP = 75 * MIB;

  it("is refused by its recorded size with the size named, no request at all, and no retry", async () => {
    const fetchMock = stub();

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext({ sizeBytes: 120 * MIB })));

    expect(error?.message).toBe(
      "Google takes videos up to 75 MB; this one is 120 MB, so nothing was posted to Google. Use a shorter or smaller video, or skip Google for this post.",
    );
    expect(publishErrorMessage("google_business_profile", error!)).toBe(error?.message);
    expect(error?.code).toBeTruthy();
    expect(error?.code).not.toBe("PUBLISH_UNCONFIRMED");
    expect(isTransientPublishError(error)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is refused by its downloaded length when no size was recorded, before any Google call", async () => {
    const fetchMock = stub({
      // A fake answer: its buffer is never written, so the test stays light.
      blob: () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(CAP + 1) }) as unknown as Response,
    });

    const error = await failure(googleBusinessProfileClient.publishVideo(videoContext({ sizeBytes: null })));

    expect(error?.message).toMatch(/^Google takes videos up to 75 MB; this one is 75\.1 MB, so nothing was posted to Google\./);
    expect(googleCalls(fetchMock)).toEqual([]);
  });

  it("a video of exactly 75 MB is sent", async () => {
    const fetchMock = stub();

    await expect(googleBusinessProfileClient.publishVideo(videoContext({ sizeBytes: CAP }))).resolves.toBeTruthy();
    expect(googleCalls(fetchMock)).toEqual([START, UPLOAD, CREATE]);
  });
});

describe("googleBusinessProfileClient.publishVideo: the step budget", () => {
  const STEP = { start: START, upload: UPLOAD, create: CREATE } as const;

  it.each(["start", "upload", "create"] as const)(
    "under 5 s left before the %s step: PUBLISH_TIME_BUDGET_EXCEEDED, and that request is not sent",
    async (step) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const deadline = Date.now() + 100_000;
      // The step before uses up the budget.
      const spend = () => vi.setSystemTime(deadline - MIN_REQUEST_WINDOW_MS + 1);
      const fetchMock = stub({
        blob: () => {
          if (step === "start") spend();
          return new Response(new Uint8Array(16), { status: 200 });
        },
        start: () => {
          if (step === "upload") spend();
          return json({ resourceName: RESOURCE });
        },
        upload: () => {
          if (step === "create") spend();
          return json({});
        },
      });

      const error = await failure(googleBusinessProfileClient.publishVideo(videoContext({ deadline })));

      expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
      expect(urls(fetchMock)).not.toContain(STEP[step]);
    },
  );

  it("under 5 s left before the download: nothing is fetched", async () => {
    const fetchMock = stub();

    const error = await failure(
      googleBusinessProfileClient.publishVideo(videoContext({ deadline: Date.now() + MIN_REQUEST_WINDOW_MS - 1 })),
    );

    expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
