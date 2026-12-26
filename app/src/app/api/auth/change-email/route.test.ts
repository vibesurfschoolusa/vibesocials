import bcrypt from "bcryptjs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// R5 new-customer L4: a signed-in person asks to change their sign-in email.
const {
  getCurrentUserMock,
  checkRateLimitMock,
  userFindUniqueMock,
  requestDeleteManyMock,
  requestCreateMock,
  deliverAccountEmailMock,
  accountUndoWindowUntilMock,
  addressHeldUntilMock,
  clearPassedUndoWindowsMock,
  session,
  networkAllowedMock,
} = vi.hoisted(() => ({
  networkAllowedMock: vi.fn(),
  // The User row as read again inside the transaction (lib/currentAuthority.ts).
  session: { version: 0 },
  accountUndoWindowUntilMock: vi.fn(),
  addressHeldUntilMock: vi.fn(),
  clearPassedUndoWindowsMock: vi.fn(),
  getCurrentUserMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  userFindUniqueMock: vi.fn(),
  requestDeleteManyMock: vi.fn(),
  requestCreateMock: vi.fn(),
  deliverAccountEmailMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/lib/db", () => {
  const prisma: Record<string, unknown> = {
    user: { findUnique: userFindUniqueMock },
    emailChangeRequest: { deleteMany: requestDeleteManyMock, create: requestCreateMock },
    $queryRaw: async () => [{ sessionVersion: session.version }],
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});
vi.mock("@/server/auth/undoWindow", () => ({
  accountUndoWindowUntil: accountUndoWindowUntilMock,
  addressHeldUntil: addressHeldUntilMock,
  clearPassedUndoWindows: clearPassedUndoWindowsMock,
}));
vi.mock("@/lib/accountEmails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/accountEmails")>()),
  deliverAccountEmail: deliverAccountEmailMock,
  accountEmailNetworkAllowed: networkAllowedMock,
}));

import { POST } from "./route";

let hash: string;

function user(overrides: Record<string, unknown> = {}) {
  return { id: "user-1", email: "old@example.com", passwordHash: hash, sessionVersion: 0, ...overrides };
}

