import { describe, expect, it } from "vitest";

import {
  BULK_WRITE_AGAIN_LOST_TEXT,
  bulkAlreadySentText,
  bulkDraftKey,
  bulkDraftToKeep,
  bulkSentElsewhere,
  bulkSentKey,
  bulkTabId,
  clearBulkDraftAsTab,
  markBulkSent,
  readBulkDraft,
  saveBulkDraft,
  saveBulkDraftAsTab,
  unmarkBulkSent,
  type BulkDraftBatch,
  type BulkDraftRowInput,
} from "./bulkDraft";

/**
 * R105-A fix round 2: two Add many tabs on one browser. One writer for the
 * kept batch (the tab that wrote it, or the one that restored it), a record
 * of the rows sent from this browser that every tab checks before sending,
 * a failed save that leaves no stale copy, and an unfinished Write again said.
 */

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-12-05T15:00:00Z");
const MAX_AGE = 6 * 24 * HOUR;
const KEY = bulkDraftKey("ws-1", "user-1");
const SENT = bulkSentKey("ws-1", "user-1");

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

let ids = 0;
function row(over: Partial<BulkDraftRowInput> = {}): BulkDraftRowInput {
  ids += 1;
  return {
    id: `row-${ids}`,
    fileName: "a.jpg",
    mimeType: "image/jpeg",
    upload: "done",
    blob: { url: `https://blob.example/${ids}.jpg`, filename: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    uploadedAt: NOW - HOUR,
    mediaItemId: null,
    caption: "Waves",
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
const draftOf = (tabId: string, rows = [row()]) => bulkDraftToKeep(rows, batch, NOW, { tabId })!;

describe("one writer per kept batch", () => {
  it("a tab writes when there is none or it is its own; never over another tab's", () => {
    const store = memoryStorage();
    expect(saveBulkDraftAsTab(store, KEY, draftOf("tab-a"))).toBe("saved");
    expect(saveBulkDraftAsTab(store, KEY, draftOf("tab-a"))).toBe("saved");
    const before = store.map.get(KEY);
    expect(saveBulkDraftAsTab(store, KEY, draftOf("tab-b"))).toBe("other-tab");
    expect(store.map.get(KEY)).toBe(before);
    expect(readBulkDraft(store, KEY, NOW, MAX_AGE)?.tabId).toBe("tab-a");
  });

  it("a tab clears only its own", () => {
    const store = memoryStorage();
    saveBulkDraftAsTab(store, KEY, draftOf("tab-a"));
    expect(clearBulkDraftAsTab(store, KEY, "tab-b")).toBe(false);
    expect(store.map.has(KEY)).toBe(true);
    expect(clearBulkDraftAsTab(store, KEY, "tab-a")).toBe(true);
    expect(store.map.has(KEY)).toBe(false);
  });

  it("a save that fails removes the key, so no older copy is offered later", () => {
    const store = memoryStorage();
    saveBulkDraftAsTab(store, KEY, draftOf("tab-a"));
    store.full = true;
    expect(saveBulkDraftAsTab(store, KEY, draftOf("tab-a", [row(), row()]))).toBe("failed");
    expect(store.map.has(KEY)).toBe(false);
    expect(saveBulkDraft(store, KEY, draftOf("tab-a"))).toBe(false);
    expect(store.map.has(KEY)).toBe(false);
  });

  it("the tab id lives in session storage, so a reload of the same tab keeps it", () => {
    const session = memoryStorage();
    const first = bulkTabId(session);
    expect(first).toMatch(/\S{8,}/);
    expect(bulkTabId(session)).toBe(first);
    expect(bulkTabId(memoryStorage())).not.toBe(first);
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(bulkTabId(broken)).toMatch(/\S{8,}/);
    expect(bulkTabId(null)).toMatch(/\S{8,}/);
  });
});

describe("the record of rows sent from this browser", () => {
  it("a row marked by one tab is sent elsewhere for another tab, not for its own", () => {
    const store = memoryStorage();
    markBulkSent(store, SENT, ["row-x"], "tab-a", NOW, MAX_AGE);
    expect(bulkSentElsewhere(store, SENT, "row-x", "tab-b", NOW, MAX_AGE)).toBe(true);
    expect(bulkSentElsewhere(store, SENT, "row-x", "tab-a", NOW, MAX_AGE)).toBe(false);
    expect(bulkSentElsewhere(store, SENT, "row-y", "tab-b", NOW, MAX_AGE)).toBe(false);
  });

  it("a send the server refused is taken off the record", () => {
    const store = memoryStorage();
    markBulkSent(store, SENT, ["row-x"], "tab-a", NOW, MAX_AGE);
    unmarkBulkSent(store, SENT, ["row-x"]);
    expect(bulkSentElsewhere(store, SENT, "row-x", "tab-b", NOW, MAX_AGE)).toBe(false);
  });

  it("entries older than the batch age limit are pruned", () => {
    const store = memoryStorage();
    markBulkSent(store, SENT, ["old"], "tab-a", NOW - MAX_AGE - 1, MAX_AGE);
    markBulkSent(store, SENT, ["new"], "tab-a", NOW, MAX_AGE);
    const record = JSON.parse(store.map.get(SENT)!) as Record<string, unknown>;
    expect(Object.keys(record)).toEqual(["new"]);
    expect(bulkSentElsewhere(store, SENT, "old", "tab-b", NOW, MAX_AGE)).toBe(false);
  });

  it("storage unavailable: no record, nothing refused, nothing thrown", () => {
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
    expect(() => markBulkSent(blocked, SENT, ["r"], "tab-a", NOW, MAX_AGE)).not.toThrow();
    expect(bulkSentElsewhere(blocked, SENT, "r", "tab-b", NOW, MAX_AGE)).toBe(false);
    expect(bulkSentElsewhere(null, SENT, "r", "tab-b", NOW, MAX_AGE)).toBe(false);
    expect(() => unmarkBulkSent(null, SENT, ["r"])).not.toThrow();
  });

  it("kept rows keep their row id, the identity the record holds", () => {
    const one = row();
    expect(bulkDraftToKeep([one], batch, NOW)?.rows[0].id).toBe(one.id);
  });

  it("the line for rows another tab sent", () => {
    expect(bulkAlreadySentText(1)).toBe(
      "1 post was already sent from another tab, so it was taken off this list. Check the Queue to see it.",
    );
    expect(bulkAlreadySentText(3)).toBe(
      "3 posts were already sent from another tab, so they were taken off this list. Check the Queue to see them.",
    );
  });
});

describe("a Write again still running when the tab went", () => {
  it("comes back with the earlier caption and a note, not to be written over on its own", () => {
    const kept = bulkDraftToKeep([row({ caption: "Earlier", captionStatus: "writing", captionOverwrite: true })], batch, NOW)!;
    expect(kept.rows[0]).toMatchObject({ caption: "Earlier", captionStatus: "done", writeAgainLost: true });
    const waiting = bulkDraftToKeep([row({ caption: "Earlier", captionStatus: "waiting", captionOverwrite: true })], batch, NOW)!;
    expect(waiting.rows[0]).toMatchObject({ captionStatus: "done", writeAgainLost: true });
    // A first caption still to come is written after Restore, as before.
    const first = bulkDraftToKeep([row({ caption: "", captionStatus: "writing" })], batch, NOW)!;
    expect(first.rows[0]).toMatchObject({ captionStatus: "waiting", writeAgainLost: false });
    expect(BULK_WRITE_AGAIN_LOST_TEXT).toBe(
      "The new caption wasn't finished when the page closed, so this is the earlier one. Press Write again for a new one.",
    );
  });
});
