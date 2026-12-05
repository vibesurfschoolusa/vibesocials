import { describe, expect, it } from "vitest";

import { BULK_ALREADY_SENT_TEXT } from "@/lib/bulkDraft";
import { buildBulkRowBody, bulkRowResultText, isAlreadyCreatedAnswer } from "./bulkExtras";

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

  it("its row says it was already sent", () => {
    expect(bulkRowResultText({ heldForApproval: false, mode: "schedule", body: { alreadyCreated: true } })).toBe(BULK_ALREADY_SENT_TEXT);
    expect(BULK_ALREADY_SENT_TEXT).toBe("Already sent, from another tab or an earlier try");
  });
});
