import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@vercel/blob/client", () => ({ upload: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }) }));

import {
  AUTO_FILL_FAILED_TEXT,
  backfillVideoFrames,
  captureFramesAfterUpload,
  MediaCard,
  pickBackfillCandidates,
  putVideoFrames,
  setLeftOutOfAutoFill,
} from "./media-library";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const day = 24 * 60 * 60 * 1000;

function video(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    originalFilename: `${id}.mp4`,
    mimeType: "video/mp4",
    sizeBytes: 1000,
    baseCaption: "",
    storageLocation: `https://blob.example/${id}.mp4`,
    createdAt: new Date(NOW.getTime() - 2 * day).toISOString(),
    lastUsedAt: null,
    autoFillFrames: "missing" as const,
    leftOutOfAutoFill: false,
    ...over,
  };
}

function render(item: ReturnType<typeof video>) {
  return renderToStaticMarkup(
    createElement(MediaCard, {
      item,
      position: 1,
      onReuse: () => {},
      onDeleteRequest: () => {},
      selected: false,
      canSelect: true,
      onToggleSelect: () => {},
      onUndoLeftOut: () => {},
    }),
  );
}

function okFetch() {
  return vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
}

describe("card labels", () => {
  it("a video whose frames could not be read says what to do", () => {
    const html = render(video("a", { autoFillFrames: "failed" }));
    expect(html).toContain("Can&#x27;t be auto-used: open it in Create to post it.");
    expect(AUTO_FILL_FAILED_TEXT).toBe("Can't be auto-used: open it in Create to post it.");
  });

  it("a card left out says so and has Undo", () => {
    const html = render(video("a", { leftOutOfAutoFill: true }));
    expect(html).toContain("Left out of auto-fill");
    expect(html).toContain(">Undo<");
  });

  it("an ordinary card has neither", () => {
    const html = render(video("a", { autoFillFrames: "saved" }));
    expect(html).not.toContain("Left out of auto-fill");
    expect(html).not.toContain("auto-used");
  });
});

describe("Undo", () => {
  it("PATCHes leaveOutOfAutoFill false for the workspace", async () => {
    const fetchFn = okFetch();
    await setLeftOutOfAutoFill("m1", "w1", false, fetchFn);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/media/m1");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ workspaceId: "w1", leaveOutOfAutoFill: false });
  });

  it("hands back the server's own sentence for a refusal", async () => {
    const refused = vi.fn(async () => Response.json({ error: "Ask an owner to use Undo." }, { status: 403 }));
    expect(await setLeftOutOfAutoFill("m1", "w1", false, refused as never)).toBe("Ask an owner to use Undo.");
    expect(await setLeftOutOfAutoFill("m1", "w1", false, okFetch())).toBeNull();
  });
});

describe("capture after upload", () => {
  it("PUTs the frames and the length", async () => {
    const fetchFn = okFetch();
    const read = vi.fn(async () => ({ frames: ["data:image/jpeg;base64,AA"], durationSec: 12 }));
    await captureFramesAfterUpload(new File(["x"], "a.mp4", { type: "video/mp4" }), "m1", "w1", { read, fetch: fetchFn });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/media/m1/frames");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      workspaceId: "w1",
      frames: ["data:image/jpeg;base64,AA"],
      durationSec: 12,
    });
  });

  it("sends captureFailed when no frames were read", async () => {
    const fetchFn = okFetch();
    const read = vi.fn(async () => ({ frames: [], durationSec: null }));
    await putVideoFrames("m1", "w1", read as never, fetchFn, new File(["x"], "a.mp4"));
    expect(JSON.parse((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({
      workspaceId: "w1",
      captureFailed: true,
    });
  });

  it("never throws when reading or sending fails", async () => {
    const read = vi.fn(async () => {
      throw new Error("boom");
    });
    const fetchFn = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(
      captureFramesAfterUpload(new File(["x"], "a.mp4", { type: "video/mp4" }), "m1", "w1", { read, fetch: fetchFn }),
    ).resolves.toBeUndefined();
    const read2 = vi.fn(async () => ({ frames: ["f"], durationSec: 1 }));
    await expect(
      captureFramesAfterUpload(new File(["x"], "a.mp4", { type: "video/mp4" }), "m1", "w1", { read: read2, fetch: fetchFn }),
    ).resolves.toBeUndefined();
  });

  it("does nothing for a photo", async () => {
    const fetchFn = okFetch();
    const read = vi.fn();
    await captureFramesAfterUpload(new File(["x"], "a.jpg", { type: "image/jpeg" }), "m1", "w1", { read, fetch: fetchFn });
    expect(read).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("backfill", () => {
  it("takes at most 3 missing videos, newer than 60 days", () => {
    const items = [
      video("v1"),
      video("old", { createdAt: new Date(NOW.getTime() - 61 * day).toISOString() }),
      video("saved", { autoFillFrames: "saved" }),
      video("v2"),
      { ...video("photo"), mimeType: "image/jpeg", autoFillFrames: undefined },
      video("v3"),
      video("v4"),
    ];
    expect(pickBackfillCandidates(items, NOW).map((i) => i.id)).toEqual(["v1", "v2", "v3"]);
  });

  it("reads each from its URL one after another and PUTs the result", async () => {
    const fetchFn = okFetch();
    let running = 0;
    let maxRunning = 0;
    const read = vi.fn(async (source: File | string) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return source === "https://blob.example/v2.mp4"
        ? { frames: [], durationSec: null }
        : { frames: ["f"], durationSec: 3 };
    });
    await backfillVideoFrames([video("v1"), video("v2")], "w1", { read, fetch: fetchFn }, NOW);
    expect(maxRunning).toBe(1);
    expect(read.mock.calls.map((c) => c[0])).toEqual(["https://blob.example/v1.mp4", "https://blob.example/v2.mp4"]);
    const bodies = fetchFn.mock.calls.map((c) => JSON.parse((c as unknown as [string, RequestInit])[1].body as string));
    expect(bodies).toEqual([
      { workspaceId: "w1", frames: ["f"], durationSec: 3 },
      { workspaceId: "w1", captureFailed: true },
    ]);
  });

  it("goes on after one video fails", async () => {
    const fetchFn = okFetch();
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValueOnce({ frames: ["f"], durationSec: 3 });
    await backfillVideoFrames([video("v1"), video("v2")], "w1", { read, fetch: fetchFn }, NOW);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
