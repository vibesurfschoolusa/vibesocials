import { describe, expect, it } from "vitest";

import { queueMayHaveGoneThroughText } from "./queueActions";
import { scheduleDraft, type FetchLike, type ScheduleDraftResult } from "./scheduleDraft";

const SCHEDULED_AT = "2026-12-01T10:00:00.000Z";

/** A scripted step: a Response to return, or an Error to throw (network failure). */
type Step = Response | Error;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Records every call and plays the scripted steps in order. */
function fakeFetch(steps: Step[]) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, body: JSON.parse(init.body) });
    const step = steps[calls.length - 1];
    if (!step) throw new Error(`unexpected fetch #${calls.length} to ${url}`);
    if (step instanceof Error) throw step;
    return step;
  };
  return { fetchFn, calls };
}

// R31 pages L2: both requests carry the workspace the Queue was drawn for.
const PATCH_CALL = { method: "PATCH", url: "/api/posts/job-1", body: { baseCaption: "New caption", workspaceId: "ws-1" } };
const PUBLISH_CALL = {
  method: "POST",
  url: "/api/posts/job-1/publish",
  body: { scheduledFor: SCHEDULED_AT, workspaceId: "ws-1" },
};

function run(
  steps: Step[],
  overrides: Partial<Parameters<typeof scheduleDraft>[0]> = {},
) {
  const { fetchFn, calls } = fakeFetch(steps);
  const promise = scheduleDraft({
    fetchFn,
    jobId: "job-1",
    caption: "New caption",
    originalCaption: "Old caption",
    scheduledForIso: SCHEDULED_AT,
    submitsForApproval: false,
    workspaceId: "ws-1",
    ...overrides,
  });
  return promise.then((result) => ({ result, calls }));
}

describe("scheduleDraft — (a) PATCH the caption only if it changed", () => {
  it("changed caption: PATCH first, then publish with scheduledFor", async () => {
    const { calls } = await run([json(200, { ok: true }), json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT })]);
    expect(calls).toEqual([PATCH_CALL, PUBLISH_CALL]);
  });

  const unchanged: Array<[string, string | null, string]> = [
    ["identical", "New caption", "New caption"],
    ["only surrounding whitespace differs", "  New caption ", "New caption"],
    ["no original caption and an empty new one", null, ""],
  ];
  it.each(unchanged)("unchanged caption (%s): no PATCH, only publish", async (_name, original, caption) => {
    const { calls } = await run(
      [json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT })],
      { originalCaption: original, caption },
    );
    expect(calls).toEqual([PUBLISH_CALL]);
  });
});

describe("scheduleDraft — (b) a failed PATCH never reaches publish", () => {
  it("surfaces the server's error and reports the caption as NOT saved", async () => {
    const { result, calls } = await run([json(409, { error: "This post can no longer be edited.", code: "NOT_EDITABLE" })]);
    expect(calls).toEqual([PATCH_CALL]);
    expect(result).toEqual({
      kind: "failed",
      reason: "caption_save_failed",
      error: "This post can no longer be edited.",
      captionSaved: false,
      movedOn: { reload: true },
    });
  });

  // An unreadable 5xx is no answer (see "no answer" below); a 4xx without a sentence gets the fallback.
  it("falls back to a generic message when a refusal's body is unreadable", async () => {
    const { result, calls } = await run([new Response("<html>oops</html>", { status: 400 })]);
    expect(calls).toHaveLength(1);
    expect(result).toEqual({
      kind: "failed",
      reason: "caption_save_failed",
      error: "Couldn't save your changes.",
      captionSaved: false,
    });
  });
});

