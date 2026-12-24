import { describe, expect, it, vi } from "vitest";

import { RESET_FAILED_MESSAGE, RESET_MAYBE_CHANGED_MESSAGE, resetFormProblem, signOutAfterReset, submitReset } from "./resetOutcome";

function respond(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return vi.fn(
    async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }),
  ) as unknown as typeof fetch;
}
const offline = vi.fn(async () => {
  throw new TypeError("Failed to fetch");
}) as unknown as typeof fetch;

// R15-new-customer L2: the form chooses its message by status, as
// verifyOutcome.ts does, instead of showing the route's own text.
describe("submitReset", () => {
  it("posts the token and the new password", async () => {
    const ok = respond(200, { ok: true });
    await expect(submitReset(ok, "tok", "new-password")).resolves.toEqual({ kind: "done" });
    expect(ok).toHaveBeenCalledWith(
      "/api/auth/reset-password",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ token: "tok", password: "new-password" }) }),
    );
  });

  it("an invalid or expired link (400) is the invalid-link state, not the route's text", async () => {
    const outcome = await submitReset(respond(400, { error: "This link is invalid or has expired." }), "tok", "new-password");
    expect(outcome).toEqual({ kind: "invalid_link" });
  });

  it("too many tries (429) says how long to wait, from the answer", async () => {
    const outcome = await submitReset(
      respond(429, { error: "Too many requests. Please slow down.", retryAfterSeconds: 600 }),
      "tok",
      "new-password",
    );
    expect(outcome).toEqual({
      kind: "error",
      message: "Too many tries from this network, so your password wasn't changed. Wait 10 minutes, then try again.",
    });
  });

  it("too many tries reads Retry-After when the body has no number, and says 1 minute for under a minute", async () => {
    const outcome = await submitReset(respond(429, {}, { "Retry-After": "20" }), "tok", "new-password");
    expect(outcome).toEqual({
      kind: "error",
      message: "Too many tries from this network, so your password wasn't changed. Wait 1 minute, then try again.",
    });
  });

  it("too many tries with no time at all waits the whole 15-minute window", async () => {
    const outcome = await submitReset(respond(429, "not json"), "tok", "new-password");
    expect(outcome).toEqual({
      kind: "error",
      message: "Too many tries from this network, so your password wasn't changed. Wait 15 minutes, then try again.",
    });
  });

  it("the route's own readable 5xx (the transaction rolled back) is RESET_FAILED_MESSAGE, not the route's text", async () => {
    await expect(submitReset(respond(500, { error: "Failed to reset password." }), "tok", "new-password")).resolves.toEqual({
      kind: "error",
      message: RESET_FAILED_MESSAGE,
    });
  });

  // R29 OO1 (new-customer L1): a gateway's 502/504 can come after the
  // transaction committed, so it never says the password wasn't changed.
  it("an unreadable 5xx (a gateway's page, an empty 500) says the password may have changed", async () => {
    const gateway = vi.fn(
      async () => new Response("<html>504 Gateway Timeout</html>", { status: 504, headers: { "content-type": "text/html" } }),
    ) as unknown as typeof fetch;
    const empty = vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    for (const fetchImpl of [gateway, empty]) {
      await expect(submitReset(fetchImpl, "tok", "new-password")).resolves.toEqual({ kind: "error", message: RESET_MAYBE_CHANGED_MESSAGE });
    }
  });

  // R28 NN2 (new-customer L2): the reset may have gone through, and a retry
  // would then show the dead-link card.
  it("no answer: the password may have changed", async () => {
    await expect(submitReset(offline, "tok", "new-password")).resolves.toEqual({ kind: "error", message: RESET_MAYBE_CHANGED_MESSAGE });
  });
});

describe("reset password failure sentences", () => {
  it("say what happened and what to do", () => {
    expect(RESET_FAILED_MESSAGE).toBe("Your password wasn't changed. Try again in a minute.");
    expect(RESET_MAYBE_CHANGED_MESSAGE).toBe(
      "Vibe Socials' answer didn't reach you, so your password may have changed. If your connection dropped, reconnect first. Then log in with your new password. If that doesn't work, request a new link: this one may be used up.",
    );
  });
});

// R18 new-customer L1 (= security L1, pages L1): the reset ended the session on
// the server, so this browser signs out too and "Log in" opens the form.
describe("signOutAfterReset", () => {
  it("signs this browser out once after a successful reset, staying on the page", async () => {
    const signOut = vi.fn(async () => undefined);
    await signOutAfterReset({ kind: "done" }, signOut);
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledWith({ redirect: false });
  });

  it("leaves the session alone when the password was not changed", async () => {
    const signOut = vi.fn(async () => undefined);
    await signOutAfterReset({ kind: "invalid_link" }, signOut);
    await signOutAfterReset({ kind: "error", message: RESET_FAILED_MESSAGE }, signOut);
    expect(signOut).not.toHaveBeenCalled();
  });

  it("does not fail when signing out fails, so the success message still shows", async () => {
    const signOut = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(signOutAfterReset({ kind: "done" }, signOut)).resolves.toBeUndefined();
  });
});

// R46 security L3: the route refuses a password over 72 bytes, and every 400
// reads as a dead link here, so the form refuses it first with the route's sentence.
describe("resetFormProblem", () => {
  it("refuses a password over 72 bytes with the route's sentence", () => {
    const long = "密".repeat(25);
    expect(resetFormProblem(long, long)).toBe(
      "Use a shorter password: at most 72 bytes. Accented and non-Latin letters count as 2 to 3 bytes.",
    );
  });

  it("keeps the match and 8-character checks, and passes a good password", () => {
    expect(resetFormProblem("goodpassword", "goodpasswore")).toBe("Passwords don't match.");
    expect(resetFormProblem("short", "short")).toBe("Password must be at least 8 characters.");
    expect(resetFormProblem("x".repeat(72), "x".repeat(72))).toBeNull();
  });
});

describe("submitReset: workspaces left by a reset that first confirms the address (red team 2026-12-24)", () => {
  it("carries it from the answer", async () => {
    const answer = (async () => Response.json({ ok: true, leftWorkspaces: true })) as unknown as typeof fetch;
    await expect(submitReset(answer, "tok", "new-password")).resolves.toEqual({ kind: "done", leftWorkspaces: true });
  });
});
