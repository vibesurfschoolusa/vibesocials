import { describe, expect, it } from "vitest";

import {
  CREATE_DRAFT_MAX_AGE_MS,
  clearCreateDraft,
  createDraftKey,
  draftFileAgainText,
  draftOfferText,
  draftToKeep,
  newCreateClientKey,
  clearCreateDraftIfSavedAt,
  clearCreateDraftIfSent,
  draftMatchesSent,
  readCreateDraft,
  removeCreateDrafts,
  saveCreateDraft,
  sweepCreateDrafts,
  type DraftStorage,
} from "./createDraft";

function memoryStorage(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
  };
}

const NOW = new Date(2026, 11, 1, 15, 30).getTime();
const base = {
  caption: "Surf lesson today",
  overrides: { x: "Short one" },
  deselected: ["linkedin"] as const,
  media: null,
  sending: false,
  savedAt: NOW,
};

describe("createDraft: what is kept", () => {
  it("keeps nothing without unsent work, or while a send is under way", () => {
    expect(draftToKeep({ ...base, caption: "  ", overrides: null })).toBeNull();
    expect(draftToKeep({ ...base, caption: "", overrides: { x: " " } })).toBeNull();
    expect(draftToKeep({ ...base, sending: true })).toBeNull();
  });

  it("keeps exactly the caption, overrides, the person's own unticks, media and time", () => {
    const draft = draftToKeep({ ...base, media: { kind: "file", name: "lesson.mp4", type: "video/mp4" } });
    expect(draft).toEqual({
      savedAt: NOW,
      caption: "Surf lesson today",
      overrides: { x: "Short one" },
      deselected: ["linkedin"],
      media: { kind: "file", name: "lesson.mp4", type: "video/mp4" },
    });
    const store = memoryStorage();
    saveCreateDraft(store, "k", draft!);
    const raw = [...store.map.values()][0];
    const kept = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(kept).sort()).toEqual(["caption", "deselected", "media", "overrides", "savedAt"]);
    expect(raw).not.toMatch(/tiktok|youtube|privacy|schedul|url|blob|alt|cover/i);
  });

  it("a Media library item is kept by its id alone", () => {
    const draft = draftToKeep({ ...base, caption: "", overrides: null, media: { kind: "library", id: "m-1" } });
    expect(draft?.media).toEqual({ kind: "library", id: "m-1" });
  });

  it("a file alone counts as unsent work", () => {
    expect(draftToKeep({ ...base, caption: "", overrides: null, media: { kind: "file", name: "a.jpg", type: "image/jpeg" } })).not.toBeNull();
  });
});

describe("createDraft: keys and expiry", () => {
  it("is kept per workspace and per signed-in user", () => {
    const store = memoryStorage();
    const draft = draftToKeep(base)!;
    saveCreateDraft(store, createDraftKey("ws-1", "u-1"), draft);
    expect(readCreateDraft(store, createDraftKey("ws-1", "u-1"), NOW)).toEqual(draft);
    expect(readCreateDraft(store, createDraftKey("ws-1", "u-2"), NOW)).toBeNull();
    expect(readCreateDraft(store, createDraftKey("ws-2", "u-1"), NOW)).toBeNull();
  });

  it("a draft 8 days old is ignored and removed", () => {
    const store = memoryStorage();
    const key = createDraftKey("ws-1", "u-1");
    saveCreateDraft(store, key, draftToKeep({ ...base, savedAt: NOW - 8 * 24 * 3600 * 1000 })!);
    expect(readCreateDraft(store, key, NOW)).toBeNull();
    expect(store.map.has(key)).toBe(false);
  });

  it("a draft 6 days old is still offered", () => {
    const store = memoryStorage();
    const key = createDraftKey("ws-1", "u-1");
    saveCreateDraft(store, key, draftToKeep({ ...base, savedAt: NOW - CREATE_DRAFT_MAX_AGE_MS + 24 * 3600 * 1000 })!);
    expect(readCreateDraft(store, key, NOW)).not.toBeNull();
  });

  it("anything not a kept draft reads as none, and its fields are checked", () => {
    const store = memoryStorage();
    store.map.set("k", "not json");
    expect(readCreateDraft(store, "k", NOW)).toBeNull();
    store.map.set("k", JSON.stringify({ savedAt: NOW, caption: 5, overrides: null, deselected: [], media: null }));
    expect(readCreateDraft(store, "k", NOW)).toBeNull();
    store.map.set(
      "k",
      JSON.stringify({
        savedAt: NOW,
        caption: "Hi",
        overrides: { x: "a", nowhere: "b", linkedin: 3 },
        deselected: ["x", "nowhere"],
        media: { kind: "file", name: "a.jpg", type: "image/jpeg", url: "https://blob.example/a" },
      }),
    );
    expect(readCreateDraft(store, "k", NOW)).toEqual({
      savedAt: NOW,
      caption: "Hi",
      overrides: { x: "a" },
      deselected: ["x"],
      media: { kind: "file", name: "a.jpg", type: "image/jpeg" },
    });
  });

  // R72 RA-1: the first kept drafts held the ticked platforms, which left out
  // the ones greyed on a text-only page. Such a draft unticks nothing.
  it("a v1 draft with the ticked platforms reads as no unticks known", () => {
    const store = memoryStorage();
    store.map.set(
      "k",
      JSON.stringify({ savedAt: NOW, caption: "Hi", overrides: null, platforms: ["x"], media: null }),
    );
    expect(readCreateDraft(store, "k", NOW)).toEqual({ savedAt: NOW, caption: "Hi", overrides: null, deselected: [], media: null });
  });

  it("clear removes it", () => {
    const store = memoryStorage();
    saveCreateDraft(store, "k", draftToKeep(base)!);
    clearCreateDraft(store, "k");
    expect(readCreateDraft(store, "k", NOW)).toBeNull();
  });
});

