import { describe, expect, it, vi } from "vitest";

import { sendPostRequest, submitErrorText } from "./postSubmitFailure";
import { explainUploadFailure, UPLOAD_OFFLINE_MESSAGE } from "./uploadFailure";

// R24 JJ2 follow-up: what Create's Post button says when the press fails
// before an answer: an upload that never reached us, or the post request lost.
describe("Create's submit failure", () => {
  const offline = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
  const LOST =
    "Vibe Socials' answer didn't reach you, so the post may have been saved. If your connection dropped, reconnect first. Send it again: if it was saved, it won't be posted twice.";
  const FULL = "This workspace's media storage is full (5.0 GB). Delete media you no longer need on the Media page, then upload again.";

  it("upload offline at submit: the upload sentence", async () => {
    const explained = await explainUploadFailure(new TypeError("Failed to fetch"), "ws-1", offline);
    expect(submitErrorText(explained)).toBe(UPLOAD_OFFLINE_MESSAGE);
  });

  it("storage full: as today", async () => {
    const answer = (async () => Response.json({ storageFull: true, error: FULL })) as unknown as typeof fetch;
    const explained = await explainUploadFailure(new Error("Vercel Blob: Failed to  retrieve the client token"), "ws-1", answer);
    expect(submitErrorText(explained)).toBe(FULL);
  });

  // R111-N: every Create post carries its key (lib/createDraft.ts), so a lost
  // answer is safe to send again: the server makes one post per key.
  it("post request offline: it may have been saved, and sending again won't post it twice", async () => {
    const error = await sendPostRequest("{}", offline).catch((err: unknown) => err);
    expect(submitErrorText(error)).toBe(LOST);
  });

  it("a route refusal and a success: the answer comes back as it is", async () => {
    for (const answer of [Response.json({ error: "Refused" }, { status: 400 }), Response.json({ ok: true })]) {
      const fetchImpl = vi.fn(async () => answer);
      await expect(sendPostRequest('{"a":1}', fetchImpl as unknown as typeof fetch)).resolves.toBe(answer);
      expect(fetchImpl).toHaveBeenCalledWith("/api/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"a":1}',
      });
    }
  });

  // R26 LL3 item 2: a gateway's own 502/504 page can come after the post was
  // created (a timeout while the hand-off or the email hangs), so an error
  // answer that isn't the route's JSON reads like a lost connection.
  it.each([
    ["a 504 HTML page", () => new Response("<html>Gateway Timeout</html>", { status: 504 })],
    ["an empty 502", () => new Response(null, { status: 502 })],
    ["a 500 with JSON that isn't the route's", () => Response.json({ hello: 1 }, { status: 500 })],
  ])("%s: the post may exist, and sending again is safe", async (_name, make) => {
    const fetchImpl = (async () => make()) as unknown as typeof fetch;
    const error = await sendPostRequest("{}", fetchImpl).catch((err: unknown) => err);
    expect(submitErrorText(error)).toBe(LOST);
  });

  it("the route's own 5xx JSON and a 4xx page come back as they are, still readable", async () => {
    for (const answer of [
      Response.json({ code: "DISPATCH_FAILED", error: "Couldn't start publishing. Please try again." }, { status: 503 }),
      Response.json({ error: "Failed to create post" }, { status: 500 }),
      new Response("<html>Not found</html>", { status: 404 }),
    ]) {
      const got = await sendPostRequest("{}", (async () => answer) as unknown as typeof fetch);
      expect(got).toBe(answer);
      await expect(got.text()).resolves.toBeTruthy();
    }
  });

  it("anything else keeps today's text", () => {
    expect(submitErrorText(new Error("boom"))).toBe("Unexpected error while creating post.");
    expect(submitErrorText(new TypeError("x is undefined"))).toBe("Unexpected error while creating post.");
    expect(submitErrorText("??")).toBe("Unexpected error while creating post.");
  });
});
