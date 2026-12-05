import { describe, expect, it } from "vitest";

import {
  BULK_COVER_NOT_BACK_TEXT,
  BULK_LEGACY_COVERS_TEXT,
  BULK_SOME_NOT_KEPT_TEXT,
  BULK_TOO_OLD_TEXT,
  bulkDraftKey,
  bulkDraftOfferText,
  bulkDraftRestoredText,
  bulkDraftToKeep,
  openBulkDraft,
  readBulkDraft,
  saveBulkDraft,
  sweepBulkDrafts,
  type BulkDraftBatch,
  type BulkDraftRowInput,
} from "./bulkDraft";

/**
 * R107-A: the kept batch stopped counting. Four review rounds each found a
 * count carried wrongly across trims, saves, markers or the previous format.
 * It now keeps its restorable rows and one sticky fact, "some posts couldn't
 * be kept", set whenever a row is left out or dropped and never cleared until
 * the batch goes; a legacy batch's file covers become a second sticky fact;
 * a row's own file cover is said on that row. No line names a number of
 * posts, files or covers.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-13T15:00:00Z");
const MAX_AGE = 6 * DAY;
const KEY = bulkDraftKey("ws-1", "user-1");
/** A count of posts, files or covers in a line ("8 posts", "1 file", "2 covers"). */
const COUNTED = /\b\d+ (unsent )?(posts?|files?|covers?)\b/;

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

describe("the R107 traces", () => {
  it("12 kept, trimmed twice, then all too old: every line says it without a number", () => {
    const store = memoryStorage();
    const first = NOW - 8 * DAY;
    const second = NOW - 7 * DAY;
    const third = NOW - 6 * DAY + HOUR;
    const rows = [first, second, third].flatMap((at) => Array.from({ length: 4 }, () => row(at)));
    saveBulkDraft(store, KEY, bulkDraftToKeep(rows, batch, third)!);

    // First trim: the Monday rows go.
    const once = readBulkDraft(store, KEY, first + MAX_AGE + 1, MAX_AGE)!;
    expect(once.rows).toHaveLength(8);
    expect(once.someNotKept).toBe(true);
    // Second trim: the Tuesday rows go too; the fact stays.
    const twice = readBulkDraft(store, KEY, second + MAX_AGE + 1, MAX_AGE)!;
    expect(twice.rows).toHaveLength(4);
    expect(twice.someNotKept).toBe(true);
    const offer = bulkDraftOfferText(twice, new Date(NOW));
    expect(offer).toContain(BULK_SOME_NOT_KEPT_TEXT);
    expect(offer).not.toMatch(COUNTED);

    // Then all too old: removed, and said without a number.
    expect(openBulkDraft(store, KEY, third + MAX_AGE + 1, MAX_AGE)).toEqual({ draft: null, expired: true });
    expect(store.map.has(KEY)).toBe(false);
    expect(BULK_TOO_OLD_TEXT).toBe("Posts you kept in Add many here were too old to restore. Add them again.");
    expect(BULK_TOO_OLD_TEXT).not.toMatch(/\d/);
  });

  it("a legacy batch with a file cover: read, trimmed, read again: the cover line is still shown", () => {
    const store = memoryStorage();
    const kept = bulkDraftToKeep([row(NOW - 7 * DAY), row(NOW - DAY), row(NOW - DAY)], batch, NOW - DAY)!;
    // The release before per-row covers: counts on the batch, no fact on the rows.
    const legacy = {
      savedAt: kept.savedAt,
      batch: kept.batch,
      notKept: 0,
      tooOld: 0,
      coversLost: 1,
      rows: kept.rows.map((one) => {
        const rest: Record<string, unknown> = { ...one };
        delete rest.coverFromFile;
        return rest;
      }),
    };
    store.setItem(KEY, JSON.stringify(legacy));
    const trimmed = readBulkDraft(store, KEY, NOW, MAX_AGE)!;
    expect(trimmed.rows).toHaveLength(2);
    expect(trimmed.legacyCoversLost).toBe(true);
    const again = readBulkDraft(store, KEY, NOW + HOUR, MAX_AGE)!;
    expect(again.legacyCoversLost).toBe(true);
    expect(bulkDraftOfferText(again, new Date(NOW))).toContain(BULK_LEGACY_COVERS_TEXT);
    expect(bulkDraftRestoredText(again)).toContain(BULK_LEGACY_COVERS_TEXT);
    expect(BULK_LEGACY_COVERS_TEXT).toBe("Some covers aren't back: choose them again on their posts.");
  });
});