describe("createDraft: broken storage", () => {
  const throwing: DraftStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("full");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };

  it("throws on read, write or remove: no draft and no error", () => {
    expect(() => saveCreateDraft(throwing, "k", draftToKeep(base)!)).not.toThrow();
    expect(readCreateDraft(throwing, "k", NOW)).toBeNull();
    expect(() => clearCreateDraft(throwing, "k")).not.toThrow();
  });

  it("no storage at all: no draft and no error", () => {
    expect(() => saveCreateDraft(null, "k", draftToKeep(base)!)).not.toThrow();
    expect(readCreateDraft(null, "k", NOW)).toBeNull();
    expect(() => clearCreateDraft(null, "k")).not.toThrow();
  });

  it("an expired draft whose remove throws: still none, no error", () => {
    const store: DraftStorage = {
      ...throwing,
      getItem: () => JSON.stringify({ ...draftToKeep(base)!, savedAt: NOW - 8 * 24 * 3600 * 1000 }),
    };
    expect(readCreateDraft(store, "k", NOW)).toBeNull();
  });
});

describe("createDraft: the offer line", () => {
  it("today: the local time, and a caption over 60 characters cut with …", () => {
    const caption = "a".repeat(59) + "👋🏽" + "tail";
    const text = draftOfferText({ ...draftToKeep(base)!, caption, savedAt: new Date(2026, 11, 1, 9, 5).getTime() }, new Date(NOW));
    const time = new Date(2026, 11, 1, 9, 5).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(text).toBe(`You have an unsent post from ${time}: "${"a".repeat(59)}👋🏽…"`);
  });

  it("an earlier day: the date; a short caption is not cut", () => {
    const at = new Date(2026, 10, 28, 9, 5).getTime();
    const text = draftOfferText({ ...draftToKeep(base)!, savedAt: at }, new Date(NOW));
    expect(text).toBe(`You have an unsent post from ${new Date(at).toLocaleDateString()}: "Surf lesson today"`);
  });

  it("no caption: says so", () => {
    const text = draftOfferText({ ...draftToKeep(base)!, caption: " " }, new Date(NOW));
    expect(text).toMatch(/^You have an unsent post from .+ with no caption$/);
  });

  it("a picked file: how to attach it again", () => {
    expect(draftFileAgainText("lesson.mp4", true)).toBe("Your caption is back. Choose lesson.mp4 again to attach it.");
  });

  // R72 RA-3a: nothing written was kept, so nothing "is back".
  it("a picked file with no caption kept: only how to attach it", () => {
    expect(draftFileAgainText("lesson.mp4", false)).toBe("Choose lesson.mp4 again to attach it.");
  });
});