describe("scheduleDraft — (c)/(d) a failed publish reports the server error and what already landed", () => {
  const rows: Array<[string, Step[], Partial<Parameters<typeof scheduleDraft>[0]>, ScheduleDraftResult]> = [
    [
      "caption PATCH landed, publish 409: error surfaced, caption reported saved (partial-save patch)",
      [json(200, { ok: true }), json(409, { code: "AWAITING_APPROVAL", error: "This post is waiting for an owner's approval." })],
      {},
      {
        kind: "failed",
        reason: "publish_failed",
        error: "This post is waiting for an owner's approval. Your caption changes were saved.",
        captionSaved: true,
        movedOn: { reload: true },
      },
    ],
    [
      "caption PATCH landed, publish 503 DISPATCH_FAILED",
      [json(200, { ok: true }), json(503, { code: "DISPATCH_FAILED", error: "Couldn't start publishing. Please try again." })],
      {},
      {
        kind: "failed",
        reason: "publish_failed",
        error: "Couldn't start publishing. Please try again. Your caption changes were saved.",
        captionSaved: true,
        movedOn: { reload: true },
      },
    ],
    [
      "caption unchanged (no PATCH), publish 400 past time: nothing was saved",
      [json(400, { error: "Scheduled time must be in the future." })],
      { originalCaption: "New caption" },
      {
        kind: "failed",
        reason: "publish_failed",
        error: "Scheduled time must be in the future.",
        captionSaved: false,
      },
    ],
    [
      "no error text, plain scheduling: generic schedule fallback",
      [json(200, { ok: true }), new Response("nope", { status: 400 })],
      { submitsForApproval: false },
      {
        kind: "failed",
        reason: "publish_failed",
        error: "Couldn't schedule this post.",
        captionSaved: true,
      },
    ],
    [
      "no error text, held member: approval-flavoured fallback",
      [json(200, { ok: true }), new Response("nope", { status: 400 })],
      { submitsForApproval: true },
      {
        kind: "failed",
        reason: "publish_failed",
        error: "Couldn't submit this post for approval.",
        captionSaved: true,
      },
    ],
  ];

  it.each(rows)("%s", async (_name, steps, overrides, expected) => {
    const { result } = await run(steps, overrides);
    expect(result).toEqual(expected);
  });
});

describe("scheduleDraft — (e) success maps the publish response onto the card", () => {
  it("200 scheduled (owner / no approval): scheduled at the returned time, caption included", async () => {
    const { result } = await run([json(200, { ok: true }), json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT })]);
    expect(result).toEqual({
      kind: "scheduled",
      patch: { caption: "New caption", status: "scheduled", scheduledFor: SCHEDULED_AT },
      message: "Post scheduled.",
      captionSaved: true,
    });
  });

  it("202 pending (member under approval): pending draft keeping the proposed time", async () => {
    const { result } = await run(
      [json(202, { ok: true, status: "draft", approvalState: "pending", scheduledFor: SCHEDULED_AT })],
      { originalCaption: "New caption", submitsForApproval: true },
    );
    expect(result).toEqual({
      kind: "scheduled",
      patch: {
        caption: "New caption",
        status: "draft",
        approvalState: "pending",
        scheduledFor: SCHEDULED_AT,
      },
      message: "Sent for approval",
      captionSaved: false,
    });
  });
});

// R27 MM4 review: a lost answer may have gone through. The caller reloads the
// Queue (reason "no_answer") and the text says to check before pressing again.
describe("scheduleDraft — no answer", () => {
  it("throw before the PATCH lands: the changes may have been saved, caption NOT reported saved, publish never attempted", async () => {
    const { result, calls } = await run([new TypeError("Failed to fetch")]);
    expect(calls).toEqual([PATCH_CALL]);
    expect(result).toEqual({
      kind: "failed",
      reason: "no_answer",
      error: queueMayHaveGoneThroughText("edit"),
      captionSaved: false,
    });
  });

  it("throw on publish after the PATCH landed: it may have been scheduled, caption reported saved", async () => {
    const { result, calls } = await run([json(200, { ok: true }), new TypeError("Failed to fetch")]);
    expect(calls).toEqual([PATCH_CALL, PUBLISH_CALL]);
    expect(result).toEqual({
      kind: "failed",
      reason: "no_answer",
      error: queueMayHaveGoneThroughText("schedule"),
      captionSaved: true,
    });
  });

  it("a member's submission says it may have been sent for approval", async () => {
    const { result } = await run([new TypeError("Failed to fetch")], { originalCaption: "New caption", submitsForApproval: true });
    expect(result).toMatchObject({ kind: "failed", reason: "no_answer", error: queueMayHaveGoneThroughText("submit"), captionSaved: false });
  });

  it("a gateway's 502/504 page is no answer too, on either step", async () => {
    const onPatch = await run([new Response("<html>bad gateway</html>", { status: 504 })]);
    expect(onPatch.result).toMatchObject({ reason: "no_answer", error: queueMayHaveGoneThroughText("edit") });
    const onPublish = await run([json(200, { ok: true }), new Response("<html>bad gateway</html>", { status: 502 })]);
    expect(onPublish.result).toMatchObject({ reason: "no_answer", error: queueMayHaveGoneThroughText("schedule"), captionSaved: true });
  });

  it("the route's own 5xx stays a refusal with its sentence", async () => {
    const { result } = await run([json(200, { ok: true }), json(503, { code: "DISPATCH_FAILED", error: "Couldn't start." })]);
    expect(result).toMatchObject({ kind: "failed", reason: "publish_failed", error: "Couldn't start. Your caption changes were saved." });
  });
});

