import { describe, expect, it } from "vitest";

import {
  BULK_WRITE_AGAIN_LOST_TEXT,
  bulkDraftKey,
  bulkDraftToKeep,
  clearBulkDraftIfSavedAt,
  readBulkDraft,
  removeSentFromBulkDraft,
  saveBulkDraft,
  type BulkDraftBatch,
  type BulkDraftRowInput,
} from "./bulkDraft";

/**
 * R105-A fix round 3: the server creates a post once per row (its id is the
 * post's key), so the kept batch works as Create's draft: the last tab to
 * change it keeps it, a sent row leaves it whichever tab wrote it, a page
 * clears only the batch it wrote, a failed save leaves no stale copy, and an
 * unfinished Write again is said.
 */

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-12-05T15:00:00Z");
const MAX_AGE = 6 * 24 * HOUR;
const KEY = bulkDraftKey("ws-1", "user-1");

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    full: false,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (this.full) throw new Error("QuotaExceededError");
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

function row(id: string, over: Partial<BulkDraftRowInput> = {}): BulkDraftRowInput {
  return {
    id,
    fileName: "a.jpg",
    mimeType: "image/jpeg",
    upload: "done",
    blob: { url: `https://blob.example/${id}.jpg`, filename: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    uploadedAt: NOW - HOUR,
    mediaItemId: null,
    caption: `Caption ${id}`,
    captionStatus: "done",
    captionError: null,
    altText: "",
    altTextAsked: true,
    altTextWriting: false,
    durationSec: undefined,
    videoWidth: null,
    cover: { kind: "default" },
    when: "",
    whenSetByHand: false,
    postId: null,
    uncertain: false,
    uncertainMode: null,
    sending: false,
    ...over,
  };
}
const batch: BulkDraftBatch = {
  deselected: [],
  youtubePrivacy: "public",
  googleMetadata: { postType: "update" },
  instagramPlacement: { placement: "feed", returnedToFeed: false },
  facebookPlacement: { placement: "feed", returnedToFeed: false },
  timeOfDay: "18:00",
  everyDays: 1,
  firstDay: "",
  useSlots: false,
};

describe("a sent row leaves the kept batch, whichever tab wrote it", () => {
  it("only that row goes", () => {
    const store = memoryStorage();
    saveBulkDraft(store, KEY, bulkDraftToKeep([row("a"), row("b"), row("c")], batch, NOW)!);
    expect(removeSentFromBulkDraft(store, KEY, "b")).toBe(true);
    expect(readBulkDraft(store, KEY, NOW, MAX_AGE)?.rows.map((one) => one.id)).toEqual(["a", "c"]);
    expect(removeSentFromBulkDraft(store, KEY, "b")).toBe(false);
  });

  it("the last row sent: the kept batch goes", () => {
    const store = memoryStorage();
    saveBulkDraft(store, KEY, bulkDraftToKeep([row("a")], batch, NOW)!);
    removeSentFromBulkDraft(store, KEY, "a");
    expect(store.map.has(KEY)).toBe(false);
  });

  it("storage unavailable: nothing thrown", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(removeSentFromBulkDraft(blocked, KEY, "a")).toBe(false);
    expect(removeSentFromBulkDraft(null, KEY, "a")).toBe(false);
  });
});

describe("a page clears only the batch it wrote", () => {
  it("as Create's draft: by the time it was saved", () => {
    const store = memoryStorage();
    const mine = bulkDraftToKeep([row("a")], batch, NOW)!;
    saveBulkDraft(store, KEY, mine);
    const theirs = bulkDraftToKeep([row("b")], batch, NOW + 1000)!;
    saveBulkDraft(store, KEY, theirs);
    expect(clearBulkDraftIfSavedAt(store, KEY, mine.savedAt)).toBe(false);
    expect(store.map.has(KEY)).toBe(true);
    expect(clearBulkDraftIfSavedAt(store, KEY, theirs.savedAt)).toBe(true);
    expect(store.map.has(KEY)).toBe(false);
    expect(clearBulkDraftIfSavedAt(store, KEY, null)).toBe(false);
  });
});

describe("a failed save", () => {
  it("removes the key, so no older copy holding rows sent since is offered", () => {
    const store = memoryStorage();
    expect(saveBulkDraft(store, KEY, bulkDraftToKeep([row("a"), row("b")], batch, NOW)!)).toBe(true);
    store.full = true;
    expect(saveBulkDraft(store, KEY, bulkDraftToKeep([row("b")], batch, NOW)!)).toBe(false);
    expect(store.map.has(KEY)).toBe(false);
    expect(saveBulkDraft(null, KEY, bulkDraftToKeep([row("b")], batch, NOW)!)).toBe(false);
  });
});

describe("what a kept row holds", () => {
  it("its own id, the post's key", () => {
    expect(bulkDraftToKeep([row("row-77")], batch, NOW)?.rows[0].id).toBe("row-77");
  });

  it("a Write again still running: the earlier caption, marked, not written over on its own", () => {
    const kept = bulkDraftToKeep([row("a", { caption: "Earlier", captionStatus: "writing", captionOverwrite: true })], batch, NOW)!;
    expect(kept.rows[0]).toMatchObject({ caption: "Earlier", captionStatus: "done", writeAgainLost: true });
    const first = bulkDraftToKeep([row("b", { caption: "", captionStatus: "writing" })], batch, NOW)!;
    expect(first.rows[0]).toMatchObject({ captionStatus: "waiting", writeAgainLost: false });
    expect(BULK_WRITE_AGAIN_LOST_TEXT).toBe(
      "The new caption wasn't finished when the page closed, so this is the earlier one. Press Write again for a new one.",
    );
  });
});
