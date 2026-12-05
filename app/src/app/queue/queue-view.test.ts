import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { PostJobDTO } from "@/lib/postsDto";
import { loadErrorAsksReload } from "@/components/load-error";
import { SIGNED_OUT_ERROR } from "@/lib/signedOutMessage";
import { WORKSPACE_CHANGED_CODE, WORKSPACE_CHANGED_SAVE_MESSAGE } from "@/lib/workspaceChanged";

import {
  cancelRequest,
  coverEditNote,
  coverLabel,
  emptyCaptionMessage,
  isTextPost,
  pairLabel,
  queueCardName,
  queueCardTime,
  queueListUrl,
  QUEUE_FAILED_TEXT,
  QUEUE_OFFLINE_TEXT,
  readQueuePage,
  readQueueView,
  saveQueueView,
  seriesLabel,
  sortQueue,
  youtubePrivacyNote,
} from "./queue-view";

function job(id: string, overrides: Partial<PostJobDTO> = {}): PostJobDTO {
  return {
    id,
    status: "draft",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    scheduledFor: null,
    caption: id,
    platformCaptions: null,
    results: [],
    media: null,
    mediaCount: 1,
    publish: null,
    createdBy: null,
    approvalState: "none",
    ...overrides,
  };
}

describe("sortQueue", () => {
  it("puts drafts the client asked to change above everything else, oldest request first", () => {
    const sorted = sortQueue([
      job("pending", { approvalState: "pending", createdAt: "2026-10-01T00:00:00.000Z" }),
      job("scheduled", { status: "scheduled", scheduledFor: "2026-11-02T00:00:00.000Z" }),
      job("change-new", { clientChangeRequestedAt: "2026-11-09T00:00:00.000Z", createdAt: "2026-11-05T00:00:00.000Z" }),
      job("plain-draft", { createdAt: "2026-11-08T00:00:00.000Z" }),
      job("change-old", { clientChangeRequestedAt: "2026-11-08T00:00:00.000Z", createdAt: "2026-10-02T00:00:00.000Z" }),
    ]);

    expect(sorted.map((j) => j.id)).toEqual(["change-old", "change-new", "pending", "scheduled", "plain-draft"]);
  });

  it("does not lift a scheduled post that still carries old marks", () => {
    const sorted = sortQueue([
      job("scheduled", { status: "scheduled", scheduledFor: "2026-11-02T00:00:00.000Z", clientChangeRequestedAt: "2026-11-01T00:00:00.000Z" }),
      job("pending", { approvalState: "pending" }),
    ]);
    expect(sorted.map((j) => j.id)).toEqual(["pending", "scheduled"]);
  });
});

describe("seriesLabel", () => {
  it("reads Repeats: 3 of 8 for a post in a series, and nothing otherwise", () => {
    expect(seriesLabel(job("a", { seriesId: "s1", seriesPosition: 3, seriesCount: 8 }))).toBe("Repeats: 3 of 8");
    expect(seriesLabel(job("b", { seriesId: null }))).toBeNull();
    expect(seriesLabel(job("c"))).toBeNull();
  });
});

// V1 fix round 1: a post with a chosen video cover says so.
describe("coverLabel and coverEditNote", () => {
  it("say a post has a custom cover, and nothing for one without", () => {
    expect(coverLabel(job("a", { hasCover: true }))).toBe("Custom cover");
    expect(coverEditNote(job("a", { hasCover: true }))).toBe("Keeps its custom cover.");
    expect(coverLabel(job("b", { hasCover: false }))).toBeNull();
    expect(coverEditNote(job("c"))).toBeNull();
  });
});