describe("scheduleDraft — an unreadable publish response is an ERROR, never a success", () => {
  const SAVED_STEP = json(200, { ok: true });
  const rows: Array<[string, () => Response]> = [
    ["2xx with a non-JSON body", () => new Response("<html>gateway</html>", { status: 200 })],
    ["2xx with an empty body", () => new Response(null, { status: 202 })],
    ["2xx with JSON null", () => json(200, null)],
    ["2xx with an unrelated object", () => json(200, { ok: true })],
    ["2xx claiming in_progress (not what a schedule request returns)", () => json(202, { ok: true, status: "in_progress" })],
    ["2xx scheduled but without a time", () => json(200, { ok: true, status: "scheduled" })],
  ];

  it.each(rows)("%s", async (_name, makeResponse) => {
    const { result } = await run([SAVED_STEP, makeResponse()]);
    expect(result).toEqual({
      kind: "failed",
      reason: "unreadable_response",
      error: "Couldn't confirm what happened to this post. Check the Queue before trying again.",
      captionSaved: true,
    });
  });

  it("is distinct from a 4xx unreadable body, which stays a plain publish failure", async () => {
    const { result } = await run([SAVED_STEP, new Response("<html>refused</html>", { status: 400 })]);
    expect(result).toMatchObject({ kind: "failed", reason: "publish_failed" });
  });
});

describe("scheduleDraft — per-platform captions", () => {
  const SCHEDULED = () => json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT });

  it("sends changed per-platform captions with the caption in the PATCH", async () => {
    const { calls } = await run([json(200, { ok: true }), SCHEDULED()], {
      perPlatformOverrides: { x: "Short for X" },
    });
    expect(calls).toEqual([
      {
        method: "PATCH",
        url: "/api/posts/job-1",
        body: { baseCaption: "New caption", perPlatformOverrides: { x: "Short for X" }, workspaceId: "ws-1" },
      },
      PUBLISH_CALL,
    ]);
  });

  // R78-E: only what changed is sent, so an unchanged caption stays out.
  it("PATCHes only the per-platform captions when they alone changed (caption unchanged)", async () => {
    const { calls } = await run([json(200, { ok: true }), SCHEDULED()], {
      originalCaption: "New caption",
      perPlatformOverrides: { linkedin: "For LinkedIn" },
    });
    expect(calls[0]).toEqual({
      method: "PATCH",
      url: "/api/posts/job-1",
      body: { perPlatformOverrides: { linkedin: "For LinkedIn" }, workspaceId: "ws-1" },
    });
    expect(calls).toHaveLength(2);
  });

  it("sends null to remove every per-platform caption", async () => {
    const { calls } = await run([json(200, { ok: true }), SCHEDULED()], {
      originalCaption: "New caption",
      perPlatformOverrides: null,
    });
    expect(calls[0].body).toEqual({ perPlatformOverrides: null, workspaceId: "ws-1" });
  });

  it("leaves the field out when the per-platform captions were not edited", async () => {
    const { calls } = await run([json(200, { ok: true }), SCHEDULED()]);
    expect(calls[0].body).toEqual({ baseCaption: "New caption", workspaceId: "ws-1" });
  });
});

