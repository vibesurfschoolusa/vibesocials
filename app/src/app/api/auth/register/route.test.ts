import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// settings/route.test.ts). route.ts imports `@/lib/db` (a real
// `new PrismaClient()` requiring DATABASE_URL) at module scope, so it must be
// mocked before route.ts is imported below — otherwise importing the route
// module would try to construct a real Prisma client and throw. route.ts also
// imports `bcryptjs` directly; left un-mocked here and asserted on the hash
// shape instead (cheap enough at cost 10 for a unit test).
//
// Task 2 — registration now wraps the User create in `prisma.$transaction`
// together with `provisionPersonalWorkspace` (the REAL implementation runs
// here, against these mocked `workspace`/`workspaceMember` models, so the
// happy-path test below exercises the actual name-rule + owner-role logic).
//
// Task A3 — after the transaction commits, registration fires a best-effort,
// failure-isolated email-verification send. `@/lib/accountToken` and
// `@/lib/accountEmails` are mocked so those tests can assert the hook is gated
// on RESEND_API_KEY and can NEVER fail the 201. `@/lib/logger` is left REAL (its
// console.warn sink is spied where the swallow path is exercised).
const {
  findUniqueMock,
  createMock,
  workspaceCreateMock,
  workspaceMemberCreateMock,
  issueAccountTokenMock,
  buildVerifyEmailMock,
  deliverAccountEmailMock,
  checkRateLimitMock,
  addressHeldUntilMock,
  networkAllowedMock,
} = vi.hoisted(() => ({
  networkAllowedMock: vi.fn(),
  addressHeldUntilMock: vi.fn(),
  findUniqueMock: vi.fn(),
  createMock: vi.fn(),
  workspaceCreateMock: vi.fn(),
  workspaceMemberCreateMock: vi.fn(),
  issueAccountTokenMock: vi.fn(),
  buildVerifyEmailMock: vi.fn(),
  deliverAccountEmailMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const prisma: Record<string, unknown> = {
    user: {
      findUnique: findUniqueMock,
      create: createMock,
    },
    workspace: { create: workspaceCreateMock },
    workspaceMember: { create: workspaceMemberCreateMock },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

vi.mock("@/lib/rateLimit", () => ({
  checkRateLimit: checkRateLimitMock,
}));

vi.mock("@/lib/accountToken", () => ({ issueAccountToken: issueAccountTokenMock }));

vi.mock("@/lib/accountEmails", () => ({
  buildVerifyEmail: buildVerifyEmailMock,
  deliverAccountEmail: deliverAccountEmailMock,
  accountEmailNetworkAllowed: networkAllowedMock,
}));

vi.mock("@/server/auth/undoWindow", () => ({ addressHeldUntil: addressHeldUntilMock }));

import { LIMIT_UNCHECKED_MESSAGE } from "@/lib/limitUnchecked";

import { POST } from "./route";

function jsonRequest(body: unknown): Request {
  return new Request("http://localhost/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function happyPathUser() {
  findUniqueMock.mockResolvedValue(null);
  createMock.mockResolvedValue({
    id: "user-1",
    email: "user@example.com",
    name: "New User",
  });
  workspaceCreateMock.mockResolvedValue({ id: "workspace-1" });
  workspaceMemberCreateMock.mockResolvedValue({});
}

beforeEach(() => {
  findUniqueMock.mockReset();
  createMock.mockReset();
  workspaceCreateMock.mockReset();
  workspaceMemberCreateMock.mockReset();
  issueAccountTokenMock.mockReset();
  buildVerifyEmailMock.mockReset();
  deliverAccountEmailMock.mockReset();
  checkRateLimitMock.mockReset();
  addressHeldUntilMock.mockReset();
  networkAllowedMock.mockReset().mockResolvedValue(true);

  checkRateLimitMock.mockResolvedValue({ allowed: true });
  addressHeldUntilMock.mockResolvedValue(null);
  // The real helper hands the raw token to the send and answers its result.
  issueAccountTokenMock.mockImplementation(
    async (_db: unknown, _userId: string, _type: string, deliver: (raw: string) => Promise<boolean>) =>
      deliver("raw-verify-token"),
  );
  buildVerifyEmailMock.mockReturnValue({ subject: "Verify your email address", html: "<html>", text: "text" });
  deliverAccountEmailMock.mockResolvedValue(true);

  // Deterministic baseline: email disabled, so the existing tests never touch
  // the verification hook. The hook-specific tests below stub the key explicitly.
  vi.stubEnv("RESEND_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/auth/register", () => {
  it("returns 400 when email and password are missing", async () => {
    const response = await POST(jsonRequest({}));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Email and password are required.",
    });
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid email address", async () => {
    const response = await POST(
      jsonRequest({ email: "not-an-email", password: "goodpassword" }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Enter a valid email address.",
    });
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a password shorter than 8 characters", async () => {
    const response = await POST(
      jsonRequest({ email: "user@example.com", password: "short" }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Password must be at least 8 characters.",
    });
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  // R46 security L3: bcrypt would ignore everything past byte 72.
  it("refuses a password over 72 bytes before a try is counted, and accepts exactly 72", async () => {
    for (const password of ["x".repeat(73), "密".repeat(25)]) {
      const response = await POST(jsonRequest({ email: "user@example.com", password }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Use a shorter password: at most 72 bytes. Accented and non-Latin letters count as 2 to 3 bytes.",
      });
    }
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();

    const ok = await POST(jsonRequest({ email: "user@example.com", password: "密".repeat(24) }));
    expect(ok.status).not.toBe(400);
  });

  it("returns the same 201 shape when a user with that email already exists (no oracle)", async () => {
    findUniqueMock.mockResolvedValue({ id: "existing-user", email: "user@example.com" });

    const response = await POST(
      jsonRequest({ email: "user@example.com", password: "goodpassword", name: "Hacker" }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: "ok",
      email: "user@example.com",
      name: "Hacker",
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  // R6-security M1: while an email change can be undone, the address it
  // replaced stays free for the undo, so no new account can take it.
  it("creates nothing for an address an undo may still put back, with the same 201 shape (no oracle)", async () => {
    findUniqueMock.mockResolvedValue(null);
    addressHeldUntilMock.mockResolvedValue(new Date(Date.now() + 60_000));

    const response = await POST(
      jsonRequest({ email: "User@Example.com", password: "goodpassword", name: "Hacker" }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: "ok",
      email: "user@example.com",
      name: "Hacker",
    });
    expect(addressHeldUntilMock).toHaveBeenCalledWith(expect.anything(), "user@example.com", expect.any(Date));
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns the same 201 shape on a unique-constraint race (P2002), not 500", async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockRejectedValue(Object.assign(new Error("Unique constraint"), { code: "P2002" }));

    const response = await POST(
      jsonRequest({ email: "race@example.com", password: "goodpassword", name: "Racer" }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: "ok",
      email: "race@example.com",
      name: "Racer",
    });
  });

  it("creates the user, hashes the password, and returns 201 on the happy path", async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockResolvedValue({
      id: "user-1",
      email: "user@example.com",
      name: "New User",
    });
    workspaceCreateMock.mockResolvedValue({ id: "workspace-1" });
    workspaceMemberCreateMock.mockResolvedValue({});

    const response = await POST(
      jsonRequest({
        email: "User@Example.com",
        password: "goodpassword",
        name: "New User",
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: "ok",
      email: "user@example.com",
      name: "New User",
    });

    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        route: "auth/register",
        failClosed: true,
      }),
    );

    expect(createMock).toHaveBeenCalledTimes(1);
    const createArgs = createMock.mock.calls[0][0];
    // Email is always stored normalized (trim + lowercase).
    expect(createArgs.data.email).toBe("user@example.com");
    expect(createArgs.data.name).toBe("New User");
    // The route must persist a bcrypt hash, never the plaintext password.
    expect(typeof createArgs.data.passwordHash).toBe("string");
    expect(createArgs.data.passwordHash).not.toBe("goodpassword");
    expect(createArgs.data.passwordHash.length).toBeGreaterThan(0);

    // Task 2 — registration provisions a personal workspace + owner
    // membership in the same transaction as the User row.
    expect(workspaceCreateMock).toHaveBeenCalledWith({
      data: {
        name: "New User's workspace",
      },
    });
    expect(workspaceMemberCreateMock).toHaveBeenCalledWith({
      data: { workspaceId: "workspace-1", userId: "user-1", role: "owner" },
    });
  });

  // R5 new-customer L5: the name becomes "<name>'s workspace", so it is
  // cleaned like a workspace name and capped so that fits the 60-character limit.
  function happyPathEchoingUser() {
    happyPathUser();
    createMock.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "user-1", ...data }));
  }

  it("trims and collapses the spaces in the name before saving it", async () => {
    happyPathEchoingUser();
    await POST(jsonRequest({ email: "user@example.com", password: "goodpassword", name: "  Maria \t  Lopez  " }));
    expect(createMock.mock.calls[0][0].data.name).toBe("Maria Lopez");
    expect(workspaceCreateMock.mock.calls[0][0].data.name).toBe("Maria Lopez's workspace");
  });

  it("saves no name when the name is only spaces", async () => {
    happyPathEchoingUser();
    await POST(jsonRequest({ email: "user@example.com", password: "goodpassword", name: "   " }));
    expect(createMock.mock.calls[0][0].data.name).toBeNull();
  });

  it("refuses a name longer than 48 characters and creates nothing", async () => {
    happyPathEchoingUser();
    const response = await POST(
      jsonRequest({ email: "user@example.com", password: "goodpassword", name: "a".repeat(49) }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Use a name of up to 48 characters, or leave it empty.",
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  // R45 new-customer L1: a request the route refuses for its fields spends none of the network's 5 tries.
  it("checks the fields before a try is counted: an over-long name, a bad email or a short password counts nothing", async () => {
    for (const body of [
      { email: "user@example.com", password: "goodpassword", name: "a".repeat(52) },
      { email: "not-an-email", password: "goodpassword" },
      { email: "user@example.com", password: "short" },
      { email: "user@example.com" },
    ]) {
      const response = await POST(jsonRequest(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    const bad = await POST(new Request("http://localhost/api/auth/register", { method: "POST", body: "{" }));
    expect(bad.status).toBe(400);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  // R45 review M1: the email check runs before the limit, so it can't be made slow.
  it("refuses a 10,000-character email within milliseconds, before the limit", async () => {
    for (const email of ["a.@".repeat(3334) + " ", "a".repeat(9_990) + "@example.com"]) {
      const started = performance.now();
      const response = await POST(jsonRequest({ email, password: "goodpassword" }));
      expect(performance.now() - started).toBeLessThan(50);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "Enter a valid email address." });
    }
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it("still counts a try that passes the field checks", async () => {
    happyPathEchoingUser();
    await POST(jsonRequest({ email: "user@example.com", password: "goodpassword", name: "Maria" }));
    expect(checkRateLimitMock).toHaveBeenCalledTimes(1);
    expect(checkRateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ route: "auth/register", limit: 5 }));
  });

  it("accepts a name of exactly 48 characters", async () => {
    happyPathEchoingUser();
    const response = await POST(
      jsonRequest({ email: "user@example.com", password: "goodpassword", name: "a".repeat(48) }),
    );
    expect(response.status).toBe(201);
    expect(workspaceCreateMock.mock.calls[0][0].data.name.length).toBe(60);
  });

  it("says what happened and what to do on an unexpected failure", async () => {
    findUniqueMock.mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(jsonRequest({ email: "user@example.com", password: "goodpassword" }));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "We couldn't create your account just now. Nothing was saved. Please try again in a minute.",
    });
  });

  it("returns 429 when the registration rate limit blocks", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 900 });

    const response = await POST(
      jsonRequest({ email: "user@example.com", password: "goodpassword" }),
    );

    expect(response.status).toBe(429);
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  // R43 new-customer L2: the limit is 5 tries per network in a fixed hour, and
  // every try counts, so the refusal says why and how long to wait.
  it("over the limit: says the network reason and the wait, with Retry-After", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 40 * 60 });

    const response = await POST(jsonRequest({ email: "user@example.com", password: "goodpassword" }));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe(String(40 * 60));
    await expect(response.json()).resolves.toEqual({
      error:
        "This network has used its 5 sign-up tries for this hour, mistyped ones included. " +
        "Too many tries. Wait 40 minutes, then try again.",
      retryAfterSeconds: 40 * 60,
    });
  });

  it("a limit store that couldn't be read: the couldn't-check 503, and nothing is created", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 60, unavailable: true });

    const response = await POST(jsonRequest({ email: "user@example.com", password: "goodpassword" }));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: LIMIT_UNCHECKED_MESSAGE });
    expect(createMock).not.toHaveBeenCalled();
  });

  it("still returns 201 when the verification email REJECTS — the send is fire-and-forget and can never fail registration", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    happyPathUser();
    deliverAccountEmailMock.mockRejectedValue(new Error("resend exploded"));

    const response = await POST(
      jsonRequest({ email: "user@example.com", password: "goodpassword", name: "New User" }),
    );

    // The registration succeeds despite the email work throwing.
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: "ok",
      email: "user@example.com",
      name: "New User",
    });
    // Proof the hook actually ran (issued + attempted delivery) and its
    // rejection was swallowed rather than propagated.
    expect(issueAccountTokenMock).toHaveBeenCalledWith(expect.anything(), "user-1", "email_verify", expect.any(Function));
    expect(deliverAccountEmailMock).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).toContain("[register] verification email failed");
    expect(logged).toContain("threw");
    expect(logged).not.toContain("user@example.com");

    warnSpy.mockRestore();
  });

  // R53 new-customer L2: deliverAccountEmail answers false (it never throws)
  // when Resend refuses or times out; that went unlogged here.
  it("the verification email sent: 201 and no failure logged", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    happyPathUser();
    deliverAccountEmailMock.mockResolvedValue(true);

    const response = await POST(jsonRequest({ email: "user@example.com", password: "goodpassword", name: "New User" }));

    expect(response.status).toBe(201);
    expect(deliverAccountEmailMock).toHaveBeenCalledTimes(1);
    // Red team follow-up 2026-12-24: counted in the network's daily share once, before the lookup.
    expect(networkAllowedMock).toHaveBeenCalledTimes(1);
    expect(deliverAccountEmailMock.mock.calls[0][3]).toBeUndefined();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("verification email failed");
    warnSpy.mockRestore();
  });

  it("the verification email not taken (false): logged by kind with no address, and the sign-up still succeeds", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    happyPathUser();
    deliverAccountEmailMock.mockResolvedValue(false);

    const response = await POST(jsonRequest({ email: "user@example.com", password: "goodpassword", name: "New User" }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id: "ok", email: "user@example.com", name: "New User" });
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).toContain("[register] verification email failed");
    expect(logged).toContain("not_sent");
    expect(logged).not.toContain("user@example.com");
    warnSpy.mockRestore();
  });

  it("does not issue a token or attempt a send when RESEND_API_KEY is unset (issuance is inside the env guard)", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    happyPathUser();

    const response = await POST(
      jsonRequest({ email: "user@example.com", password: "goodpassword", name: "New User" }),
    );

    expect(response.status).toBe(201);
    expect(issueAccountTokenMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
  });
});

