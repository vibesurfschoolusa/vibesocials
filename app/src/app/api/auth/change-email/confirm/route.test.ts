import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hashAccountToken } from "@/lib/accountToken";

// R5 new-customer L4: following the link sent to the new address makes the change.
const {
  checkRateLimitMock,
  findUniqueMock,
  claimMock,
  userUpdateMock,
  accountTokenDeleteManyMock,
  requestDeleteManyMock,
  deliverAccountEmailMock,
  getCurrentUserMock,
  followMock,
  afterMock,
  accountUndoWindowUntilMock,
  addressHeldUntilMock,
  notifyOperatorMock,
  loggerErrorMock,
} = vi.hoisted(() => ({
  notifyOperatorMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  accountUndoWindowUntilMock: vi.fn(),
  addressHeldUntilMock: vi.fn(),
  afterMock: vi.fn(),
  getCurrentUserMock: vi.fn(),
  followMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  findUniqueMock: vi.fn(),
  claimMock: vi.fn(),
  userUpdateMock: vi.fn(),
  accountTokenDeleteManyMock: vi.fn(),
  requestDeleteManyMock: vi.fn(),
  deliverAccountEmailMock: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: afterMock,
}));
vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperatorAfterResponse: notifyOperatorMock }));
vi.mock("@/lib/logger", () => ({ logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/server/billing/customerEmail", () => ({ followEmailChangeInStripe: followMock }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/server/auth/undoWindow", () => ({
  accountUndoWindowUntil: accountUndoWindowUntilMock,
  addressHeldUntil: addressHeldUntilMock,
}));
vi.mock("@/lib/db", () => {
  const tx = {
    emailChangeRequest: { updateMany: claimMock, deleteMany: requestDeleteManyMock },
    user: { update: userUpdateMock },
    accountToken: { deleteMany: accountTokenDeleteManyMock },
  };
  return {
    prisma: {
      emailChangeRequest: { findUnique: findUniqueMock },
      $transaction: (cb: (t: unknown) => unknown) => cb(tx),
    },
  };
});
vi.mock("@/lib/accountEmails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/accountEmails")>()),
  deliverAccountEmail: deliverAccountEmailMock,
}));

import { POST } from "./route";

const NOW = Date.now();

function request(body: unknown): Request {
  return new Request("http://localhost/api/auth/change-email/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify(body),
  });
}

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    userId: "user-1",
    newEmail: "new@example.com",
    tokenHash: hashAccountToken("raw-token"),
    expiresAt: new Date(NOW + 60_000),
    usedAt: null,
    user: { email: "old@example.com", emailVerifiedAt: new Date(NOW - 86_400_000), googleLinkedAt: null },
    ...overrides,
  };
}

const USED = "This link was already used. If you just confirmed it, your email has changed.";
// R29 OO1 (security L2): the row may be gone after a confirmed change, so no "unchanged".
// R56 pages-a-2 L2: a new request retires the one before it.
const DEAD =
  "This link has expired or was already used. If you asked for the change more than once, open the newest email. If you already confirmed the change, sign in with the new address. If not, ask for the change again in Settings, Account.";

beforeEach(() => {
  for (const mock of [
    checkRateLimitMock,
    findUniqueMock,
    claimMock,
    userUpdateMock,
    accountTokenDeleteManyMock,
    requestDeleteManyMock,
    deliverAccountEmailMock,
    getCurrentUserMock,
    followMock,
    afterMock,
    accountUndoWindowUntilMock,
    addressHeldUntilMock,
    notifyOperatorMock,
    loggerErrorMock,
  ]) {
    mock.mockReset();
  }
  notifyOperatorMock.mockResolvedValue(undefined);
  accountUndoWindowUntilMock.mockResolvedValue(null);
  addressHeldUntilMock.mockResolvedValue(null);
  afterMock.mockImplementation(() => undefined);
  getCurrentUserMock.mockResolvedValue(null);
  followMock.mockResolvedValue(undefined);
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  findUniqueMock.mockResolvedValue(record());
  claimMock.mockResolvedValue({ count: 1 });
  userUpdateMock.mockResolvedValue({});
  accountTokenDeleteManyMock.mockResolvedValue({ count: 0 });
  requestDeleteManyMock.mockResolvedValue({ count: 0 });
  deliverAccountEmailMock.mockResolvedValue(true);
});