function request(body: unknown): Request {
  return new Request("http://localhost/api/auth/change-email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const NEW_CREATED_AT = new Date("2026-11-20T10:00:00.000Z");

const GOOD = { newEmail: " New@Example.com ", currentPassword: "the-password" };

beforeAll(async () => {
  hash = await bcrypt.hash("the-password", 4);
});

beforeEach(() => {
  session.version = 0;
  networkAllowedMock.mockReset().mockResolvedValue(true);
  vi.unstubAllEnvs();
  for (const mock of [
    getCurrentUserMock,
    checkRateLimitMock,
    userFindUniqueMock,
    requestDeleteManyMock,
    requestCreateMock,
    deliverAccountEmailMock,
    accountUndoWindowUntilMock,
    addressHeldUntilMock,
    clearPassedUndoWindowsMock,
  ]) {
    mock.mockReset();
  }
  accountUndoWindowUntilMock.mockResolvedValue(null);
  addressHeldUntilMock.mockResolvedValue(null);
  clearPassedUndoWindowsMock.mockResolvedValue(undefined);
  getCurrentUserMock.mockResolvedValue(user());
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  userFindUniqueMock.mockResolvedValue(null);
  requestDeleteManyMock.mockResolvedValue({ count: 0 });
  requestCreateMock.mockResolvedValue({ id: "req_new", createdAt: NEW_CREATED_AT });
  deliverAccountEmailMock.mockResolvedValue(true);
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubEnv("NEXTAUTH_URL", "https://app.example.com");
});

describe("POST /api/auth/change-email", () => {
  it("answers 401 to a signed-out caller", async () => {
    getCurrentUserMock.mockResolvedValue(null);
    expect((await POST(request(GOOD))).status).toBe(401);
  });

  // R43 security L3: a fixed window, so the refusal says the wait it has left.
  it("over the limit with a few seconds left: says a minute, with Retry-After", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 8 });
    const response = await POST(request(GOOD));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("8");
    await expect(response.json()).resolves.toEqual({
      error: "Too many tries. Wait a minute, then try again.",
      retryAfterSeconds: 8,
    });
    expect(requestCreateMock).not.toHaveBeenCalled();
  });

  it("is rate limited per person and fails closed", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 120 });
    const response = await POST(request(GOOD));
    expect(response.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", route: "auth/change-email", failClosed: true }),
    );
    expect(requestCreateMock).not.toHaveBeenCalled();
  });

  it("refuses an account without a password", async () => {
    getCurrentUserMock.mockResolvedValue(user({ passwordHash: null }));
    const response = await POST(request(GOOD));
    expect(response.status).toBe(400);
    const { error } = await response.json();
    // R18 new-customer L2 follow-up: a signed-in person sees the notice on the
    // sign-in page, not its Forgot password link, so the page itself is named.
    expect(error).toBe(
      "You sign in with Google, so your sign-in email is your Google account's address. To use another address, set a password at /forgot-password, then change it here.",
    );
  });

  it("refuses an address that isn't one", async () => {
    const response = await POST(request({ ...GOOD, newEmail: "not-an-email" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Enter a valid email address." });
  });

  // R45 review M1: the shared check, linear and capped at 254 characters.
  it("refuses a 10,000-character address within milliseconds", async () => {
    const started = performance.now();
    const response = await POST(request({ ...GOOD, newEmail: "a.@".repeat(3334) + " " }));
    expect(performance.now() - started).toBeLessThan(50);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Enter a valid email address." });
  });

  it("refuses the address it already uses", async () => {
    const response = await POST(request({ ...GOOD, newEmail: "OLD@example.com" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "That is already your sign-in email." });
  });

  it("refuses a wrong current password and stores nothing", async () => {
    const response = await POST(request({ ...GOOD, currentPassword: "wrong" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Your current password is not correct." });
    expect(requestCreateMock).not.toHaveBeenCalled();
  });

  it("answers 503 when email sending is not set up", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const response = await POST(request(GOOD));
    expect(response.status).toBe(503);
    expect(requestCreateMock).not.toHaveBeenCalled();
  });

  it("stores a hashed 24-hour request for the cleaned address and emails the link to it", async () => {
    const before = Date.now();
    const response = await POST(request(GOOD));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    const data = requestCreateMock.mock.calls[0][0].data;
    expect(data.userId).toBe("user-1");
    expect(data.newEmail).toBe("new@example.com");
    expect(data.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const ttl = data.expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1000);
    expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 1000);

    const [to, email] = deliverAccountEmailMock.mock.calls[0];
    expect(to).toBe("new@example.com");
    expect(email.text).toContain("https://app.example.com/verify-email/new-address#");
    expect(email.text).not.toContain(data.tokenHash);
  });

  // No email-existence oracle: the answer is the same, and nothing is sent.
  it("answers the same when another account uses the address, and sends nothing", async () => {
    userFindUniqueMock.mockResolvedValue({ id: "someone-else" });
    const response = await POST(request(GOOD));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(requestCreateMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
    // R57 new-customer L1: no email can be accepted, so an earlier change to
    // another address is retired here too.
    expect(requestDeleteManyMock.mock.calls).toEqual([
      [{ where: { userId: "user-1", usedAt: null, newEmail: { not: "new@example.com" } } }],
    ]);
  });

  // R6-security M1: while the previous address can undo the last change, the
  // account can't move on to a third address (the undo would then fail).
  it("refuses a new change while the last one can still be undone, and stores and sends nothing", async () => {
    const until = new Date("2026-11-17T12:00:00.000Z");
    accountUndoWindowUntilMock.mockResolvedValue(until);
    const response = await POST(request(GOOD));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "You changed your email recently; you can change it again after November 17, 2026.",
      until: until.toISOString(),
    });
    expect(accountUndoWindowUntilMock).toHaveBeenCalledWith(expect.anything(), "user-1", expect.any(Date));
    expect(requestDeleteManyMock).not.toHaveBeenCalled();
    expect(requestCreateMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  // R6-security M1: another account's undo may still put this address back.
  it("answers the same when another account's undo may still take the address back, and sends nothing", async () => {
    addressHeldUntilMock.mockResolvedValue(new Date("2026-11-17T12:00:00.000Z"));
    const response = await POST(request(GOOD));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(addressHeldUntilMock).toHaveBeenCalledWith(expect.anything(), "new@example.com", expect.any(Date));
    expect(requestCreateMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  // R6-pages L6: previous addresses whose undo window has passed are cleared.
  it("clears the undo windows that have passed", async () => {
    await POST(request(GOOD));
    expect(clearPassedUndoWindowsMock).toHaveBeenCalledWith(expect.anything(), expect.any(Date));
  });

  it("answers 502 when the email could not be sent", async () => {
    deliverAccountEmailMock.mockResolvedValue(false);
    const response = await POST(request(GOOD));
    expect(response.status).toBe(502);
    expect((await response.json()).error).toContain("couldn't send the confirmation email");
  });

  it("answers 400 Invalid JSON body for a body that isn't an object", async () => {
    for (const raw of ["null", "[1]", "{not json"]) {
      const response = await POST(
        new Request("http://localhost/api/auth/change-email", { method: "POST", headers: { "Content-Type": "application/json" }, body: raw }),
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body" });
    }
  });

  // R56 new-customer L1: the previous pending change stays until the new
  // change's email is accepted.
  // R57 new-customer L1: an earlier change to another address (a typo, say)
  // is retired before the send, by createdAt like the rest.
  const RETIRE_OTHER_ADDRESSES = {
    where: { userId: "user-1", usedAt: null, newEmail: { not: "new@example.com" }, createdAt: { lt: NEW_CREATED_AT } },
  };

  it("email accepted: earlier changes to other addresses go before the send, the rest after it", async () => {
    const response = await POST(request(GOOD));
    expect(response.status).toBe(200);
    expect(requestCreateMock.mock.calls[0][0].select).toEqual({ id: true, createdAt: true });
    expect(requestDeleteManyMock.mock.calls).toEqual([
      [RETIRE_OTHER_ADDRESSES],
      [{ where: { userId: "user-1", usedAt: null, createdAt: { lt: NEW_CREATED_AT } } }],
    ]);
    expect(requestCreateMock.mock.invocationCallOrder[0]).toBeLessThan(
      requestDeleteManyMock.mock.invocationCallOrder[0],
    );
    expect(requestDeleteManyMock.mock.invocationCallOrder[0]).toBeLessThan(
      deliverAccountEmailMock.mock.invocationCallOrder[0],
    );
    expect(deliverAccountEmailMock.mock.invocationCallOrder[0]).toBeLessThan(
      requestDeleteManyMock.mock.invocationCallOrder[1],
    );
  });

  it("email refused: an earlier change to the same address is kept, other addresses' are not, and the new one is removed; the answer is as before", async () => {
    deliverAccountEmailMock.mockResolvedValue(false);
    const response = await POST(request(GOOD));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "We couldn't send the confirmation email just now. Your email is unchanged. Please try again in a few minutes.",
    });
    expect(requestDeleteManyMock.mock.calls).toEqual([
      [RETIRE_OTHER_ADDRESSES],
      [{ where: { id: "req_new", usedAt: null } }],
    ]);
  });

  it("an email that throws: other addresses' changes are already retired, and the new one is removed", async () => {
    deliverAccountEmailMock.mockRejectedValue(new Error("boom"));
    const response = await POST(request(GOOD));
    expect(response.status).toBe(500);
    expect(requestDeleteManyMock.mock.calls).toEqual([
      [RETIRE_OTHER_ADDRESSES],
      [{ where: { id: "req_new", usedAt: null } }],
    ]);
  });
});

// R85-A: one network making accounts and changing each one's email could send
// a stranger's address link after link; the network is counted too.
describe("POST /api/auth/change-email: per network", () => {
  function fromNetwork(body: unknown, ip: string): Request {
    return new Request("http://localhost/api/auth/change-email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": `${ip}, 10.0.0.1` },
      body: JSON.stringify(body),
    });
  }

  it("also counts the caller's network: 10 an hour, failing closed", async () => {
    await POST(fromNetwork(GOOD, "203.0.113.9"));
    expect(checkRateLimitMock).toHaveBeenCalledWith({
      userId: "ip:203.0.113.9",
      route: "auth/change-email-ip",
      limit: 10,
      windowMs: 60 * 60 * 1000,
      failClosed: true,
    });
  });

  it("a network at its limit gets 429 and no email", async () => {
    checkRateLimitMock.mockImplementation(async ({ userId }: { userId: string }) =>
      userId.startsWith("ip:") ? { allowed: false, retryAfterSeconds: 1200 } : { allowed: true },
    );
    const response = await POST(fromNetwork(GOOD, "203.0.113.9"));
    expect(response.status).toBe(429);
    expect(requestCreateMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  it("a network limit whose store can't answer is refused as unchecked", async () => {
    checkRateLimitMock.mockImplementation(async ({ userId }: { userId: string }) =>
      userId.startsWith("ip:") ? { allowed: false, retryAfterSeconds: 60, unavailable: true } : { allowed: true },
    );
    const response = await POST(fromNetwork(GOOD, "203.0.113.9"));
    expect(response.status).toBe(503);
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });
});

// R86-A: a skip for the new address's day (5) or the service's day lasts until
// 00:00 UTC, so "try again in a few minutes" was untrue.
describe("POST /api/auth/change-email: a confirmation email a daily cap stopped", () => {
  function skippedFor(reason: string) {
    deliverAccountEmailMock.mockImplementation(
      async (_to: string, _email: unknown, _kind: string, options?: { onSkipped?: (reason: string) => void }) => {
        options?.onSkipped?.(reason);
        return false;
      },
    );
  }

  it("the new address's day: 429, try after midnight UTC, email unchanged", async () => {
    skippedFor("recipient-day");
    const response = await POST(request(GOOD));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "We've sent the most confirmation emails we can to that address today. Try again after midnight UTC. Your email is unchanged.",
    });
    expect(deliverAccountEmailMock).toHaveBeenCalledWith(
      "new@example.com",
      expect.anything(),
      "email-change",
      { onSkipped: expect.any(Function) },
    );
  });

  it("the service's day: 429, try after midnight UTC, email unchanged", async () => {
    skippedFor("service-day");
    const response = await POST(request(GOOD));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "We can't send more confirmation emails today. Try again after midnight UTC. Your email is unchanged.",
    });
  });

  it("any other failed send keeps the few-minutes sentence", async () => {
    deliverAccountEmailMock.mockResolvedValue(false);
    const response = await POST(request(GOOD));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "We couldn't send the confirmation email just now. Your email is unchanged. Please try again in a few minutes.",
    });
  });
});

// R118-P item 4: an operator is an ADMIN_EMAILS address, so changing the sign-in
// email to an address not on the list silently ended operator status. The
// answer to the request now carries the warning the form shows before the
// link is opened; nobody else's answer changes.
describe("POST /api/auth/change-email: an operator moving off ADMIN_EMAILS", () => {
  const OPERATOR = { email: "old@example.com", emailVerifiedAt: new Date("2026-11-01T00:00:00.000Z") };

  it("warns an operator whose new address is not on the list", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com, other@example.com");
    getCurrentUserMock.mockResolvedValue(user(OPERATOR));

    const response = await POST(request(GOOD));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      operatorWarning:
        "You're an operator because your current address is in ADMIN_EMAILS. Once you open the link, you stop being one until new@example.com is added to ADMIN_EMAILS in Vercel and production is redeployed: until then you have no operator access, and the client workspaces you own that aren't marked Exempt fall under the free limits. To keep it, add new@example.com to ADMIN_EMAILS before you open the link.",
    });
  });

  it("warns the same when another account holds the address, so the answer still tells nothing", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com");
    getCurrentUserMock.mockResolvedValue(user(OPERATOR));
    userFindUniqueMock.mockResolvedValue({ id: "someone-else" });

    const body = await (await POST(request(GOOD))).json();

    expect(body.ok).toBe(true);
    expect(body.operatorWarning).toContain("you stop being one until new@example.com is added to ADMIN_EMAILS");
    expect(requestCreateMock).not.toHaveBeenCalled();
  });

  it("says nothing more when the new address is on the list too", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com;NEW@example.com");
    getCurrentUserMock.mockResolvedValue(user(OPERATOR));

    await expect((await POST(request(GOOD))).json()).resolves.toEqual({ ok: true });
  });

  it("says nothing more to someone who is not an operator", async () => {
    vi.stubEnv("ADMIN_EMAILS", "boss@example.com");
    getCurrentUserMock.mockResolvedValue(user({ emailVerifiedAt: new Date("2026-11-01T00:00:00.000Z") }));

    await expect((await POST(request(GOOD))).json()).resolves.toEqual({ ok: true });
  });

  it("says nothing more when the listed address was never confirmed (not an operator)", async () => {
    vi.stubEnv("ADMIN_EMAILS", "old@example.com");
    getCurrentUserMock.mockResolvedValue(user({ emailVerifiedAt: null }));

    await expect((await POST(request(GOOD))).json()).resolves.toEqual({ ok: true });
  });
});