describe("cancelRequest", () => {
  it("cancels one post through the single cancel, and the rest of a series through cancel-series", () => {
    expect(cancelRequest(job("a", { seriesId: "s1" }), "one", "ws-1")).toMatchObject({
      url: "/api/posts/a/cancel",
      series: false,
    });
    expect(cancelRequest(job("a", { seriesId: "s1" }), "rest", "ws-1")).toMatchObject({
      url: "/api/posts/a/cancel-series",
      series: true,
    });
    // A post without a series can only be cancelled on its own.
    expect(cancelRequest(job("b"), "rest", "ws-1")).toMatchObject({ url: "/api/posts/b/cancel", series: false });
  });

  // R3-client-journey M1: a Feed and Story card's cancel asks for both halves.
  // R79-P: a single cancel carries the version the card shows.
  it("a pair card's cancel asks for both halves; another card's does not", () => {
    expect(JSON.parse(cancelRequest({ ...job("f"), includePair: true }, "one", "ws-1").init.body)).toEqual({
      shownUpdatedAt: job("f").updatedAt,
      workspaceId: "ws-1",
      includePair: true,
    });
    expect(JSON.parse(cancelRequest(job("a"), "one", "ws-1").init.body)).toEqual({ shownUpdatedAt: job("a").updatedAt, workspaceId: "ws-1" });
    expect(cancelRequest(job("a"), "one", "ws-1").init.method).toBe("POST");
  });

  // R31 pages L2: both cancels carry the workspace the Queue was drawn for.
  it("a series cancel carries the page's workspace id too, and never asks for a pair", () => {
    expect(JSON.parse(cancelRequest({ ...job("a", { seriesId: "s1" }), includePair: true }, "rest", "ws-1").init.body)).toEqual({
      workspaceId: "ws-1",
    });
  });
});

describe("a post without a file in the Queue", () => {
  it("is a text post when it has no media and no files", () => {
    expect(isTextPost(job("t", { media: null, mediaCount: 0 }))).toBe(true);
    expect(isTextPost(job("f", { media: { url: "https://blob.example.com/a.jpg", mimeType: "image/jpeg" } }))).toBe(false);
    // A post whose file row is gone still counts its file: it is not a text post.
    expect(isTextPost(job("gone", { media: null, mediaCount: 1 }))).toBe(false);
  });

  it("refuses emptying a text post's caption with its own sentence", () => {
    expect(emptyCaptionMessage(job("t", { media: null, mediaCount: 0 }))).toBe("A post without a photo needs text.");
    expect(emptyCaptionMessage(job("f"))).toBe("Caption can't be empty.");
  });
});

// N3: the Queue remembers List or Calendar per browser.
describe("readQueueView / saveQueueView", () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const data = new Map(Object.entries(initial));
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      data,
    };
  }

  it("reads back a saved view", () => {
    const storage = memoryStorage();
    saveQueueView(() => storage, "calendar");
    expect(readQueueView(() => storage)).toBe("calendar");
    saveQueueView(() => storage, "list");
    expect(readQueueView(() => storage)).toBe("list");
  });

  it("falls back to List for nothing saved, junk, or storage that throws", () => {
    expect(readQueueView(() => memoryStorage())).toBe("list");
    expect(readQueueView(() => memoryStorage({ "vibe.queueView": "grid" }))).toBe("list");
    expect(
      readQueueView(() => {
        throw new Error("SecurityError");
      }),
    ).toBe("list");
    expect(
      readQueueView(() => ({
        getItem: () => {
          throw new Error("blocked");
        },
      })),
    ).toBe("list");
  });

  it("never throws when saving fails", () => {
    expect(() =>
      saveQueueView(
        () => ({
          setItem: () => {
            throw new Error("QuotaExceededError");
          },
        }),
        "calendar",
      ),
    ).not.toThrow();
    expect(() =>
      saveQueueView(() => {
        throw new Error("SecurityError");
      }, "calendar"),
    ).not.toThrow();
  });
});

// F6: each half of a Feed and Story post says it belongs to the other.
describe("pairLabel", () => {
  it("says a Story belongs to the post at its time, and a feed post that it also goes as a Story", () => {
    const at = "2026-11-20T15:00:00.000Z";
    const formatted = new Date(at).toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(pairLabel(job("s", { storyOf: { id: "f", scheduledFor: at } }))).toBe(`Story of the post on ${formatted}`);
    expect(pairLabel(job("s", { storyOf: { id: "f", scheduledFor: null } }))).toBe("Story of a post with no time set");
    expect(pairLabel(job("f", { alsoAsStory: true }))).toBe("Also as a Story");
  });

  it("says nothing for a post that is not part of a pair", () => {
    expect(pairLabel(job("a"))).toBeNull();
  });
});