describe("one fact for every post that couldn't be kept", () => {
  it("an unfinished upload and a too-old row: one line", () => {
    const draft = bulkDraftToKeep(
      [row(NOW), row(NOW, { upload: "working", blob: null }), row(NOW - MAX_AGE - 1)],
      batch,
      NOW,
      { maxAgeMs: MAX_AGE },
    )!;
    expect(draft.someNotKept).toBe(true);
    const offer = bulkDraftOfferText(draft, new Date(NOW));
    expect(offer.split(BULK_SOME_NOT_KEPT_TEXT)).toHaveLength(2);
    expect(offer).not.toMatch(COUNTED);
    const restored = bulkDraftRestoredText(draft);
    expect(restored.split(BULK_SOME_NOT_KEPT_TEXT)).toHaveLength(2);
    expect(BULK_SOME_NOT_KEPT_TEXT).toBe(
      "Some posts from this batch couldn't be kept (too old, or not finished uploading). Add those again.",
    );
  });

  it("every row kept: no such line", () => {
    const draft = bulkDraftToKeep([row(NOW)], batch, NOW, { maxAgeMs: MAX_AGE })!;
    expect(draft.someNotKept).toBe(false);
    expect(bulkDraftOfferText(draft, new Date(NOW))).not.toContain(BULK_SOME_NOT_KEPT_TEXT);
    expect(bulkDraftRestoredText(draft)).toBe("Your unsent post is back.");
  });

  it("the fact carried from a restored batch stays on the page's next saves", () => {
    const draft = bulkDraftToKeep([row(NOW)], batch, NOW, { sticky: { someNotKept: true, legacyCoversLost: true } })!;
    expect(draft).toMatchObject({ someNotKept: true, legacyCoversLost: true });
  });

  it("the previous release's numbers set the fact, and are never written again", () => {
    const store = memoryStorage();
    const kept = bulkDraftToKeep([row(NOW)], batch, NOW)!;
    store.setItem(KEY, JSON.stringify({ ...kept, someNotKept: undefined, notKept: 2, tooOld: 0, coversLost: 0 }));
    const read = readBulkDraft(store, KEY, NOW, MAX_AGE)!;
    expect(read.someNotKept).toBe(true);
    saveBulkDraft(store, KEY, read);
    const written = JSON.parse(store.map.get(KEY)!) as Record<string, unknown>;
    expect(written).not.toHaveProperty("notKept");
    expect(written).not.toHaveProperty("tooOld");
    expect(written).not.toHaveProperty("coversLost");
  });

  it("the restore line names no number", () => {
    const two = bulkDraftToKeep([row(NOW), row(NOW), row(NOW, { upload: "failed", blob: null })], batch, NOW)!;
    expect(bulkDraftRestoredText(two)).toBe(`Your unsent posts are back. ${BULK_SOME_NOT_KEPT_TEXT}`);
    expect(bulkDraftOfferText(two, new Date(NOW))).not.toMatch(COUNTED);
  });
});

describe("a row's own file cover", () => {
  it("is kept on that row, and the row's note says its cover isn't back", () => {
    const file = { name: "c.jpg" } as unknown as File;
    const draft = bulkDraftToKeep([row(NOW, { mimeType: "video/mp4", cover: { kind: "upload", file } }), row(NOW)], batch, NOW)!;
    expect(draft.rows.map((one) => one.coverFromFile)).toEqual([true, false]);
    expect(draft.legacyCoversLost).toBe(false);
    expect(bulkDraftOfferText(draft, new Date(NOW))).not.toContain("cover");
    expect(BULK_COVER_NOT_BACK_TEXT).toBe("This post's cover was chosen from a file and isn't back. Choose it again.");
  });
});

// R107-A fix round 1: a restored row comes back with the default cover; its note is what says the file cover is gone.
describe("a restored row's cover note", () => {
  it("is kept on the next save, so a second reload still shows it", () => {
    const store = memoryStorage();
    const restored = row(NOW, { mimeType: "video/mp4", cover: { kind: "default" }, coverNote: "This post's cover was chosen from a file and isn't back. Choose it again." });
    saveBulkDraft(store, KEY, bulkDraftToKeep([restored], batch, NOW)!);
    expect(readBulkDraft(store, KEY, NOW, MAX_AGE)?.rows[0].coverFromFile).toBe(true);
  });

  it("cleared (a cover chosen on that row): not kept", () => {
    const chosen = row(NOW, { mimeType: "video/mp4", cover: { kind: "frame", timeMs: 1000 }, coverNote: null });
    expect(bulkDraftToKeep([chosen], batch, NOW)?.rows[0].coverFromFile).toBe(false);
  });
});

describe("the marker a sweep leaves", () => {
  it("holds only the fact and its time: no content, no numbers", () => {
    const store = memoryStorage();
    const other = bulkDraftKey("ws-2", "user-1");
    saveBulkDraft(store, other, bulkDraftToKeep([row(NOW - 7 * DAY), row(NOW - 7 * DAY)], batch, NOW - 7 * DAY)!);
    sweepBulkDrafts(store, NOW, MAX_AGE);
    expect(JSON.parse(store.map.get(other)!)).toEqual({ tooOld: true, at: NOW });
    expect(openBulkDraft(store, other, NOW + HOUR, MAX_AGE)).toEqual({ draft: null, expired: true });
    expect(store.map.has(other)).toBe(false);
  });

  it("a marker of the previous release (with counts) is still said once", () => {
    const store = memoryStorage();
    store.setItem(KEY, JSON.stringify({ tooOld: true, posts: 2, notKept: 1, at: NOW - HOUR }));
    expect(openBulkDraft(store, KEY, NOW, MAX_AGE)).toEqual({ draft: null, expired: true });
  });
});