// Red team follow-up 2026-12-24: the network's daily share of account emails is
// asked and counted before the address is looked up, so neither the answer nor
// what is left of the share tells a taken address from a free one.
describe("the network's daily share of account emails", () => {
  const body = { email: "user@example.com", password: "password123" };
  afterEach(() => vi.unstubAllEnvs());

  it("used up: a free address still gets its account, with no email or link made, and a taken one the same answer", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    networkAllowedMock.mockResolvedValue(false);
    happyPathUser();
    const free = await POST(jsonRequest({ ...body, name: "New User" }));
    expect(free.status).toBe(201);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(issueAccountTokenMock).not.toHaveBeenCalled();
    expect(deliverAccountEmailMock).not.toHaveBeenCalled();
    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).toContain("network-day");
    expect(logged).not.toContain("user@example.com");
    warnSpy.mockRestore();

    findUniqueMock.mockResolvedValue({ id: "user-1" });
    const taken = await POST(jsonRequest({ ...body, name: "New User" }));
    expect(taken.status).toBe(201);
    expect(await taken.json()).toEqual(await free.json());
    expect(networkAllowedMock).toHaveBeenCalledTimes(2);
  });

  it("is asked before the address is looked up", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    happyPathUser();
    await POST(jsonRequest(body));
    expect(networkAllowedMock.mock.invocationCallOrder[0]).toBeLessThan(findUniqueMock.mock.invocationCallOrder[0]);
  });

  it("a taken address counts as a free one does", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    findUniqueMock.mockResolvedValue({ id: "user-1" });
    expect((await POST(jsonRequest(body))).status).toBe(201);
    expect(networkAllowedMock).toHaveBeenCalledTimes(1);
  });

  it("with email off nothing is counted and sign-up works", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    networkAllowedMock.mockResolvedValue(false);
    happyPathUser();
    expect((await POST(jsonRequest(body))).status).toBe(201);
    expect(networkAllowedMock).not.toHaveBeenCalled();
  });
});
