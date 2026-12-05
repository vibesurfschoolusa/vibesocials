import { describe, expect, it } from "vitest";

import {
  bulkDraftKey,
  bulkDraftOfferText,
  bulkDraftRestoredText,
  bulkDraftToKeep,
  bulkDraftTooOldText,
  openBulkDraft,
  readBulkDraft,
  removeBulkDrafts,
  saveBulkDraft,
  type BulkDraftBatch,
  type BulkDraftRowInput,
} from "./bulkDraft";

/**
 * R106-A L1: the age limit is each row's own: a row past it (its file may be
 * swept) is dropped, the rest come back, and the lines count the dropped ones
 * truthfully, apart from uploads that never finished. A batch whose every row
 * is too old goes, and the page says so once.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-13T15:00:00Z");
const MAX_AGE = 6 * DAY;
const KEY = bulkDraftKey("ws-1", "user-1");

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
  };
}

let ids = 0;
function row(uploadedAt: number, over: Partial<BulkDraftRowInput> = {}): BulkDraftRowInput {
  ids += 1;
  return {
    id: `row-${ids}`,
    fileName: "a.jpg",
    mimeType: "image/jpeg",
    upload: "done",
    blob: { url: `https://blob.example/${ids}.jpg`, filename: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    uploadedAt,
    mediaItemId: null,
    caption: `Caption ${ids}`,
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
const monday = NOW - 6 * DAY - HOUR;
const friday = NOW - 2 * DAY;

describe("a mixed-age batch", () => {
  it("only the rows past the limit go; the rest come back; they are counted apart", () => {
    const store = memoryStorage();
    const rows = [...Array.from({ length: 4 }, () => row(monday)), ...Array.from({ length: 8 }, () => row(friday))];
    saveBulkDraft(store, KEY, bulkDraftToKeep(rows, batch, friday)!);
    const opened = openBulkDraft(store, KEY, NOW, MAX_AGE);
    expect(opened.draft?.rows).toHaveLength(8);
    expect(opened.draft?.tooOld).toBe(4);
    expect(opened.draft?.notKept).toBe(0);
    expect(opened.expiredRows).toBe(0);
    // Kept without them, so they are not counted twice.
    expect(readBulkDraft(store, KEY, NOW, MAX_AGE)?.rows).toHaveLength(8);
    expect(readBulkDraft(store, KEY, NOW, MAX_AGE)?.tooOld).toBe(4);
  });

  it("the offer and restore lines say they are too old, not that they didn't finish uploading", () => {
    const store = memoryStorage();
    saveBulkDraft(store, KEY, bulkDraftToKeep([row(monday), row(friday), row(friday, { upload: "working", blob: null })], batch, friday)!);
    const draft = readBulkDraft(store, KEY, NOW, MAX_AGE)!;
    const offer = bulkDraftOfferText(draft, new Date(NOW));
    expect(offer).toContain("1 file hadn't finished uploading and must be added again.");
    expect(offer).toContain("1 file is too old to restore and must be added again.");
    expect(bulkDraftRestoredText(1, draft.notKept, draft.coversLost, draft.tooOld)).toBe(
      "Your unsent post is back. 1 file hadn't finished uploading, so it isn't: choose it again. 1 file is too old to restore and must be added again.",
    );
    expect(bulkDraftRestoredText(5, 0, 0, 3)).toBe("Your 5 unsent posts are back. 3 files are too old to restore and must be added again.");
  });

  it("a finished upload past the limit while the page is open is counted as too old, not unfinished", () => {
    const kept = bulkDraftToKeep([row(NOW - MAX_AGE - 1), row(NOW)], batch, NOW, { maxAgeMs: MAX_AGE })!;
    expect(kept.tooOld).toBe(1);
    expect(kept.notKept).toBe(0);
  });

  it("the unfinished upload sentence is unchanged", () => {
    const kept = bulkDraftToKeep([row(NOW), row(NOW, { upload: "working", blob: null }), row(NOW, { upload: "failed", blob: null })], batch, NOW)!;
    expect(kept.notKept).toBe(2);
    expect(bulkDraftRestoredText(1, 2)).toBe(
      "Your unsent post is back. 2 files hadn't finished uploading, so they aren't: choose them again.",
    );
  });
});

describe("a batch whose every row is too old", () => {
  it("is removed, and the page is told how many posts it held", () => {
    const store = memoryStorage();
    saveBulkDraft(store, KEY, bulkDraftToKeep([row(monday), row(monday), row(monday)], batch, monday)!);
    expect(openBulkDraft(store, KEY, NOW, MAX_AGE)).toEqual({ draft: null, expiredRows: 3 });
    expect(store.map.has(KEY)).toBe(false);
    expect(openBulkDraft(store, KEY, NOW, MAX_AGE)).toEqual({ draft: null, expiredRows: 0 });
    expect(bulkDraftTooOldText(3)).toBe("The 3 unsent posts kept from Add many are too old to restore. Add their files again.");
    expect(bulkDraftTooOldText(1)).toBe("The unsent post kept from Add many is too old to restore. Add its file again.");
  });
});

describe("removeBulkDrafts", () => {
  const filled = () => {
    const store = memoryStorage();
    for (const key of [bulkDraftKey("ws-1", "u-1"), bulkDraftKey("ws-2", "u-1"), bulkDraftKey("ws-1", "u-2"), "vs:bulk-draft:v9:ws-3:u-1", "other"]) {
      store.setItem(key, "{}");
    }
    return store;
  };

  it("a person's keys, in every workspace and version", () => {
    const store = filled();
    removeBulkDrafts(store, { userId: "u-1" });
    expect([...store.map.keys()].sort()).toEqual([bulkDraftKey("ws-1", "u-2"), "other"].sort());
  });

  it("a workspace's keys, for every person", () => {
    const store = filled();
    removeBulkDrafts(store, { workspaceId: "ws-1" });
    expect([...store.map.keys()].sort()).toEqual([bulkDraftKey("ws-2", "u-1"), "vs:bulk-draft:v9:ws-3:u-1", "other"].sort());
  });

  it("storage that throws or none: nothing thrown", () => {
    const throwing = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {
        throw new Error("denied");
      },
      get length(): number {
        throw new Error("denied");
      },
      key: () => null,
    };
    expect(() => removeBulkDrafts(throwing, { userId: "u-1" })).not.toThrow();
    expect(() => removeBulkDrafts(null, { workspaceId: "ws-1" })).not.toThrow();
  });
});