// R31 publishing L3-L5: the draft branch of Edit reads a refusal by the same
// rule as every other post action (queueActions postActionRefusal).
describe("scheduleDraft — a post that moved on", () => {
  it("started publishing, on the PATCH: the route's sentence and a reload", async () => {
    const error = "This post has started publishing, so it can't be edited. Check Activity to see how it goes.";
    const { result } = await run([json(409, { error, code: "NOT_EDITABLE" })]);
    expect(result).toEqual({ kind: "failed", reason: "caption_save_failed", error, captionSaved: false, movedOn: { reload: true } });
  });

  it("deleted: a 404 says it no longer exists, never Not found", async () => {
    const { result } = await run([json(404, { error: "Not found" })]);
    expect(result).toMatchObject({ error: "This post no longer exists.", movedOn: { reload: true } });
  });

  it("scheduled by someone else, on the publish: a reload, the caption reported saved", async () => {
    const { result } = await run([json(200, { ok: true }), json(409, { error: "Only a draft can be scheduled here.", code: "NOT_A_DRAFT" })]);
    expect(result).toEqual({
      kind: "failed",
      reason: "publish_failed",
      error: "Only a draft can be scheduled here. Your caption changes were saved.",
      captionSaved: true,
      movedOn: { reload: true },
    });
  });

  it("another workspace: the sentence, and no reload into that workspace", async () => {
    const error = "You switched workspace in another tab. Reload this page, then try again.";
    const { result } = await run([json(409, { error, code: "WORKSPACE_CHANGED" })]);
    expect(result).toMatchObject({ error, movedOn: { reload: false } });
  });

  it("a draft still editable: a plain refusal (429) is not moved on", async () => {
    const { result } = await run([json(200, { ok: true }), json(429, { error: "Daily limit reached." })]);
    expect(result).toEqual({ kind: "failed", reason: "publish_failed", error: "Daily limit reached.", captionSaved: true });
  });
});

// Lead review: the caption PATCH landed, then the publish found the draft
// scheduled by someone else. The sentence says the caption was saved, so the
// dialog does not tell the person to copy what they typed.
describe("scheduleDraft — the caption was saved, then the post moved on", () => {
  it("says the new time wasn't saved and the caption was", async () => {
    const error = "This post is scheduled now (someone else scheduled it), so the new time wasn't saved.";
    const { result } = await run([json(200, { ok: true }), json(409, { error, code: "NOT_A_DRAFT" })]);
    expect(result).toEqual({
      kind: "failed",
      reason: "publish_failed",
      error: `${error} Your caption changes were saved.`,
      captionSaved: true,
      movedOn: { reload: true },
    });
  });

  it("nothing saved: the route's sentence alone", async () => {
    const error = "This post is scheduled now (someone else scheduled it), so the new time wasn't saved.";
    const { result } = await run([json(409, { error, code: "NOT_A_DRAFT" })], { originalCaption: "New caption" });
    expect(result).toMatchObject({ error, captionSaved: false, movedOn: { reload: true } });
  });
});

