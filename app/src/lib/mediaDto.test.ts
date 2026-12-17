import { describe, expect, it } from "vitest";

import {
  appendMediaPage,
  buildMediaCreateBody,
  daysUntilRemoval,
  prependMediaItem,
  removeMediaItem,
  toMediaItemDto,
  type MediaItemDtoSource,
} from "./mediaDto";
import { RETENTION_DAYS } from "@/server/jobs/mediaRetention";

function makeSource(overrides: Partial<MediaItemDtoSource> = {}): MediaItemDtoSource {
  return {
    id: "media-1",
    storageLocation: "https://blob.example/a.png",
    originalFilename: "a.png",
    mimeType: "image/png",
    sizeBytes: 1234,
    baseCaption: "hi",
    perPlatformOverrides: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

describe("toMediaItemDto — lastUsedAt mapping", () => {
  it("maps a Date lastUsedAt to an ISO string", () => {
    const dto = toMediaItemDto(makeSource({ lastUsedAt: new Date("2026-01-05T00:00:00Z") }));
    expect(dto.lastUsedAt).toBe("2026-01-05T00:00:00.000Z");
  });

  it("maps a null lastUsedAt to null", () => {
    const dto = toMediaItemDto(makeSource({ lastUsedAt: null }));
    expect(dto.lastUsedAt).toBeNull();
  });

  it("maps a missing (unselected) lastUsedAt to null, same as explicit null", () => {
    // Mirrors GET /api/media/[id], whose `select` doesn't include lastUsedAt.
    const withoutLastUsedAt: Partial<MediaItemDtoSource> = makeSource({ lastUsedAt: null });
    delete withoutLastUsedAt.lastUsedAt;
    const dto = toMediaItemDto(withoutLastUsedAt as MediaItemDtoSource);
    expect(dto.lastUsedAt).toBeNull();
  });
});

describe("toMediaItemDto — files sent through a client upload link", () => {
  it("exposes the sender's name and the note, and nothing else from metadata", () => {
    const dto = toMediaItemDto(
      makeSource({
        metadata: {
          source: "upload_link",
          linkId: "link-1",
          senderName: "Ana",
          note: "For Friday",
          secret: "x",
        },
      }),
    );

    expect(dto.clientSenderName).toBe("Ana");
    expect(dto.clientNote).toBe("For Friday");
    expect(dto).not.toHaveProperty("metadata");
    const json = JSON.stringify(dto);
    expect(json).not.toContain("link-1");
    expect(json).not.toContain("upload_link");
    expect(json).not.toContain("secret");
  });

  it("marks a link file with no name or note with nulls", () => {
    const dto = toMediaItemDto(makeSource({ metadata: { source: "upload_link", linkId: "link-1" } }));
    expect(dto.clientSenderName).toBeNull();
    expect(dto.clientNote).toBeNull();
  });

  it("ignores a name or note that is not a string", () => {
    const dto = toMediaItemDto(
      makeSource({ metadata: { source: "upload_link", senderName: { a: 1 }, note: 5 } }),
    );
    expect(dto.clientSenderName).toBeNull();
    expect(dto.clientNote).toBeNull();
  });

  it("adds neither field for any other file", () => {
    for (const metadata of [undefined, null, { senderName: "Ana" }, [1], "upload_link"]) {
      const dto = toMediaItemDto(makeSource({ metadata: metadata as MediaItemDtoSource["metadata"] }));
      expect(dto, JSON.stringify(metadata)).not.toHaveProperty("clientSenderName");
      expect(dto).not.toHaveProperty("clientNote");
    }
  });
});

// R77-L item 3: the Media card counts down only for a file the retention sweep
// will remove, from the time the sweep counts from (one shared rule,
// retentionStart in server/jobs/mediaRetention.ts).
describe("toMediaItemDto — when the sweep removes the file", () => {
  const NOW = new Date("2026-12-04T12:00:00Z");
  const DAY_MS = 24 * 60 * 60 * 1000;
  const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY_MS);
  const countdown = (source: MediaItemDtoSource) =>
    daysUntilRemoval(toMediaItemDto(source).removalCountsFrom ?? null, RETENTION_DAYS, NOW);

  it("a file a scheduled post six weeks ahead uses has no countdown", () => {
    const source = makeSource({ lastUsedAt: daysAgo(29), postUse: { hasAnyJob: true, hasNonTerminalJob: true } });
    expect(toMediaItemDto(source).removalCountsFrom).toBeNull();
    expect(countdown(source)).toBeNull();
  });

  it("a file only a deleted draft used has no countdown", () => {
    const source = makeSource({ lastUsedAt: daysAgo(10), postUse: { hasAnyJob: false, hasNonTerminalJob: false } });
    expect(countdown(source)).toBeNull();
  });

  it("a file posted 25 days ago has 5 days left, as before", () => {
    const source = makeSource({ lastUsedAt: daysAgo(25), postUse: { hasAnyJob: true, hasNonTerminalJob: false } });
    expect(toMediaItemDto(source).removalCountsFrom).toBe(daysAgo(25).toISOString());
    expect(countdown(source)).toBe(5);
  });

  it("a never-posted file has none; a posted one with no use time counts from its upload, as the sweep does", () => {
    expect(countdown(makeSource({ lastUsedAt: null, postUse: { hasAnyJob: false, hasNonTerminalJob: false } }))).toBeNull();
    const legacy = makeSource({ createdAt: daysAgo(28), lastUsedAt: null, postUse: { hasAnyJob: true, hasNonTerminalJob: false } });
    expect(countdown(legacy)).toBe(2);
  });

  it("says nothing about removal when the caller did not read the file's posts", () => {
    expect(toMediaItemDto(makeSource({ lastUsedAt: daysAgo(25) }))).not.toHaveProperty("removalCountsFrom");
  });
});

describe("daysUntilRemoval", () => {
  const RETENTION_DAYS = 30;
  const DAY_MS = 24 * 60 * 60 * 1000;

  it("returns null when lastUsedAt is null (never-posted upload)", () => {
    expect(daysUntilRemoval(null, RETENTION_DAYS, new Date())).toBeNull();
  });

  it("returns null when lastUsedAt is an invalid date string", () => {
    expect(daysUntilRemoval("not-a-date", RETENTION_DAYS, new Date())).toBeNull();
  });

  it("returns 20 when used 10 days ago with a 30-day retention window", () => {
    const now = new Date("2026-02-01T00:00:00Z");
    const lastUsedAt = new Date(now.getTime() - 10 * DAY_MS).toISOString();
    expect(daysUntilRemoval(lastUsedAt, RETENTION_DAYS, now)).toBe(20);
  });

  it("floors at 0 when used 40 days ago (past the 30-day window)", () => {
    const now = new Date("2026-02-01T00:00:00Z");
    const lastUsedAt = new Date(now.getTime() - 40 * DAY_MS).toISOString();
    expect(daysUntilRemoval(lastUsedAt, RETENTION_DAYS, now)).toBe(0);
  });

  it("returns the full retention window when used just now", () => {
    const now = new Date("2026-02-01T00:00:00Z");
    expect(daysUntilRemoval(now.toISOString(), RETENTION_DAYS, now)).toBe(30);
  });
});

// 2026-11-01 scale audit (W11): the media library loads 60 items per page and
// merges later pages / uploads / deletes client-side. These pure transforms
// carry the one invariant that matters: the rendered list never holds two items
// with the same id (a duplicate React key, and a visible double card).
describe("client-side library list transforms", () => {
  const item = (id: string, originalFilename = `${id}.png`) => ({ id, originalFilename });
  const ids = (list: Array<{ id: string }>) => list.map((i) => i.id);

  describe("appendMediaPage", () => {
    it("appends an older page beneath the rows already on screen, in order", () => {
      const out = appendMediaPage([item("a"), item("b")], [item("c"), item("d")]);
      expect(ids(out)).toEqual(["a", "b", "c", "d"]);
    });

    it("dedupes by id when a page repeats an item already on screen (an insert between pages)", () => {
      // An upload prepended locally ("new") can also come back on a later
      // page if the server order shifted; it must not render twice.
      const out = appendMediaPage([item("new"), item("a"), item("b")], [item("b"), item("c")]);
      expect(ids(out)).toEqual(["new", "a", "b", "c"]);
    });

    it("keeps the on-screen copy of a duplicated id (first wins)", () => {
      const onScreen = item("b", "on-screen.png");
      const out = appendMediaPage([item("a"), onScreen], [item("b", "from-page.png")]);
      expect(out[1]).toBe(onScreen);
    });

    it("dedupes repeats WITHIN the incoming page too", () => {
      const out = appendMediaPage([item("a")], [item("b"), item("b"), item("c")]);
      expect(ids(out)).toEqual(["a", "b", "c"]);
    });

    it("returns the existing rows when the page is empty, and the page when nothing is loaded", () => {
      expect(ids(appendMediaPage([item("a")], []))).toEqual(["a"]);
      expect(ids(appendMediaPage([], [item("a"), item("b")]))).toEqual(["a", "b"]);
    });

    it("does not mutate its inputs", () => {
      const existing = [item("a")];
      const page = [item("a"), item("b")];
      appendMediaPage(existing, page);
      expect(ids(existing)).toEqual(["a"]);
      expect(ids(page)).toEqual(["a", "b"]);
    });
  });

  describe("prependMediaItem", () => {
    it("puts a freshly uploaded item at the top (newest first)", () => {
      expect(ids(prependMediaItem([item("a"), item("b")], item("new")))).toEqual(["new", "a", "b"]);
    });

    it("never duplicates an item already in the list, moving the fresh copy to the top", () => {
      const fresh = item("b", "fresh.png");
      const out = prependMediaItem([item("a"), item("b", "stale.png"), item("c")], fresh);
      expect(ids(out)).toEqual(["b", "a", "c"]);
      expect(out[0]).toBe(fresh);
    });
  });

  describe("removeMediaItem", () => {
    it("removes a deleted item locally without touching the rest or their order", () => {
      expect(ids(removeMediaItem([item("a"), item("b"), item("c")], "b"))).toEqual(["a", "c"]);
    });

    it("is a no-op for an id that is not loaded (e.g. on a page not fetched yet)", () => {
      expect(ids(removeMediaItem([item("a"), item("b")], "zzz"))).toEqual(["a", "b"]);
    });
  });
});

// 2026-11-02 scale audit (correctness): the library posts the id of the workspace
// it was RENDERED for, so POST /api/media can refuse (409) an upload whose tab
// went stale after a workspace switch in another tab.
describe("buildMediaCreateBody", () => {
  const input = {
    blobUrl: "https://abc123.public.blob.vercel-storage.com/1700000000000-ab12cd34-cat.png",
    filename: "cat.png",
    mimeType: "image/png",
    sizeBytes: 1234,
    baseCaption: "hello",
    workspaceId: "ws-1",
  };

  it("includes the rendered workspaceId alongside the upload fields", () => {
    expect(buildMediaCreateBody(input)).toEqual({
      blobUrl: input.blobUrl,
      filename: "cat.png",
      mimeType: "image/png",
      sizeBytes: 1234,
      baseCaption: "hello",
      workspaceId: "ws-1",
    });
  });

  it("keeps the caption as typed (the server trims and caps it) and survives a JSON round trip", () => {
    const body = buildMediaCreateBody({ ...input, baseCaption: "  padded  " });

    expect(body.baseCaption).toBe("  padded  ");
    expect(JSON.parse(JSON.stringify(body))).toEqual(body);
  });
});

describe("toMediaItemDto — auto-fill state", () => {
  const video = { mimeType: "video/mp4" };

  it("says a video with no frames row is missing its frames", () => {
    expect(toMediaItemDto(makeSource({ ...video, videoFrames: null })).autoFillFrames).toBe("missing");
  });

  it("says a failed capture is failed", () => {
    const dto = toMediaItemDto(
      makeSource({ ...video, videoFrames: { captureFailedAt: new Date(), durationSec: null } }),
    );
    expect(dto.autoFillFrames).toBe("failed");
  });

  it("says a row without a failure is saved", () => {
    const dto = toMediaItemDto(makeSource({ ...video, videoFrames: { captureFailedAt: null, durationSec: 9 } }));
    expect(dto.autoFillFrames).toBe("saved");
  });

  it("leaves the field out for a photo and for a caller that did not read the row", () => {
    expect("autoFillFrames" in toMediaItemDto(makeSource({ videoFrames: null }))).toBe(false);
    expect("autoFillFrames" in toMediaItemDto(makeSource(video))).toBe(false);
  });

  it("marks a file left out of auto-fill", () => {
    expect(toMediaItemDto(makeSource()).leftOutOfAutoFill).toBe(false);
    expect(toMediaItemDto(makeSource({ autoFillSkippedAt: new Date() })).leftOutOfAutoFill).toBe(true);
  });
});