describe("POST /api/auth/change-email/confirm", () => {
  // R43 security L3: a fixed window, so the refusal says the wait it has left.
  it("over the limit with a few seconds left: says a minute, with Retry-After", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 8 });
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("8");
    await expect(response.json()).resolves.toEqual({
      error: "Too many tries. Wait a minute, then try again.",
      retryAfterSeconds: 8,
    });
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it("is rate limited by network and fails closed", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });
    expect((await POST(request({ token: "raw-token" }))).status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "ip:203.0.113.9", route: "auth/change-email-confirm", failClosed: true }),
    );
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it("answers a plain 400 for a missing, unknown or expired link and changes nothing", async () => {
    const cases: Array<[unknown, unknown]> = [
      [{}, record()],
      [{ token: "raw-token" }, null],
      [{ token: "raw-token" }, record({ expiresAt: new Date(NOW - 1000) })],
    ];
    for (const [body, found] of cases) {
      findUniqueMock.mockResolvedValue(found);
      const response = await POST(request(body));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: DEAD, reason: "not_valid" });
    }
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("changes the email, marks it verified, signs out every session and drops old account links", async () => {
    const response = await POST(request({ token: "raw-token" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, viewer: "signed_out", email: "new@example.com" });
    expect(findUniqueMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: hashAccountToken("raw-token") } }),
    );
    expect(claimMock.mock.calls[0][0].where).toMatchObject({ tokenHash: hashAccountToken("raw-token"), usedAt: null });
    // Review: the claim also stores what an undo needs.
    const claimed = claimMock.mock.calls[0][0].data;
    expect(claimed.usedAt).toBeInstanceOf(Date);
    expect(claimed.previousEmail).toBe("old@example.com");
    expect(claimed.undoTokenHash).toMatch(/^[0-9a-f]{64}$/);
    const undoTtl = claimed.undoExpiresAt.getTime() - claimed.usedAt.getTime();
    expect(undoTtl).toBe(72 * 60 * 60 * 1000);
    const update = userUpdateMock.mock.calls[0][0];
    expect(update.where).toEqual({ id: "user-1" });
    expect(update.data).toMatchObject({
      email: "new@example.com",
      googleLinkedAt: null,
      sessionVersion: { increment: 1 },
    });
    expect(update.data.emailVerifiedAt).toBeInstanceOf(Date);
    expect(accountTokenDeleteManyMock).toHaveBeenCalledWith({ where: { userId: "user-1", usedAt: null } });
    expect(requestDeleteManyMock).toHaveBeenCalledWith({ where: { userId: "user-1", usedAt: null } });
  });

  it("tells the old address about the change, with an undo link whose token matches the stored hash", async () => {
    await POST(request({ token: "raw-token" }));
    const [to, email] = deliverAccountEmailMock.mock.calls[0];
    expect(to).toBe("old@example.com");
    expect(email.text).toContain("new@example.com");
    const raw = /\/verify-email\/undo#([A-Za-z0-9_-]+)/.exec(email.text)?.[1];
    expect(raw).toBeTruthy();
    expect(hashAccountToken(raw!)).toBe(claimMock.mock.calls[0][0].data.undoTokenHash);
  });

  // R100-I item 4: the notice to the old address carries the only undo link.
  it("tries a failed notice twice more, and stops at the first that goes", async () => {
    deliverAccountEmailMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(200);
    expect(deliverAccountEmailMock).toHaveBeenCalledTimes(3);
    // The same email each time: one undo link, the one whose hash is stored.
    const texts = deliverAccountEmailMock.mock.calls.map((call) => call[1].text);
    expect(new Set(texts).size).toBe(1);
    expect(deliverAccountEmailMock.mock.calls.every((call) => call[0] === "old@example.com" && call[2] === "notice")).toBe(true);
    // R100-I fix round: one idempotency key for all three, so a try whose
    // answer was lost cannot make a second copy.
    const keys = deliverAccountEmailMock.mock.calls.map((call) => call[3]?.idempotencyKey);
    expect(keys).toEqual(Array(3).fill("security-notice/email-changed/req-1"));
    expect(loggerErrorMock).not.toHaveBeenCalled();
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  }, 5_000);

  it("after three failed tries: logs an error and tells the operator, with no address", async () => {
    deliverAccountEmailMock.mockResolvedValue(false);
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(200);
    expect(deliverAccountEmailMock).toHaveBeenCalledTimes(3);
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    const [kind, subject, lines] = notifyOperatorMock.mock.calls[0];
    expect(kind).toBe("security-notice-failed");
    const told = JSON.stringify([subject, lines, loggerErrorMock.mock.calls]);
    expect(told).not.toMatch(/old@example\.com|new@example\.com/);
    expect(told).toContain("user-1");
  }, 5_000);

  it("sends the notice once when it goes", async () => {
    await POST(request({ token: "raw-token" }));
    expect(deliverAccountEmailMock).toHaveBeenCalledTimes(1);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  // R7-new-customer H1: a mistyped sign-up address fixed with Change email
  // must not let that mailbox's owner take the account with an undo link.
  describe("from an address that was never confirmed", () => {
    const unconfirmed = () =>
      record({ user: { email: "old@example.com", emailVerifiedAt: null, googleLinkedAt: null } });

    it("makes the change but opens no undo window and keeps no previous address", async () => {
      findUniqueMock.mockResolvedValue(unconfirmed());
      const response = await POST(request({ token: "raw-token" }));
      expect(response.status).toBe(200);
      const claimed = claimMock.mock.calls[0][0].data;
      expect(claimed.usedAt).toBeInstanceOf(Date);
      expect(claimed.previousEmailUnverified).toBe(true);
      // No window: the account can change its email again and be deleted at once.
      expect(claimed).not.toHaveProperty("undoExpiresAt");
      expect(claimed).not.toHaveProperty("undoTokenHash");
      expect(claimed).not.toHaveProperty("previousEmail");
      expect(userUpdateMock.mock.calls[0][0].data).toMatchObject({ email: "new@example.com" });
    });

    it("sends the unconfirmed address no undo link and no notice naming the new address", async () => {
      findUniqueMock.mockResolvedValue(unconfirmed());
      await POST(request({ token: "raw-token" }));
      expect(deliverAccountEmailMock).not.toHaveBeenCalled();
    });

    it("still passes the change on to Stripe", async () => {
      findUniqueMock.mockResolvedValue(unconfirmed());
      await POST(request({ token: "raw-token" }));
      await afterMock.mock.calls[0][0]();
      expect(followMock).toHaveBeenCalledWith({ userId: "user-1", from: "old@example.com", to: "new@example.com" });
    });

    it("counts an account linked to Google as confirmed, as everywhere else", async () => {
      findUniqueMock.mockResolvedValue(
        record({ user: { email: "old@example.com", emailVerifiedAt: null, googleLinkedAt: new Date(NOW - 1000) } }),
      );
      await POST(request({ token: "raw-token" }));
      const claimed = claimMock.mock.calls[0][0].data;
      expect(claimed.previousEmail).toBe("old@example.com");
      expect(claimed.undoExpiresAt).toBeInstanceOf(Date);
      expect(claimed).not.toHaveProperty("previousEmailUnverified");
      expect(deliverAccountEmailMock).toHaveBeenCalledTimes(1);
    });

    it("reads whether the previous address was confirmed with the request", async () => {
      await POST(request({ token: "raw-token" }));
      expect(findUniqueMock.mock.calls[0][0].include).toEqual({
        user: { select: { email: true, emailVerifiedAt: true, googleLinkedAt: true } },
      });
    });
  });

  // Review item 5: Stripe follows, best effort, after the answer is sent.
  it("passes the change on to the Stripe customers after the response", async () => {
    await POST(request({ token: "raw-token" }));
    expect(followMock).not.toHaveBeenCalled();
    expect(afterMock).toHaveBeenCalledTimes(1);
    await afterMock.mock.calls[0][0]();
    expect(followMock).toHaveBeenCalledWith({ userId: "user-1", from: "old@example.com", to: "new@example.com" });
  });

  it("answers success at once while Stripe hangs", async () => {
    followMock.mockImplementation(() => new Promise(() => {}));
    // Run the deferred work right away, as a platform would once the answer
    // is out, and do not wait for it: the answer must not depend on it.
    afterMock.mockImplementation((task: () => unknown) => {
      void task();
    });
    const started = Date.now();
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(followMock).toHaveBeenCalledTimes(1);
  });

  it("still answers success when the Stripe update fails", async () => {
    followMock.mockRejectedValue(new Error("Stripe down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    afterMock.mockImplementation((task: () => unknown) => {
      void task();
    });
    expect((await POST(request({ token: "raw-token" }))).status).toBe(200);
  });

  // Review item 2: the page signs out only the account that changed.
  it("says whether the browser is signed in to the account that changed", async () => {
    getCurrentUserMock.mockResolvedValue({ id: "user-1" });
    await expect((await POST(request({ token: "raw-token" }))).json()).resolves.toEqual({
      ok: true,
      viewer: "this_account",
      email: "new@example.com",
    });

    findUniqueMock.mockResolvedValue(record());
    getCurrentUserMock.mockResolvedValue({ id: "someone-else" });
    await expect((await POST(request({ token: "raw-token" }))).json()).resolves.toEqual({
      ok: true,
      viewer: "other_account",
    });
  });

  // R6-pages L1: a used link opened again answers about the link, not "unchanged".
  it("says a used link was already used, and that the email has changed if this person used it", async () => {
    findUniqueMock.mockResolvedValue(record({ usedAt: new Date(NOW - 1000) }));
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: USED, used: true });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("changes nothing when the link was used in the meantime, and says it was used", async () => {
    claimMock.mockResolvedValue({ count: 0 });
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: USED, used: true });
    expect(userUpdateMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  // R65 pages-a-2 L1: the page's only control is "Go to Settings", so the sentence names the step.
  it("says so when another account took the address meanwhile, and how to use another address", async () => {
    userUpdateMock.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }));
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "Another Vibe Socials account now signs in with this address, so your email is unchanged. To use another address, ask for the change again in Settings, Account.",
    });
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  // R65 pages-a-2 L1: only the P2002 sentence changed; the other refusals are pinned by their own tests.
  it("an unexpected failure of the update: the 500 sentence as before", async () => {
    userUpdateMock.mockRejectedValue(Object.assign(new Error("boom"), { code: "P2034" }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Something went wrong on our side. Your email is unchanged, and this link still works. Please try again in a minute.",
    });
  });

  // R6-security M1: an open undo window keeps the previous address free for it.
  it("refuses an address another account's undo may still put back, and changes nothing", async () => {
    addressHeldUntilMock.mockResolvedValue(new Date("2026-11-17T12:00:00.000Z"));
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "This address was another Vibe Socials account's sign-in email until recently, and that account can take it back until November 17, 2026, so your email is unchanged. After that, ask for the change again in Settings, Account.",
      reason: "held",
      until: "2026-11-17T12:00:00.000Z",
    });
    expect(addressHeldUntilMock).toHaveBeenCalledWith(expect.anything(), "new@example.com", expect.any(Date));
    expect(claimMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  it("refuses while this account's last change can still be undone, and changes nothing", async () => {
    const until = new Date("2026-11-17T12:00:00.000Z");
    accountUndoWindowUntilMock.mockResolvedValue(until);
    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "You changed your email recently; you can change it again after November 17, 2026.",
      reason: "locked",
      until: until.toISOString(),
    });
    expect(accountUndoWindowUntilMock).toHaveBeenCalledWith(expect.anything(), "user-1", expect.any(Date));
    expect(claimMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("answers 400 Invalid JSON body for a body that isn't an object", async () => {
    for (const raw of ["null", "[1]", "{not json"]) {
      const response = await POST(
        new Request("http://localhost/api/auth/change-email/confirm", { method: "POST", headers: { "Content-Type": "application/json" }, body: raw }),
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body" });
    }
  });
});

// R118-P item 4: an operator's confirmed change to an address not in
// ADMIN_EMAILS ends their operator status; the ADMIN_EMAILS addresses (the
// old one among them) are told, by the user id only.
describe("POST /api/auth/change-email/confirm: an operator moving off ADMIN_EMAILS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const kindsSent = () => notifyOperatorMock.mock.calls.map((call) => call[0]);

  it("notifies the operators when an operator's new address is not on the list", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com, other@example.com");

    const response = await POST(request({ token: "raw-token" }));

    expect(response.status).toBe(200);
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    const [kind, subject, lines] = notifyOperatorMock.mock.calls[0];
    expect(kind).toBe("operator-email-changed");
    expect(subject).toBe("An operator's sign-in email changed to an address not in ADMIN_EMAILS");
    expect(lines).toEqual([
      "User: user-1. This operator confirmed a change of sign-in email to an address that is not in ADMIN_EMAILS, so the account is no longer an operator: it can't open /admin, and the workspaces it owns that aren't marked Exempt fall under the free limits.",
      "If the change was meant, add the account's new sign-in address to ADMIN_EMAILS in Vercel and redeploy production. If it wasn't, the previous address has an email with an undo link that works for 72 hours.",
    ]);
    // Never an address: the notice names the user id only.
    expect(JSON.stringify(notifyOperatorMock.mock.calls[0])).not.toMatch(/@example\.com/);
  });

  it("sends nothing when the new address is on the list too", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com new@example.com");

    expect((await POST(request({ token: "raw-token" }))).status).toBe(200);
    expect(kindsSent()).not.toContain("operator-email-changed");
  });

  it("sends nothing for someone who was not an operator", async () => {
    vi.stubEnv("ADMIN_EMAILS", "boss@example.com");

    expect((await POST(request({ token: "raw-token" }))).status).toBe(200);
    expect(kindsSent()).not.toContain("operator-email-changed");
  });

  it("sends nothing when the old listed address was never confirmed (not an operator)", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com");
    findUniqueMock.mockResolvedValue(
      record({ user: { email: "old@example.com", emailVerifiedAt: null, googleLinkedAt: null } }),
    );

    expect((await POST(request({ token: "raw-token" }))).status).toBe(200);
    expect(kindsSent()).not.toContain("operator-email-changed");
  });

  it("sends nothing when the change was not made", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com");
    claimMock.mockResolvedValue({ count: 0 });

    expect((await POST(request({ token: "raw-token" }))).status).toBe(400);
    expect(kindsSent()).not.toContain("operator-email-changed");
  });
});