// R3-client-journey M1: a Feed and Story post is one card; the dialogs that
// asked about the other half are gone, and the shared ConfirmDialog stays.
describe("the cancel and delete dialogs", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("use the shared ConfirmDialog, not a local copy", () => {
    expect(queueSource).not.toContain("QueueConfirmDialog");
  });

  it("no longer look the other half up or offer a checkbox for it", () => {
    expect(queueSource).not.toContain("PairChoice");
    expect(queueSource).not.toContain("lookUpPair");
  });
});

// R5-pages L12: labelName itself is tested in lib/queueLabelName.test.ts.
describe("labelName, the caption in a Queue button's name", () => {
  it("is what every button's name uses", () => {
    const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");
    const names = queueSource.match(/aria-label=\{`[^`]*`\}/g) ?? [];
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const name of names) expect(name).toContain("${name}");
    expect(queueSource).toContain("const name = queueCardName(job);");
  });
});

// R58 pages-a L1: a Repeat series gives every card one caption, so the name
// is the caption and the time the card shows (cardName).
describe("queueCardName", () => {
  const at = (iso: string) =>
    new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const series = (id: string, scheduledFor: string) =>
    job(id, { caption: "Saturday surf lesson", status: "scheduled", scheduledFor });

  it("two scheduled posts of a series, same caption, different times, have different names", () => {
    const a = queueCardName(series("a", "2026-11-21T14:00:00.000Z"));
    const b = queueCardName(series("b", "2026-11-28T14:00:00.000Z"));
    expect(a).toBe(`Saturday surf lesson, ${at("2026-11-21T14:00:00.000Z")}`);
    expect(b).toBe(`Saturday surf lesson, ${at("2026-11-28T14:00:00.000Z")}`);
  });

  it("uses the time the card shows: Proposed for, Scheduled for, else Saved", () => {
    const proposed = job("p", { caption: "Dawn", approvalState: "pending", scheduledFor: "2026-11-21T14:00:00.000Z" });
    expect(queueCardName(proposed)).toBe(`Dawn, ${at("2026-11-21T14:00:00.000Z")}`);
    const draft = job("d", { caption: "Dawn" });
    expect(queueCardName(draft)).toBe(`Dawn, ${at("2026-11-01T00:00:00.000Z")}`);
  });

  // R59 client-journey L1: a Repeat series is saved in one request, so its posts share a save time.
  it("two posts of one series the client sent back are named by the time each was scheduled for", () => {
    const sentBack = (id: string, scheduledFor: string) =>
      job(id, { caption: "Sunday session", scheduledFor, clientChangeRequestedAt: "2026-11-15T09:00:00.000Z" });
    const a = queueCardName(sentBack("a", "2026-11-21T14:00:00.000Z"));
    const b = queueCardName(sentBack("b", "2026-11-28T14:00:00.000Z"));
    expect(a).toBe(`Sunday session, was ${at("2026-11-21T14:00:00.000Z")}`);
    expect(b).toBe(`Sunday session, was ${at("2026-11-28T14:00:00.000Z")}`);
  });

  it("a plain draft with no time and a scheduled post: as before", () => {
    expect(queueCardName(job("d", { caption: "Dawn" }))).toBe(`Dawn, ${at("2026-11-01T00:00:00.000Z")}`);
    expect(queueCardName(series("s", "2026-11-21T14:00:00.000Z"))).toBe(`Saturday surf lesson, ${at("2026-11-21T14:00:00.000Z")}`);
  });

  it("a post with no caption is Untitled post plus its time", () => {
    expect(queueCardName(job("u", { caption: "" }))).toBe(`Untitled post, ${at("2026-11-01T00:00:00.000Z")}`);
  });

  // R58 fix review L1: the Story half is its own job with the same caption and time.
  it("a Feed and Story pair: the Story card's name says Story, the Feed card's is as before", () => {
    const iso = "2026-11-21T14:00:00.000Z";
    const feed = series("f", iso);
    const story = job("s", { caption: "Saturday surf lesson", status: "scheduled", scheduledFor: iso, storyOf: { id: "f", scheduledFor: iso }, storyHalf: true });
    expect(queueCardName(feed)).toBe(`Saturday surf lesson, ${at(iso)}`);
    expect(queueCardName(story)).toBe(`Saturday surf lesson, Story, ${at(iso)}`);
    // Its feed half gone, the Story job is still a Story.
    expect(queueCardName({ ...story, storyOf: undefined })).toBe(`Saturday surf lesson, Story, ${at(iso)}`);
  });
});

// R16-pages L4: each of the Queue card's three "by" lines wraps a long label
// (a full address on a phone) in ByName, never the bare name.
describe("Queue card by lines", () => {
  it("name the author through ByName", () => {
    const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");
    expect(queueSource.match(/by \{job\.createdBy\.name\}/g) ?? []).toEqual([]);
    expect(queueSource.match(/ · by <ByName name=\{job\.createdBy\.name\} \/>/g) ?? []).toHaveLength(1);
  });
});

// R21 pages L3: Queue's 401 says the shared signed-out sentence, as every other 401 does.
// R42 pages-a L1: the load goes through fetchOrNoAnswer and says the shared
// kind of sentence, as usePostJobs does: offline, failed, signed out, or the
// workspace refusal (whose step LoadError makes Reload page).
describe("readQueuePage", () => {
  const answer = (response: Response | Error) =>
    readQueuePage("ws-1", (() => (response instanceof Error ? Promise.reject(response) : Promise.resolve(response))) as typeof fetch);

  it("no connection: the offline sentence", async () => {
    expect(await answer(new TypeError("Failed to fetch"))).toEqual({ ok: false, error: QUEUE_OFFLINE_TEXT });
    expect(QUEUE_OFFLINE_TEXT).toBe("We couldn't reach Vibe Socials to load your queue. Check your connection and try again.");
  });

  it("an HTML 5xx (a gateway page): the failed sentence, with Try again", async () => {
    const read = await answer(new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    expect(read).toEqual({ ok: false, error: QUEUE_FAILED_TEXT });
    expect(QUEUE_FAILED_TEXT).toBe("We couldn't load your queue. Try again in a moment.");
    expect(loadErrorAsksReload(QUEUE_FAILED_TEXT)).toBe(false);
  });

  it("a JSON 5xx: the failed sentence", async () => {
    expect(await answer(Response.json({ error: "Internal" }, { status: 500 }))).toEqual({ ok: false, error: QUEUE_FAILED_TEXT });
  });

  it("an unreadable 200: the failed sentence", async () => {
    expect(await answer(Response.json({ nope: true }))).toEqual({ ok: false, error: QUEUE_FAILED_TEXT });
  });

  it("a 401: the shared signed-out sentence", async () => {
    expect(await answer(Response.json({ error: "Unauthorized" }, { status: 401 }))).toEqual({ ok: false, error: SIGNED_OUT_ERROR });
  });

  it("a workspace refusal: its sentence, whose step is Reload page", async () => {
    const read = await answer(Response.json({ error: "x", code: WORKSPACE_CHANGED_CODE }, { status: 409 }));
    expect(read).toEqual({ ok: false, error: WORKSPACE_CHANGED_SAVE_MESSAGE });
    expect(loadErrorAsksReload(WORKSPACE_CHANGED_SAVE_MESSAGE)).toBe(true);
  });

  it("a good answer: the page", async () => {
    const data = { jobs: [], nextCursor: null, workspaceMemberCount: 1, workspaceRole: "owner", workspaceRequireApproval: false };
    expect(await answer(Response.json(data))).toEqual({ ok: true, data });
  });

  it("the Queue loads through it, and the old bare sentence is gone", () => {
    const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");
    expect(queueSource).toMatch(/await readQueuePage\(workspaceId\)/);
    expect(queueSource).not.toContain("Failed to load your queue.");
  });
});

// R25 publishing-flow L2: Cancel, Delete and Publish said nothing when the
// request never left. Cancel and Delete leave it to the dialog (ui/dialog.tsx);
// R27 publishing-flow L3: Publish words a lost answer itself (sendActionRequest).
describe("the Queue's confirm dialogs when Vibe Socials can't be reached", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("a refusal it already toasted is not shown twice", () => {
    for (const code of ["CANCEL_FAILED", "DELETE_FAILED", "PUBLISH_FAILED", "PUBLISH_NOT_SENT"]) {
      expect(queueSource).toContain(`throw new ConfirmFailureShown("${code}")`);
    }
  });
});

// R27 publishing-flow L3 = pages L10: Approve, Reject, Publish and the Edit
// dialog's save tell "never sent" from "may have gone through".
describe("Queue actions whose answer may be lost", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");
  const body = (start: string, end: string) => queueSource.slice(queueSource.indexOf(start), queueSource.indexOf(end));

  it("send through sendActionRequest, never a plain fetch", () => {
    const decide = body("const handleDecide = useCallback(", "const applyReschedule");
    const publish = body("const confirmPublish = useCallback(", "const publishCopy = publishConfirmCopy");
    const save = body("if (isScheduled || scheduledIso === null) {", "// Schedule a draft");
    for (const part of [decide, publish, save]) {
      expect(part).toContain("sendActionRequest(");
      expect(part).not.toMatch(/(^|[^.\w])fetch\(/);
      expect(part).toMatch(/kind === "not_sent"/);
      expect(part).toMatch(/kind === "no_answer"/);
    }
    expect(decide).toContain("queueMayHaveGoneThroughText(decision)");
    expect(decide).toContain("queueNotSentText(decision)");
    expect(publish).toContain("queueMayHaveGoneThroughText(publishKind)");
    expect(publish).toContain("queueNotSentText(publishKind)");
    expect(save).toContain('queueMayHaveGoneThroughText("edit")');
    expect(save).toContain('queueNotSentText("edit")');
  });

  it("a lost answer reloads the Queue", () => {
    const decide = body("const handleDecide = useCallback(", "const applyReschedule");
    const publish = body("const confirmPublish = useCallback(", "const publishCopy = publishConfirmCopy");
    const save = body("if (isScheduled || scheduledIso === null) {", "// Schedule a draft");
    expect(decide).toMatch(/no_answer"\) \{[^}]*load\(\{ silent: true \}\)/);
    expect(publish).toMatch(/no_answer"\) \{[^}]*load\(\{ silent: true \}\)/);
    expect(save).toMatch(/no_answer"\) \{[^}]*onStale\(\)/);
  });

  it("the dialog's own unreachable sentence for Publish is gone (no copy of the rule)", () => {
    expect(queueSource).not.toContain("PUBLISH_UNREACHABLE_MESSAGE");
  });
});

// R27 publishing-flow L2 = pages L2: each decision has its own busy state.
describe("Approve and Reject", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("each takes its state from decisionButtonState; Reject is never disabled", () => {
    expect(queueSource).toContain('{...decisionButtonState(deciding, "approve")}');
    expect(queueSource).toContain('{...decisionButtonState(deciding, "reject")}');
    expect(queueSource).not.toContain("disabled={deciding}");
    expect(queueSource).not.toContain("loading={deciding}");
  });
});

// R26 LL3 item 3: a failed Load more says why under the button.
describe("Load more in the Queue", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("words its failure with the shared sentence and shows it under the button", () => {
    // R29 OO1: an unreadable 5xx came over a working connection, so only a dropped request is "offline".
    expect(queueSource).toMatch(/loadMoreFailureText\(\s*isNoConnection\(error\) \? "offline"/);
    expect(queueSource).toMatch(/loadMoreFailureText\(response\.status\)/);
    expect(queueSource).toMatch(/role="status"[^>]*>\s*\{loadMoreError\}/);
  });
});

// R32 publishing L1: the Queue's reads name the workspace the page was drawn
// for; a refusal says the shared sentence and keeps the cards on the page.
describe("the Queue's reads and the page's workspace", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("the list and Load more addresses carry the page's id", () => {
    expect(queueListUrl("ws-1")).toBe("/api/posts?status=scheduled%2Cdraft&clientChangesFirst=1&workspaceId=ws-1");
    expect(queueListUrl("ws-1", "c 1")).toBe("/api/posts?status=scheduled%2Cdraft&cursor=c+1&workspaceId=ws-1");
    expect(queueListUrl(null)).toBe("/api/posts?status=scheduled%2Cdraft&clientChangesFirst=1");
  });

  it("the page passes its workspace, and no answer re-points it", () => {
    expect(queueSource).not.toMatch(/setWorkspaceId\(/);
    expect(queueSource).toMatch(/useState<string \| null>\(pageWorkspaceId\)|const workspaceId = pageWorkspaceId/);
    const page = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
    expect(page).toMatch(/workspaceId=\{context\?\.workspace\.id \?\? null\}/);
  });

  it("a refused read says the shared sentence: the first load in place of the list, Load more under its button", () => {
    expect(queueSource.match(/readWorkspaceRefusalText\(response\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(queueSource).toContain("if (refusal) return { ok: false, error: refusal };");
    expect(queueSource).toMatch(/if \(!read\.ok\) \{\s*if \(!silent\) setError\(read\.error\);/);
    expect(queueSource).toMatch(/if \(refusal\) \{\s*setLoadMoreError\(refusal\);/);
  });

  it("the edit dialog's reads send it too", () => {
    expect(queueSource).toContain("useConnections(workspaceId)");
    expect(queueSource).toContain("fetch(withWorkspaceId(`/api/posts/${encodeURIComponent(job.id)}`, workspaceId))");
  });
});

// R26 LL3 item 1: Publish now and Approve say Create's sentences when publishing couldn't start.
describe("Queue's publish and approve failures", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  // R31: through postActionRefusal, which words DISPATCH_FAILED by queueFailureText.
  it("go through postActionRefusal with their button", () => {
    expect(queueSource).toContain('postActionRefusal(response.status, data, "Couldn\'t publish this post.", "Publish")');
    expect(queueSource).toMatch(/postActionRefusal\(\s*response\.status,\s*data,\s*decision === "approve" \? "Couldn't approve this post\." : "Couldn't reject this post\.",\s*"Approve",?\s*\)/);
  });
});

// R27 MM4 review: the Edit dialog's draft-scheduling path follows the same rule.
describe("Edit dialog: scheduling a draft when the answer may be lost", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");
  const draftPath = queueSource.slice(queueSource.indexOf("// Schedule a draft"), queueSource.indexOf("toast.success(withPairNote(result.message"));

  it("offline sends nothing and says so; a lost answer reloads the Queue", () => {
    expect(draftPath).toMatch(/if \(!browserOnline\(\)\) \{\s*toast\.error\(queueNotSentText\(publishNeedsApproval\(job, viewer\) \? "submit" : "schedule"\)\);/);
    expect(draftPath).toMatch(/if \(result\.reason === "unreadable_response" \|\| result\.reason === "no_answer"\) onStale\(\);/);
  });
});

// R27 MM4 item 8: focus never drops to the page body after these presses.
describe("Queue focus after a press", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("a decision watches its pressed button once the answer is in (the card may go, or lose its decision row)", () => {
    expect(queueSource).toMatch(/onClick=\{\(event\) => onDecide\(job, "approve", event\.currentTarget\)\}/);
    expect(queueSource).toMatch(/onClick=\{\(event\) => onDecide\(job, "reject", event\.currentTarget\)\}/);
    const decide = queueSource.slice(queueSource.indexOf("const handleDecide = useCallback("), queueSource.indexOf("const applyReschedule"));
    expect(decide).toMatch(/async \(job: QueueCardPost, decision: "approve" \| "reject", pressed: HTMLElement \| null\)/);
    expect(decide).toMatch(/cardRequest\(job, "POST", workspaceId, \{ decision, reviewedUpdatedAt: job\.updatedAt \}\),\s*\);\s*\/\/[^\n]*\n\s*focusAfterPress\(pressed\);/);
  });

  it("Create link focuses the new link's Copy button", () => {
    expect(queueSource).toMatch(/async function handleCreate\(event\?: React\.MouseEvent<HTMLButtonElement>\) \{\s*const pressed = event\?\.currentTarget \?\? null;/);
    expect(queueSource).toMatch(/await makeLink\(\);\s*\/\/[^\n]*\n\s*focusAfterPress\(pressed, \(\) => copyRef\.current\);/);
    expect(queueSource).toMatch(/<Button ref=\{copyRef\} type="button" variant="outline" onClick=\{onCopy\}>/);
  });
});

// R56 pages-a L2: the card's platform line names YouTube privacy as the select
// and Create's confirmation do, not as the stored value.
describe("youtubePrivacyNote", () => {
  it("reads Public, Unlisted or Private for the three stored values", () => {
    expect(youtubePrivacyNote("public")).toBe(" · YouTube: Public");
    expect(youtubePrivacyNote("unlisted")).toBe(" · YouTube: Unlisted");
    expect(youtubePrivacyNote("private")).toBe(" · YouTube: Private");
  });

  it("R85: names made for kids after the visibility; an old job without it reads as not made for kids", () => {
    expect(youtubePrivacyNote("public", true)).toBe(" · YouTube: Public, made for kids");
    expect(youtubePrivacyNote("private", false)).toBe(" · YouTube: Private, not made for kids");
    expect(youtubePrivacyNote(null, null)).toBe("");
  });

  it("falls back to the raw value for one it doesn't know, and is empty for none", () => {
    expect(youtubePrivacyNote("members")).toBe(" · YouTube: members");
    expect(youtubePrivacyNote(null)).toBe("");
    expect(youtubePrivacyNote(undefined)).toBe("");
  });
});

// R59 publishing-flow-2 L1: the Edit dialog sends and checks a time only when it changed.
describe("The Edit dialog's time", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("goes through editTimeToSend, with the stored time to compare against", () => {
    const save = queueSource.slice(queueSource.indexOf("const handleSave = async"), queueSource.indexOf("// undefined = leave them out"));
    expect(save).toContain("editTimeToSend({");
    expect(save).toContain("savedScheduledFor: job.scheduledFor");
    expect(save).not.toContain("checkScheduleTime(");
  });
});

// R59 client-journey L1: the line under the caption shows the time the name carries.
describe("queueCardTime", () => {
  const iso = "2026-11-21T14:00:00.000Z";
  it("a draft that still has a time: Was scheduled for that time", () => {
    expect(queueCardTime(job("d", { scheduledFor: iso }))).toEqual({ label: "Was scheduled for", iso });
  });
  it("a plain draft: Saved, at its save time", () => {
    expect(queueCardTime(job("d"))).toEqual({ label: "Saved", iso: "2026-11-01T00:00:00.000Z" });
  });
  it("a scheduled post: Scheduled for; a post waiting for approval: Proposed for", () => {
    expect(queueCardTime(job("s", { status: "scheduled", scheduledFor: iso }))).toEqual({ label: "Scheduled for", iso });
    expect(queueCardTime(job("p", { approvalState: "pending", scheduledFor: iso }))).toEqual({ label: "Proposed for", iso });
  });
  it("the card shows the label and the time from queueCardTime", () => {
    const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");
    expect(queueSource).toContain("const time = queueCardTime(job);");
    expect(queueSource).toContain("{time.label}{\" \"}");
  });
});

// R59 publishing-flow L4: the Cancel series toast is worded by seriesCancelToast.
describe("Cancel series toast", () => {
  it("comes from seriesCancelToast", () => {
    const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");
    expect(queueSource).toContain("toast.success(seriesCancelToast(data));");
    expect(queueSource).not.toContain("had already started publishing");
  });
});

// R73-T item 12: the page is called Create in the app's menu, not "the composer".
describe("Queue texts name the Create page", () => {
  const queueSource = readFileSync(fileURLToPath(new URL("./queue-view.tsx", import.meta.url)), "utf8");

  it("the empty Queue and the Cancel dialog say the Create page", () => {
    expect(queueSource).toContain(
      'description="Schedule a post or save a draft from the Create page and it\'ll show up here."',
    );
    // R96-O item 3: and how long its files stay (queue-view.rejectDialog.live.test.ts).
    expect(queueSource).toContain("It won&apos;t be published. You can recreate it later from the Create page;");
    expect(queueSource).not.toMatch(/from the composer/);
  });
});