// R72 RA-4: a draft whose key is never read again (another workspace, another
// account) used to stay for good.
describe("createDraft: the sweep when Create opens", () => {
  const DAY = 24 * 3600 * 1000;
  const draftAt = (savedAt: number) => JSON.stringify({ ...draftToKeep(base)!, savedAt });

  it("removes an 8-day-old draft of another workspace and keeps a fresh one", () => {
    const store = memoryStorage();
    store.map.set(createDraftKey("ws-2", "u-1"), draftAt(NOW - 8 * DAY));
    store.map.set(createDraftKey("ws-1", "u-1"), draftAt(NOW - DAY));
    store.map.set("vs:create-draft:v9:ws-3:u-1", draftAt(NOW - 8 * DAY));
    store.map.set("other-app", "keep me");
    sweepCreateDrafts(store, NOW);
    expect([...store.map.keys()].sort()).toEqual([createDraftKey("ws-1", "u-1"), "other-app"].sort());
  });

  it("removes a draft key whose value can't be read, and an old v1 draft", () => {
    const store = memoryStorage();
    store.map.set(createDraftKey("ws-2", "u-1"), "not json");
    store.map.set(createDraftKey("ws-3", "u-1"), JSON.stringify({ savedAt: "soon" }));
    store.map.set(
      createDraftKey("ws-4", "u-1"),
      JSON.stringify({ savedAt: NOW - 8 * DAY, caption: "Hi", overrides: null, platforms: ["x"], media: null }),
    );
    sweepCreateDrafts(store, NOW);
    expect(store.map.size).toBe(0);
  });

  it("storage that throws, or can't list its keys: no error", () => {
    const throwing: DraftStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {},
      removeItem: () => {
        throw new Error("denied");
      },
      get length(): number {
        throw new Error("denied");
      },
      key: () => {
        throw new Error("denied");
      },
    };
    expect(() => sweepCreateDrafts(throwing, NOW)).not.toThrow();
    expect(() => sweepCreateDrafts({ getItem: () => null, setItem() {}, removeItem() {} }, NOW)).not.toThrow();
    expect(() => sweepCreateDrafts(null, NOW)).not.toThrow();
  });
});