// Red team follow-up 2026-12-24: a reset deletes the pending changes, so a
// request held open past it must not add a new one. The same answer whether or
// not another account uses the address, so it tells nothing about it.
it.each([
  ["a free address", null],
  ["an address another account uses", { id: "someone-else" }],
])("signed out by a reset while the request was open, %s: changes and sends nothing", async (_label, taken) => {
  userFindUniqueMock.mockResolvedValue(taken);
  session.version = 1;
  const response = await POST(request(GOOD));
  expect(response.status).toBe(401);
  expect(response.headers.get("x-signed-out")).toBe("1");
  expect(requestCreateMock).not.toHaveBeenCalled();
  expect(requestDeleteManyMock).not.toHaveBeenCalled();
  expect(deliverAccountEmailMock).not.toHaveBeenCalled();
});

// Red team follow-up 2026-12-24: the network's daily share of account emails
// (lib/accountEmails.ts) is asked before the address is looked up, so the
// refusal can't tell a taken address from a free one.
describe("the network's daily share of account emails", () => {
  const from = (body: unknown) => {
    const made = request(body);
    made.headers.set("x-forwarded-for", "203.0.113.9, 10.0.0.1");
    return made;
  };

  it("used up: the same refusal for a taken and a free address, looking neither up", async () => {
    networkAllowedMock.mockResolvedValue(false);
    const answers = [];
    for (const account of [{ id: "someone-else" }, null]) {
      userFindUniqueMock.mockResolvedValue(account);
      const response = await POST(from(GOOD));
      answers.push([response.status, await response.json()]);
    }
    expect(answers[0]).toEqual([
      429,
      {
        error:
          "People on this network have asked for the most account emails we send in a day. Your email is unchanged. Try again from another network, or after midnight UTC.",
      },
    ]);
    expect(answers[1]).toEqual(answers[0]);
    expect(userFindUniqueMock).not.toHaveBeenCalled();
    expect(addressHeldUntilMock).not.toHaveBeenCalled();
    expect(requestCreateMock).not.toHaveBeenCalled();
    expect(requestDeleteManyMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });

  it("counts the network once: asked with its IP, which the send is not given again", async () => {
    expect((await POST(from(GOOD))).status).toBe(200);
    expect(networkAllowedMock.mock.calls).toEqual([["203.0.113.9"]]);
    expect(deliverAccountEmailMock.mock.calls[0][3]).not.toHaveProperty("ip");
  });

  it("a wrong password uses none of it", async () => {
    await POST(from({ ...GOOD, currentPassword: "wrong" }));
    expect(networkAllowedMock).not.toHaveBeenCalled();
  });
});
