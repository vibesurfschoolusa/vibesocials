import { describe, expect, it } from "vitest";

import {
  BULK_DRAFT_SAFE_MARGIN_MS,
  bulkDraftKey,
  bulkDraftMaxAgeMs,
  bulkDraftOfferText,
  bulkDraftRestoredText,
  bulkDraftToKeep,
  clearBulkDraft,
  readBulkDraft,
  saveBulkDraft,
  sweepBulkDrafts,
  type BulkDraftBatch,
  type BulkDraftRowInput,
} from "./bulkDraft";
import { SIGNED_IN_UPLOAD_MIN_AGE_MS } from "@/server/jobs/orphanBlobSweep";

/**
 * R105-A: Add many keeps the unsent batch in this browser (rows whose upload
 * finished), so an iOS tab reload doesn't lose the uploads.
 */

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-12-05T15:00:00Z");
const MAX_AGE = bulkDraftMaxAgeMs(SIGNED_IN_UPLOAD_MIN_AGE_MS);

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
const throwing = {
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

let rowIds = 0;
function row(over: Partial<BulkDraftRowInput> = {}): BulkDraftRowInput {
  rowIds += 1;
  return {
    id: `row-${rowIds}`,
    fileName: "a.jpg",
    mimeType: "image/jpeg",
    upload: "done",
    blob: { url: "https://blob.example/a.jpg", filename: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    uploadedAt: NOW - HOUR,
    mediaItemId: null,
    caption: "Waves",
    captionStatus: "done",
    captionError: null,
    altText: "A wave",
    altTextAsked: true,
    altTextWriting: false,
    durationSec: undefined,
    videoWidth: null,
    cover: { kind: "default" },
    when: "2026-12-06T18:00",
    whenSetByHand: false,
    postId: null,
    uncertain: false,
    uncertainMode: null,
    sending: false,
    ...over,
  };
}
const batch: BulkDraftBatch = {
  deselected: ["youtube"],
  youtubePrivacy: "unlisted",
  googleMetadata: { postType: "update", button: { type: "BOOK", url: "https://example.com" } },
  instagramPlacement: { placement: "both", returnedToFeed: false },
  facebookPlacement: { placement: "feed", returnedToFeed: false },
  timeOfDay: "09:30",
  everyDays: 2,
  firstDay: "2026-12-07",
  useSlots: false,
};
const key = bulkDraftKey("ws-1", "user-1");

describe("bulkDraft", () => {
  it("the age limit is the orphan sweep's window less a safe margin", () => {
    expect(MAX_AGE).toBe(SIGNED_IN_UPLOAD_MIN_AGE_MS - BULK_DRAFT_SAFE_MARGIN_MS);
    expect(BULK_DRAFT_SAFE_MARGIN_MS).toBeGreaterThan(0);
    expect(MAX_AGE).toBeGreaterThan(0);
  });

  it("keeps finished uploads with their captions, times, covers, alt text and the batch's choices", () => {
    const store = memoryStorage();
    const video = row({
      fileName: "b.mp4",
      mimeType: "video/mp4",
      blob: { url: "https://blob.example/b.mp4", filename: "b.mp4", mimeType: "video/mp4", sizeBytes: 99 },
      durationSec: 12,
      videoWidth: 1080,
      cover: { kind: "frame", timeMs: 1500 },
      when: "2026-12-08T10:00",
      whenSetByHand: true,
      altText: "",
    });
    const draft = bulkDraftToKeep([row(), video], batch, NOW);
    expect(draft).not.toBeNull();
    saveBulkDraft(store, key, draft!);
    const back = readBulkDraft(store, key, NOW + HOUR, MAX_AGE);
    expect(back?.rows).toHaveLength(2);
    expect(back?.rows[0]).toMatchObject({ caption: "Waves", altText: "A wave", blob: { url: "https://blob.example/a.jpg" } });
    expect(back?.rows[1]).toMatchObject({
      cover: { kind: "frame", timeMs: 1500 },
      durationSec: 12,
      when: "2026-12-08T10:00",
      whenSetByHand: true,
    });
    expect(back?.batch).toEqual(batch);
    expect(back?.notKept).toBe(0);
  });

  it("a row still uploading or failed is not kept, and is counted", () => {
    const draft = bulkDraftToKeep(
      [row(), row({ upload: "working", blob: null, uploadedAt: undefined }), row({ upload: "failed", blob: null }), row({ upload: "queued", blob: null })],
      batch,
      NOW,
    );
    expect(draft?.rows).toHaveLength(1);
    expect(draft?.notKept).toBe(3);
  });

  it("a created row is not kept; a row being sent is kept as one whose answer was unclear", () => {
    const draft = bulkDraftToKeep(
      [row({ postId: "p-1" }), row({ sending: true }), row({ caption: "Still to send" })],
      { ...batch },
      NOW,
      { sendingMode: "schedule" },
    );
    expect(draft?.rows).toHaveLength(2);
    expect(draft?.rows[0]).toMatchObject({ uncertain: true, uncertainMode: "schedule" });
    expect(draft?.rows[1]).toMatchObject({ uncertain: false, caption: "Still to send" });
    expect(draft?.notKept).toBe(0);
  });

  it("nothing to keep when every row is created, or none finished uploading", () => {
    expect(bulkDraftToKeep([row({ postId: "p" })], batch, NOW)).toBeNull();
    expect(bulkDraftToKeep([row({ upload: "working", blob: null })], batch, NOW)).toBeNull();
    expect(bulkDraftToKeep([], batch, NOW)).toBeNull();
  });

  it("a caption or description still being written comes back to be written again", () => {
    const draft = bulkDraftToKeep([row({ captionStatus: "writing", altTextAsked: true, altTextWriting: true })], batch, NOW);
    expect(draft?.rows[0]).toMatchObject({ captionStatus: "waiting", altTextAsked: false });
  });

  // Fix round 1: a cover chosen from a file is uploaded only when its post is
  // sent (uploadCoverImage in the form), so a kept row never has its address.
  // The row comes back with the default cover, and the cover is counted.
  it("a cover chosen from a file goes back to the default and is counted, never silently", () => {
    const file = { name: "c.jpg" } as unknown as File;
    const video = { mimeType: "video/mp4" };
    const draft = bulkDraftToKeep(
      [row({ ...video, cover: { kind: "upload", file } }), row({ ...video, cover: { kind: "upload", file } }), row(video)],
      batch,
      NOW,
    );
    expect(draft?.rows.map((one) => one.cover)).toEqual([{ kind: "default" }, { kind: "default" }, { kind: "default" }]);
    expect(draft?.coversLost).toBe(2);
    expect(bulkDraftToKeep([row(video)], batch, NOW)?.coversLost).toBe(0);
  });

  it("a cover picked from the video's frames is kept as that frame", () => {
    const draft = bulkDraftToKeep([row({ mimeType: "video/mp4", cover: { kind: "frame", timeMs: 2500 } })], batch, NOW);
    expect(draft?.rows[0].cover).toEqual({ kind: "frame", timeMs: 2500 });
    expect(draft?.coversLost).toBe(0);
  });

  it("the file cover count survives storage", () => {
    const store = memoryStorage();
    const file = { name: "c.jpg" } as unknown as File;
    saveBulkDraft(store, key, bulkDraftToKeep([row({ mimeType: "video/mp4", cover: { kind: "upload", file } })], batch, NOW)!);
    expect(readBulkDraft(store, key, NOW, MAX_AGE)?.coversLost).toBe(1);
  });

  it("another workspace or person reads nothing", () => {
    const store = memoryStorage();
    saveBulkDraft(store, key, bulkDraftToKeep([row()], batch, NOW)!);
    expect(readBulkDraft(store, bulkDraftKey("ws-2", "user-1"), NOW, MAX_AGE)).toBeNull();
    expect(readBulkDraft(store, bulkDraftKey("ws-1", "user-2"), NOW, MAX_AGE)).toBeNull();
    expect(readBulkDraft(store, key, NOW, MAX_AGE)).not.toBeNull();
  });

  // R106-A: each row by its own upload time; a batch goes only when none is left.
  it("a row whose upload is past the limit is dropped; a batch with none left is removed", () => {
    const store = memoryStorage();
    const mixed = bulkDraftToKeep([row({ uploadedAt: NOW - MAX_AGE - 1 }), row({ uploadedAt: NOW })], batch, NOW);
    saveBulkDraft(store, key, mixed!);
    expect(readBulkDraft(store, key, NOW, MAX_AGE)).toMatchObject({ rows: [{ uploadedAt: NOW }], tooOld: 1 });
    const old = bulkDraftToKeep([row({ uploadedAt: NOW - MAX_AGE - 1 })], batch, NOW);
    saveBulkDraft(store, key, old!);
    expect(readBulkDraft(store, key, NOW, MAX_AGE)).toBeNull();
    expect(store.map.has(key)).toBe(false);
    const fresh = bulkDraftToKeep([row({ uploadedAt: NOW - MAX_AGE + HOUR })], batch, NOW);
    saveBulkDraft(store, key, fresh!);
    expect(readBulkDraft(store, key, NOW, MAX_AGE)).not.toBeNull();
  });

  it("a row past the limit is never kept, even on a page left open", () => {
    const draft = bulkDraftToKeep([row({ uploadedAt: NOW - MAX_AGE - 1 }), row()], batch, NOW, { maxAgeMs: MAX_AGE });
    expect(draft?.rows).toHaveLength(1);
    // R106-A: counted as too old, not as an upload that never finished.
    expect(draft?.notKept).toBe(0);
    expect(draft?.tooOld).toBe(1);
  });

  it("Add many opening removes other workspaces' batches past the limit, and keeps fresh ones", () => {
    const store = memoryStorage();
    const other = bulkDraftKey("ws-9", "user-9");
    saveBulkDraft(store, other, bulkDraftToKeep([row({ uploadedAt: NOW - MAX_AGE - 1 })], batch, NOW)!);
    saveBulkDraft(store, key, bulkDraftToKeep([row()], batch, NOW)!);
    sweepBulkDrafts(store, NOW, MAX_AGE);
    // R106-A fix round 2: its content goes; a marker of counts stays for its own page to say once.
    expect(JSON.parse(store.map.get(other)!)).toEqual({ tooOld: true, posts: 1, notKept: 0, at: NOW });
    expect(store.map.has(key)).toBe(true);
  });

  it("storage that throws: nothing is kept and nothing breaks", () => {
    expect(() => saveBulkDraft(throwing, key, bulkDraftToKeep([row()], batch, NOW)!)).not.toThrow();
    expect(readBulkDraft(throwing, key, NOW, MAX_AGE)).toBeNull();
    expect(() => clearBulkDraft(throwing, key)).not.toThrow();
    expect(readBulkDraft(null, key, NOW, MAX_AGE)).toBeNull();
  });

  it("anything but a kept batch is no batch", () => {
    const store = memoryStorage();
    store.setItem(key, "{not json");
    expect(readBulkDraft(store, key, NOW, MAX_AGE)).toBeNull();
    store.setItem(key, JSON.stringify({ savedAt: NOW, rows: [{ caption: 1 }], notKept: 0, batch }));
    expect(readBulkDraft(store, key, NOW, MAX_AGE)).toBeNull();
  });

  it("discard clears it", () => {
    const store = memoryStorage();
    saveBulkDraft(store, key, bulkDraftToKeep([row()], batch, NOW)!);
    clearBulkDraft(store, key);
    expect(readBulkDraft(store, key, NOW, MAX_AGE)).toBeNull();
  });

  it("the offer says how many, when, and how many must be added again", () => {
    const now = new Date(NOW);
    const at = new Date(NOW - HOUR);
    const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const one = bulkDraftToKeep([row()], batch, NOW - HOUR)!;
    expect(bulkDraftOfferText(one, now)).toBe(`You have 1 unsent post from Add many, kept at ${time}. Restore it or discard it.`);
    const two = bulkDraftToKeep([row(), row(), row({ upload: "working", blob: null })], batch, NOW - HOUR)!;
    expect(bulkDraftOfferText(two, now)).toBe(
      `You have 2 unsent posts from Add many, kept at ${time}. 1 file hadn't finished uploading and must be added again. Restore them or discard them.`,
    );
    const file = { name: "c.jpg" } as unknown as File;
    const cover = bulkDraftToKeep(
      [row({ mimeType: "video/mp4", cover: { kind: "upload", file } }), row({ upload: "failed", blob: null })],
      batch,
      NOW - HOUR,
    )!;
    expect(bulkDraftOfferText(cover, now)).toBe(
      `You have 1 unsent post from Add many, kept at ${time}. 1 file hadn't finished uploading and must be added again. 1 cover chosen from a file must be chosen again. Restore it or discard it.`,
    );
    const older = bulkDraftToKeep([row()], batch, NOW - 3 * 24 * HOUR)!;
    expect(bulkDraftOfferText(older, now)).toContain(`kept on ${new Date(NOW - 3 * 24 * HOUR).toLocaleDateString()}.`);
  });

  it("after Restore: the posts are back, and the files to add again are named by count", () => {
    expect(bulkDraftRestoredText(2, 0)).toBe("Your 2 unsent posts are back.");
    expect(bulkDraftRestoredText(1, 0)).toBe("Your unsent post is back.");
    expect(bulkDraftRestoredText(3, 2)).toBe(
      "Your 3 unsent posts are back. 2 files hadn't finished uploading, so they aren't: choose them again.",
    );
    expect(bulkDraftRestoredText(2, 0, 1)).toBe(
      "Your 2 unsent posts are back. 1 cover chosen from a file isn't back: choose it again on its post.",
    );
    expect(bulkDraftRestoredText(2, 1, 2)).toBe(
      "Your 2 unsent posts are back. 1 file hadn't finished uploading, so it isn't: choose it again. 2 covers chosen from a file aren't back: choose them again on their posts.",
    );
    expect(bulkDraftRestoredText(1, 1)).toBe(
      "Your unsent post is back. 1 file hadn't finished uploading, so it isn't: choose it again.",
    );
  });
});
