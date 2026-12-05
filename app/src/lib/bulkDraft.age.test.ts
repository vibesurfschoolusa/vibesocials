import { describe, expect, it } from "vitest";

import {
  bulkDraftKey,
  bulkDraftOfferText,
  bulkDraftRestoredText,
  bulkDraftToKeep,
  BULK_SOME_NOT_KEPT_TEXT,
  BULK_TOO_OLD_TEXT,
  openBulkDraft,
  readBulkDraft,
  removeBulkDrafts,
  saveBulkDraft,
  sweepBulkDrafts,
  type BulkDraftBatch,
  type BulkDraftRowInput,
} from "./bulkDraft";

/**
 * R106-A L1: the age limit is each row's own: a row past it (its file may be
 * swept) is dropped and the rest come back. R107-A: what couldn't be kept is
 * one sticky fact, said without a number. A batch whose every row is too old
 * goes, and the page says so once.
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
  it("only the rows past the limit go; the rest come back; the batch notes that some couldn't be kept", () => {
    const store = memoryStorage();
    const rows = [...Array.from({ length: 4 }, () => row(monday)), ...Array.from({ length: 8 }, () => row(friday))];
    saveBulkDraft(store, KEY, bulkDraftToKeep(rows, batch, friday)!);
    const opened = openBulkDraft(store, KEY, NOW, MAX_AGE);
    expect(opened.draft?.rows).toHaveLength(8);
    expect(opened.draft?.someNotKept).toBe(true);
    expect(opened.expired).toBe(false);
    // Kept without them.
    expect(readBulkDraft(store, KEY, NOW, MAX_AGE)?.rows).toHaveLength(8);
  });

  it("the offer and restore lines say some posts couldn't be kept, without a number", () => {
    const store = memoryStorage();
    saveBulkDraft(store, KEY, bulkDraftToKeep([row(monday), row(friday), row(friday, { upload: "working", blob: null })], batch, friday)!);
    const draft = readBulkDraft(store, KEY, NOW, MAX_AGE)!;
    expect(bulkDraftOfferText(draft, new Date(NOW))).toContain(BULK_SOME_NOT_KEPT_TEXT);
    expect(bulkDraftRestoredText(draft)).toBe(`Your unsent post is back. ${BULK_SOME_NOT_KEPT_TEXT}`);
  });

  it("a finished upload past the limit while the page is open is left out and noted", () => {
    const kept = bulkDraftToKeep([row(NOW - MAX_AGE - 1), row(NOW)], batch, NOW, { maxAgeMs: MAX_AGE })!;
    expect(kept.rows).toHaveLength(1);
    expect(kept.someNotKept).toBe(true);
  });
});

describe("a batch whose every row is too old", () => {
  it("is removed, and the page is told to say so once", () => {
    const store = memoryStorage();
    saveBulkDraft(store, KEY, bulkDraftToKeep([row(monday), row(monday), row(monday)], batch, monday)!);
    expect(openBulkDraft(store, KEY, NOW, MAX_AGE)).toEqual({ draft: null, expired: true });
    expect(store.map.has(KEY)).toBe(false);
    expect(openBulkDraft(store, KEY, NOW, MAX_AGE)).toEqual({ draft: null, expired: false });
    expect(BULK_TOO_OLD_TEXT).not.toMatch(/\d/);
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

// R106-A fix round 2.
// R106-A fix round 2: markers per workspace and person.
describe("an all-too-old batch swept from another workspace's page", () => {
  const OTHER = bulkDraftKey("ws-2", "user-1");

  it("leaves a marker with only the fact and its time, which its own page says once and removes", () => {
    const store = memoryStorage();
    saveBulkDraft(store, OTHER, bulkDraftToKeep([row(monday), row(monday, { upload: "working", blob: null })], batch, monday)!);
    sweepBulkDrafts(store, NOW, MAX_AGE);
    expect(JSON.parse(store.map.get(OTHER)!)).toEqual({ tooOld: true, at: NOW });
    expect(openBulkDraft(store, OTHER, NOW + HOUR, MAX_AGE)).toEqual({ draft: null, expired: true });
    expect(store.map.has(OTHER)).toBe(false);
  });

  it("a marker past the age limit goes without a word", () => {
    const store = memoryStorage();
    store.setItem(OTHER, JSON.stringify({ tooOld: true, at: NOW - MAX_AGE - 1 }));
    expect(openBulkDraft(store, OTHER, NOW, MAX_AGE)).toEqual({ draft: null, expired: false });
    expect(store.map.has(OTHER)).toBe(false);
    store.setItem(OTHER, JSON.stringify({ tooOld: true, at: NOW - MAX_AGE - 1 }));
    sweepBulkDrafts(store, NOW, MAX_AGE);
    expect(store.map.has(OTHER)).toBe(false);
  });

  it("a marker is kept by the sweep while it is young", () => {
    const store = memoryStorage();
    store.setItem(OTHER, JSON.stringify({ tooOld: true, at: NOW - HOUR }));
    sweepBulkDrafts(store, NOW, MAX_AGE);
    expect(store.map.has(OTHER)).toBe(true);
  });
});

describe("covers chosen from a file", () => {
  it("are kept on their rows: a dropped row's cover is not announced", () => {
    const store = memoryStorage();
    const file = { name: "c.jpg" } as unknown as File;
    const video = { mimeType: "video/mp4" };
    saveBulkDraft(
      store,
      KEY,
      bulkDraftToKeep([row(monday, { ...video, cover: { kind: "upload", file } }), row(friday, video)], batch, friday)!,
    );
    const draft = readBulkDraft(store, KEY, NOW, MAX_AGE)!;
    expect(draft.rows.map((one) => one.coverFromFile)).toEqual([false]);
    expect(bulkDraftOfferText(draft, new Date(NOW))).not.toContain("cover");
  });
});