// R78-E: a stale page never overwrites newer work. The PATCH carries the
// version the dialog showed, and the version it wrote comes back for the next save.
describe("scheduleDraft - the version the dialog showed", () => {
  const SCHEDULED = () => json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT });
  const SHOWN = "2026-12-01T08:00:00.000Z";
  const WRITTEN = "2026-12-01T08:05:00.000Z";

  // R79-P: the publish is pinned too, to the version the PATCH just wrote, or
  // with no PATCH to the one the card shows.
  it("the PATCH carries it; the publish carries the version the PATCH wrote", async () => {
    const { calls } = await run([json(200, { ok: true, updatedAt: WRITTEN }), SCHEDULED()], { shownUpdatedAt: SHOWN });
    expect(calls[0]!.body).toEqual({ baseCaption: "New caption", shownUpdatedAt: SHOWN, workspaceId: "ws-1" });
    expect(calls[1]).toEqual({ ...PUBLISH_CALL, body: { ...PUBLISH_CALL.body, shownUpdatedAt: WRITTEN } });
  });

  it("only a time (no PATCH): the publish carries the version the card shows", async () => {
    const { calls } = await run([SCHEDULED()], { originalCaption: "New caption", shownUpdatedAt: SHOWN });
    expect(calls).toEqual([{ ...PUBLISH_CALL, body: { ...PUBLISH_CALL.body, shownUpdatedAt: SHOWN } }]);
  });

  it("a pinned PATCH whose answer has no version: the publish keeps the shown one (refused if the post moved)", async () => {
    const { calls } = await run([json(200, { ok: true }), SCHEDULED()], { shownUpdatedAt: SHOWN });
    expect((calls[1]!.body as { shownUpdatedAt?: string }).shownUpdatedAt).toBe(SHOWN);
  });

  it("no version shown (an older page): neither request carries one, and no version is taken from an answer", async () => {
    const pinnedAnswer = json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT, updatedAt: WRITTEN });
    const { result, calls } = await run([json(200, { ok: true, updatedAt: WRITTEN }), pinnedAnswer]);
    expect(calls).toEqual([PATCH_CALL, PUBLISH_CALL]);
    expect(result).toMatchObject({ kind: "scheduled", captionSaved: true });
    expect(result).not.toHaveProperty("updatedAt");
    expect((result as { patch: object }).patch).not.toHaveProperty("updatedAt");
  });

  it("the publish's own version (pinned) goes to the card", async () => {
    const PUBLISHED = "2026-12-01T08:06:00.000Z";
    const { result } = await run(
      [json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT, updatedAt: PUBLISHED })],
      { originalCaption: "New caption", shownUpdatedAt: SHOWN },
    );
    expect(result).toMatchObject({ kind: "scheduled", patch: { updatedAt: PUBLISHED } });
  });

  it("changed in the meantime, only a time sent: the publish's POST_CHANGED is a moved-on refusal", async () => {
    const { result } = await run([json(409, { error: "This post changed in the meantime. Try again.", code: "POST_CHANGED" })], {
      originalCaption: "New caption",
      shownUpdatedAt: SHOWN,
    });
    expect(result).toMatchObject({ kind: "failed", reason: "publish_failed", captionSaved: false, movedOn: { reload: true } });
  });

  it("an older post with no caption of its own sends its unchanged caption when told to", async () => {
    const { calls } = await run([json(200, { ok: true }), SCHEDULED()], {
      originalCaption: "New caption",
      captionEdited: true,
      perPlatformOverrides: { x: "For X" },
    });
    expect(calls[0]!.body).toEqual({ baseCaption: "New caption", perPlatformOverrides: { x: "For X" }, workspaceId: "ws-1" });
  });

  it("a changed caption the dialog says not to send stays out (nothing else: no PATCH)", async () => {
    const { calls } = await run([SCHEDULED()], { captionEdited: false });
    expect(calls).toEqual([PUBLISH_CALL]);
  });

  it("the version written comes back, scheduled or not", async () => {
    const done = await run([json(200, { ok: true, updatedAt: WRITTEN }), SCHEDULED()], { shownUpdatedAt: SHOWN });
    expect(done.result).toMatchObject({ kind: "scheduled", updatedAt: WRITTEN });
    const partial = await run([json(200, { ok: true, updatedAt: WRITTEN }), json(400, { error: "Scheduled time must be in the future." })], {
      shownUpdatedAt: SHOWN,
    });
    expect(partial.result).toMatchObject({ kind: "failed", captionSaved: true, updatedAt: WRITTEN });
  });

  it("changed in the meantime: the PATCH's POST_CHANGED stops it before the publish", async () => {
    const { result, calls } = await run([json(409, { error: "This post changed in the meantime. Try again.", code: "POST_CHANGED" })], {
      shownUpdatedAt: SHOWN,
    });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ kind: "failed", reason: "caption_save_failed", captionSaved: false, movedOn: { reload: true } });
  });
});

// Review 27 Dec 2026: photos taken out in the Edit dialog go with the caption's PATCH.
describe("scheduleDraft - photos taken out", () => {
  const scheduled = () => json(200, { ok: true, status: "scheduled", scheduledFor: SCHEDULED_AT });

  it("sends them even when the caption is unchanged", async () => {
    const { calls } = await run([json(200, { ok: true }), scheduled()], { caption: "Old caption", removePhotoIds: ["m2"] });
    expect(calls).toEqual([{ ...PATCH_CALL, body: { removePhotoIds: ["m2"], workspaceId: "ws-1" } }, PUBLISH_CALL]);
  });

  it("sends no such field when none is taken out", async () => {
    const { calls } = await run([json(200, { ok: true }), scheduled()], { removePhotoIds: [] });
    expect(calls).toEqual([PATCH_CALL, PUBLISH_CALL]);
  });

  it("says the photos were saved when the post moved on before it was scheduled", async () => {
    const refusal = json(409, { error: "Only a draft can be scheduled here." });
    const { result } = await run([json(200, { ok: true }), refusal], { removePhotoIds: ["m2"] });
    expect(result).toMatchObject({
      kind: "failed",
      captionSaved: true,
      error: "Only a draft can be scheduled here. Your caption and photo changes were saved.",
    });
  });
});