// Red team 2026-12-24: a stranger can ask to move their own account to an
// operator's address. Its owner opening the link must not make that account,
// whose password the stranger knows, an operator.
describe("POST /api/auth/change-email/confirm: moving onto an ADMIN_EMAILS address", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const REFUSED =
    "This address can open Vibe Socials' admin pages, so another account can't move to it. Nothing was changed. If you didn't ask for this change, ignore the email. To use this address, sign up with it, then set a password with Forgot password.";

  it.each([
    ["a confirmed account", { email: "old@example.com", emailVerifiedAt: new Date(NOW - 1000), googleLinkedAt: null }],
    ["an unconfirmed account on another listed address", { email: "boss@example.com", emailVerifiedAt: null, googleLinkedAt: null }],
  ])("refuses %s and changes nothing", async (_who, user) => {
    vi.stubEnv("ADMIN_EMAILS", "boss@example.com, New@Example.com");
    findUniqueMock.mockResolvedValue(record({ user }));

    const response = await POST(request({ token: "raw-token" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: REFUSED, reason: "operator_address" });
    expect(claimMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  it("lets an operator move to another listed address", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com new@example.com");

    expect((await POST(request({ token: "raw-token" }))).status).toBe(200);
    expect(userUpdateMock).toHaveBeenCalledTimes(1);
  });
});