describe("createDraft: removed with an account or a workspace", () => {
  function filled() {
    const store = memoryStorage();
    for (const key of [
      createDraftKey("ws-1", "u-1"),
      createDraftKey("ws-2", "u-1"),
      createDraftKey("ws-1", "u-2"),
      createDraftKey("ws-3", "u-2"),
      "vs:create-draft:v9:ws-1:u-3",
      "other-app",
    ]) {
      store.map.set(key, JSON.stringify(draftToKeep(base)));
    }
    return store;
  }

  it("a user's keys, in every workspace", () => {
    const store = filled();
    removeCreateDrafts(store, { userId: "u-1" });
    expect([...store.map.keys()].sort()).toEqual(
      [createDraftKey("ws-1", "u-2"), createDraftKey("ws-3", "u-2"), "vs:create-draft:v9:ws-1:u-3", "other-app"].sort(),
    );
  });

  it("a workspace's keys, for every user", () => {
    const store = filled();
    removeCreateDrafts(store, { workspaceId: "ws-1" });
    expect([...store.map.keys()].sort()).toEqual([createDraftKey("ws-2", "u-1"), createDraftKey("ws-3", "u-2"), "other-app"].sort());
  });

  it("storage that throws: no error", () => {
    const throwing: DraftStorage = {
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
    expect(() => removeCreateDrafts(throwing, { userId: "u-1" })).not.toThrow();
    expect(() => removeCreateDrafts(null, { workspaceId: "ws-1" })).not.toThrow();
  });
});

// R72 RA-7: a send in one tab must not take the draft another tab kept since.
describe("createDraft: removed only while it is this tab's", () => {
  it("the same savedAt: removed; a newer one, or none known: kept", () => {
    const store = memoryStorage();
    saveCreateDraft(store, "k", draftToKeep({ ...base, savedAt: NOW })!);
    expect(clearCreateDraftIfSavedAt(store, "k", NOW - 1)).toBe(false);
    expect(clearCreateDraftIfSavedAt(store, "k", null)).toBe(false);
    expect(store.map.has("k")).toBe(true);
    expect(clearCreateDraftIfSavedAt(store, "k", NOW)).toBe(true);
    expect(store.map.has("k")).toBe(false);
  });

  it("unreadable storage: no error", () => {
    const throwing: DraftStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(clearCreateDraftIfSavedAt(throwing, "k", NOW)).toBe(false);
  });
});

// R73-C B5 (found live 2 Dec): a post sent while its kept copy was still
// offered stayed "unsent". After a send, the kept draft of the same caption
// and media goes, whichever tab or time kept it; a different one stays.
describe("createDraft: removed once the same post is sent", () => {
  const library = { kind: "library", id: "m-1" } as const;
  const keep = (store: DraftStorage, caption: string, media: Parameters<typeof draftToKeep>[0]["media"], savedAt = NOW) =>
    saveCreateDraft(store, "k", draftToKeep({ ...base, caption, media, savedAt })!);

  it("equal caption and media: removed, though another tab kept it at another time", () => {
    const store = memoryStorage();
    keep(store, "Surf lesson today", library, NOW - 60_000);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Surf lesson today", media: library })).toBe(true);
    expect(store.map.has("k")).toBe(false);
  });

  it("equal file by its picked name and type: removed", () => {
    const store = memoryStorage();
    const file = { kind: "file", name: "IMG_1.HEIC", type: "image/heic" } as const;
    keep(store, "Surf lesson today", file);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Surf lesson today", media: { ...file } })).toBe(true);
  });

  it("a different caption: kept", () => {
    const store = memoryStorage();
    keep(store, "Surf lesson today", library);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Surf lesson tomorrow", media: library })).toBe(false);
    expect(store.map.has("k")).toBe(true);
  });

  it("different media: kept", () => {
    const store = memoryStorage();
    keep(store, "Surf lesson today", library);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Surf lesson today", media: { kind: "library", id: "m-2" } })).toBe(false);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Surf lesson today", media: null })).toBe(false);
    expect(
      clearCreateDraftIfSent(store, "k", { caption: "Surf lesson today", media: { kind: "file", name: "a.jpg", type: "image/jpeg" } }),
    ).toBe(false);
    expect(store.map.has("k")).toBe(true);
  });

  it("a text post equal to a kept text post: removed; nothing kept or unreadable storage: no error", () => {
    const store = memoryStorage();
    keep(store, "Open today", null);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Open today", media: null })).toBe(true);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Open today", media: null })).toBe(false);
    const throwing: DraftStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(clearCreateDraftIfSent(throwing, "k", { caption: "Open today", media: null })).toBe(false);
  });

  it("the other-tab rule still holds for an unequal draft", () => {
    const store = memoryStorage();
    keep(store, "Another post", library, NOW + 5);
    expect(clearCreateDraftIfSent(store, "k", { caption: "Surf lesson today", media: library })).toBe(false);
    expect(clearCreateDraftIfSavedAt(store, "k", NOW)).toBe(false);
    expect(store.map.has("k")).toBe(true);
  });

  it("draftMatchesSent compares caption and media only", () => {
    const kept = draftToKeep({ ...base, media: library })!;
    expect(draftMatchesSent(kept, { caption: base.caption, media: library })).toBe(true);
    expect(draftMatchesSent(kept, { caption: `${base.caption}!`, media: library })).toBe(false);
  });
});

describe("createDraft: the post's key (R111-N)", () => {
  it("a new key is in the server's form, and each one differs", () => {
    const one = newCreateClientKey();
    const two = newCreateClientKey();
    expect(one).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(two).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(one).not.toBe(two);
  });

  it("is kept with the draft and read back", () => {
    const storage = memoryStorage();
    const key = createDraftKey("ws-1", "u-1");
    const draft = draftToKeep({ ...base, clientKey: "abc_123-x" });
    expect(draft?.clientKey).toBe("abc_123-x");
    saveCreateDraft(storage, key, draft!);
    expect(readCreateDraft(storage, key, NOW)?.clientKey).toBe("abc_123-x");
  });

  it("a kept key the server would refuse is not read back; the draft still is", () => {
    const storage = memoryStorage();
    const key = createDraftKey("ws-1", "u-1");
    storage.setItem(key, JSON.stringify({ savedAt: NOW, caption: "Hi", overrides: null, deselected: [], media: null, clientKey: "no spaces!" }));
    const read = readCreateDraft(storage, key, NOW);
    expect(read?.caption).toBe("Hi");
    expect(read?.clientKey).toBeUndefined();
  });
});
