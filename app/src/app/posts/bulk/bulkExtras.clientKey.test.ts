import { describe, expect, it } from "vitest";

import { BULK_ALREADY_CREATED_NOTE } from "@/lib/bulkDraft";
import { toDateTimeLocalValue } from "@/lib/scheduling";
import { alreadyCreatedRow, buildBulkRowBody, bulkRowResultText, isAlreadyCreatedAnswer } from "./bulkExtras";

/**
 * R105-A fix round 3: each row's request carries the row's own id as the
 * post's key, so the server creates the post once however often it is asked
 * (another tab, a duplicated tab, a send whose answer was lost). An "already
 * created" answer marks the row sent, with its own line.
 */

const BASE = {
  deferred: { draft: true as const },
  workspaceId: "ws_1",
  youtubePrivacy: "public" as const,
  googleMetadata: { postType: "update" as const },
  stories: { instagram: false, facebook: false },
  coverFields: {},
};
const blob = { url: "https://blob.example/a.jpg", filename: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 };

describe("the row's key", () => {
  it("an uploaded file's row and a Media item's row both send their id", () => {
    const upload = buildBulkRowBody({
      ...BASE,
      row: { id: "1733400000000-abcd1234", mimeType: "image/jpeg", blob, mediaItemId: null, caption: "Hi", altText: "" },
      platforms: ["x"],
    });
    expect(upload).toMatchObject({ clientKey: "1733400000000-abcd1234", blobUrl: blob.url });
    const media = buildBulkRowBody({
      ...BASE,
      row: { id: "row-2", mimeType: "image/jpeg", blob, mediaItemId: "media-1", caption: "Hi", altText: "" },
      platforms: ["x"],
    });
    expect(media).toMatchObject({ clientKey: "row-2", mediaItemId: "media-1" });
  });
});

describe("an already created answer", () => {
  it("is told apart from a new post", () => {
    expect(isAlreadyCreatedAnswer({ alreadyCreated: true, postJob: { id: "p" } })).toBe(true);
    expect(isAlreadyCreatedAnswer({ postJob: { id: "p" } })).toBe(false);
    expect(isAlreadyCreatedAnswer(null)).toBe(false);
  });

  // Fix round 4: the row shows the stored post as the Queue does, never this press's time or kind.
  const answer = (existing: Record<string, unknown>) => ({ alreadyCreated: true, postJob: { id: "p" }, existing });
  const AT = "2026-12-06T09:00:00.000Z";

  it("scheduled: its own stored time, not the row's", () => {
    expect(alreadyCreatedRow(answer({ status: "scheduled", scheduledFor: AT, awaitingApproval: false }))).toEqual({
      result: `Scheduled. ${BULK_ALREADY_CREATED_NOTE}`,
      when: toDateTimeLocalValue(new Date(AT)),
    });
  });

  it("a draft: saved as a draft, no time", () => {
    expect(alreadyCreatedRow(answer({ status: "draft", scheduledFor: null, awaitingApproval: false }))).toEqual({
      result: `Saved as a draft. ${BULK_ALREADY_CREATED_NOTE}`,
      when: "",
    });
  });

  it("held for approval: sent for approval, keeping the time it was held with", () => {
    expect(alreadyCreatedRow(answer({ status: "draft", scheduledFor: AT, awaitingApproval: true }))).toEqual({
      result: `Sent for approval. ${BULK_ALREADY_CREATED_NOTE}`,
      when: toDateTimeLocalValue(new Date(AT)),
    });
  });

  it("published, publishing, a problem, cancelled", () => {
    const of = (status: string) => alreadyCreatedRow(answer({ status, scheduledFor: null, awaitingApproval: false }))?.result;
    expect(of("completed")).toBe(`Published. ${BULK_ALREADY_CREATED_NOTE}`);
    expect(of("pending")).toBe(`Publishing. ${BULK_ALREADY_CREATED_NOTE}`);
    expect(of("in_progress")).toBe(`Publishing. ${BULK_ALREADY_CREATED_NOTE}`);
    expect(of("failed")).toBe(`Had a problem: open Activity to see why. ${BULK_ALREADY_CREATED_NOTE}`);
    expect(of("cancelled")).toBe(`Cancelled. ${BULK_ALREADY_CREATED_NOTE}`);
  });

  it("an answer that isn't 'already created' is none of these", () => {
    expect(alreadyCreatedRow({ postJob: { id: "p" } })).toBeNull();
    expect(BULK_ALREADY_CREATED_NOTE).toBe("Already created, from another tab or an earlier try.");
  });

  it("a new post's line is as before", () => {
    expect(bulkRowResultText({ heldForApproval: false, mode: "schedule", body: {} })).toBe("Scheduled");
  });
});
