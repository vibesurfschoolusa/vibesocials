import type { MediaItem, SocialConnection, User } from "@prisma/client";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishErrorMessage } from "@/lib/publishFailureText";
import type { UploadSnapshot, UploadStateStore } from "@/server/jobs/uploadState";

import { instagramClient } from "./instagramClient";

vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { update: vi.fn(), findUnique: vi.fn() } } }));

const NOW = Date.parse("2026-12-04T12:00:00Z");

function connection(): SocialConnection {
  return {
    id: "conn-ig",
    platform: "instagram",
    accessToken: "page-access-token",
    refreshToken: null,
    expiresAt: null,
    accountIdentifier: "ig-account-1",
    metadata: { username: "acme", pageId: "page-1" },
  } as unknown as SocialConnection;
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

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
  vi.restoreAllMocks();
});

// R88-P item 1a: Instagram's Reel and Story rules include the width and the
// frame rate, which the browser can't read, so the failure names them.
describe("a video Instagram could not process names every rule", () => {
  function storeWith(checks: number) {
    const kept = new Map<string, UploadSnapshot<unknown, unknown>>([
      ["instagram_container", { data: { containerId: "container-1", createdAt: new Date(NOW - 60_000).toISOString(), checks } }],
    ]);
    return {
      load: vi.fn(async (kind: string) => kept.get(kind) ?? null),
      save: vi.fn(async (kind: string, snapshot: UploadSnapshot<unknown, unknown>) => {
        kept.set(kind, snapshot);
      }),
      clear: vi.fn(async () => kept.clear()),
    } as unknown as UploadStateStore;
  }

  it.each([
    [
      "Reel",
      false,
      "Instagram could not process this video, so nothing was posted. Instagram takes an MP4 or MOV between 3 seconds and 15 minutes long and under 300 MB, at most 1920 pixels wide and 23 to 60 frames a second. Export it at 1080p and 30 fps and try again.",
    ],
    [
      "video Story",
      true,
      "Instagram could not process this video for your Story, so nothing was posted. Instagram takes an MP4 or MOV between 3 and 60 seconds long and under 100 MB, at most 1920 pixels wide and 23 to 60 frames a second. Export it at 1080p and 30 fps and try again.",
    ],
  ])("a %s", async (_label, story, text) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("fields=status_code")) return Promise.resolve(json({ status_code: "ERROR" }));
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
    const error = await instagramClient
      .publishVideo({
        user: { id: "user-1" } as unknown as User,
        socialConnection: connection(),
        get mediaItems(): MediaItem[] {
          return [this.mediaItem];
        },
        mediaItem: { mimeType: "video/mp4", storageLocation: "https://blob.example.com/m", metadata: null } as unknown as MediaItem,
        caption: "hello",
        uploadState: storeWith(1),
        ...(story ? { instagramMetadata: { placement: "story" as const } } : {}),
      })
      .then(
        () => null,
        (e: unknown) => e as Error & { code?: string },
      );

    expect(error?.code).toBe("INSTAGRAM_VIDEO_PROCESSING_ERROR");
    expect(error?.message).toBe(text);
    expect(publishErrorMessage("instagram", error!)).toBe(text);
  });
});

// R88-P item 3: a photo cropped into Instagram's shape is said on the result.
describe("a feed photo Instagram gets cropped", () => {
  const CROPPED = "Instagram: photo cropped to fit Instagram's shape (4:5 to 1.91:1).";

  async function png(width: number, height: number): Promise<Uint8Array> {
    return new Uint8Array(
      await sharp({ create: { width, height, channels: 3, background: "#3366aa" } }).png().toBuffer(),
    );
  }

  function stub(photo: Uint8Array) {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.startsWith("https://blob.example.com/")) return Promise.resolve(new Response(new Blob([photo as Uint8Array<ArrayBuffer>])));
        if (url.includes("/media_publish")) return Promise.resolve(json({ id: "media-9" }));
        if (url.includes("/ig-account-1/media")) return Promise.resolve(json({ id: "container-1" }));
        if (url.includes("fields=status_code")) return Promise.resolve(json({ status_code: "FINISHED" }));
        if (url.includes("fields=permalink")) return Promise.resolve(json({ permalink: "https://www.instagram.com/p/abc/" }));
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
  }

  const publish = (count = 1) => {
    const items = Array.from(
      { length: count },
      (_, i) => ({ mimeType: "image/png", storageLocation: `https://blob.example.com/p${i}.png`, metadata: null }) as unknown as MediaItem,
    );
    return instagramClient.publishVideo({
      user: { id: "user-1" } as unknown as User,
      socialConnection: connection(),
      mediaItems: items,
      mediaItem: items[0],
      caption: "Sunny day",
      // A carousel checks its container at once when it has somewhere to keep it.
      ...(count > 1 ? { uploadState: emptyStore() } : {}),
    });
  };

  function emptyStore() {
    const kept = new Map<string, UploadSnapshot<unknown, unknown>>();
    return {
      load: vi.fn(async (kind: string) => kept.get(kind) ?? null),
      save: vi.fn(async (kind: string, snapshot: UploadSnapshot<unknown, unknown>) => {
        kept.set(kind, snapshot);
      }),
      clear: vi.fn(async () => kept.clear()),
    } as unknown as UploadStateStore;
  }

  it("a 1:2 photo: published with the note", async () => {
    stub(await png(500, 1000));
    const result = await publish();
    expect(result.externalPostId).toBe("media-9");
    expect(result.note).toBe(CROPPED);
  });

  it("a 4:5 photo: no note", async () => {
    stub(await png(800, 1000));
    const result = await publish();
    expect(result.externalPostId).toBe("media-9");
    expect(result.note).toBeUndefined();
  });

  it("a carousel with a cropped photo gets the note", async () => {
    stub(await png(2000, 500));
    const result = await publish(2);
    expect(result.note).toBe(CROPPED);
  });

  it("a photo that can't be read: published, no note", async () => {
    stub(new Uint8Array([1, 2, 3]));
    const result = await publish();
    expect(result.externalPostId).toBe("media-9");
    expect(result.note).toBeUndefined();
  });
});
