import bcrypt from "bcryptjs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const {
  getCurrentUserMock,
  userUpdateMock,
  transactionMock,
  checkRateLimitMock,
  deliverAccountEmailMock,
  changeRequestDeleteManyMock,
  accountTokenDeleteManyMock,
} = vi.hoisted(() => ({
  changeRequestDeleteManyMock: vi.fn(),
  accountTokenDeleteManyMock: vi.fn(),
  getCurrentUserMock: vi.fn(),
  userUpdateMock: vi.fn(),
  transactionMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  deliverAccountEmailMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction: transactionMock,
    user: { updateMany: vi.fn(() => Promise.reject(new Error("must write inside the transaction"))) },
  },
}));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
// deliverAccountEmail never throws (it logs and returns false), so the mock
// resolves false, the way a failed or unconfigured send really behaves.
vi.mock("@/lib/accountEmails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/accountEmails")>()),
  deliverAccountEmail: deliverAccountEmailMock,
}));

const { capMock } = vi.hoisted(() => ({ capMock: vi.fn(async () => true) }));
vi.mock("@/server/notifications/dailyNoticeCap", () => ({ dailyNoticeAllowed: capMock }));

import { POST } from "./route";

let currentHash: string;
const USER_ID = "user-1";

function user(overrides: Record<string, unknown> = {}) {
  return { id: USER_ID, email: "owner@example.com", passwordHash: currentHash, sessionVersion: 3, ...overrides };
}

function request(body: unknown): Request {
  return new Request("http://localhost/api/auth/change-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  currentHash = await bcrypt.hash("old-password", 4);
});

beforeEach(() => {
  getCurrentUserMock.mockReset();
  userUpdateMock.mockReset();
  transactionMock.mockReset();
  checkRateLimitMock.mockReset();
  deliverAccountEmailMock.mockReset();
  changeRequestDeleteManyMock.mockReset();
  changeRequestDeleteManyMock.mockResolvedValue({ count: 0 });
  accountTokenDeleteManyMock.mockReset();
  accountTokenDeleteManyMock.mockResolvedValue({ count: 0 });
  getCurrentUserMock.mockResolvedValue(user());
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  deliverAccountEmailMock.mockResolvedValue(false);
  userUpdateMock.mockResolvedValue({ count: 1 });
  transactionMock.mockImplementation((cb: (tx: unknown) => unknown) =>
    cb({
      user: { updateMany: userUpdateMock },
      emailChangeRequest: { deleteMany: changeRequestDeleteManyMock },
      accountToken: { deleteMany: accountTokenDeleteManyMock },
    }),
  );
});

describe("POST /api/auth/change-password", () => {
  it("returns 401 when signed out", async () => {
    getCurrentUserMock.mockResolvedValue(null);

    const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));

    expect(response.status).toBe(401);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("rate limits 5 attempts per 15 minutes per user", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 120 });

    const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("120");
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, limit: 5, windowMs: 15 * 60 * 1000 }),
    );
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid JSON", async () => {
    const response = await POST(
      new Request("http://localhost/api/auth/change-password", { method: "POST", body: "nope" }),
    );

    expect(response.status).toBe(400);
  });

  it("tells a Google-only user there is no password to change", async () => {
    getCurrentUserMock.mockResolvedValue(user({ passwordHash: null }));

    const response = await POST(request({ currentPassword: "x", newPassword: "new-password" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "You sign in with Google, so this account has no password to change.",
    });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("rejects a wrong current password", async () => {
    const response = await POST(request({ currentPassword: "not-it", newPassword: "new-password" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Your current password is not correct." });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("rejects a new password shorter than 8 characters", async () => {
    const response = await POST(request({ currentPassword: "old-password", newPassword: "short" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Password must be at least 8 characters." });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("rejects a new password equal to the current one", async () => {
    const response = await POST(request({ currentPassword: "old-password", newPassword: "old-password" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Your new password must be different from your current one.",
    });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  // R46 security L3: bcrypt would ignore everything past byte 72.
  it("refuses a new password over 72 bytes with the plain sentence", async () => {
    for (const newPassword of ["x".repeat(73), "密".repeat(25)]) {
      const response = await POST(request({ currentPassword: "old-password", newPassword }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Use a shorter password: at most 72 bytes. Accented and non-Latin letters count as 2 to 3 bytes.",
      });
    }
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("accepts a new password of exactly 72 bytes (24 CJK characters)", async () => {
    const response = await POST(request({ currentPassword: "old-password", newPassword: "密".repeat(24) }));
    expect(response.status).toBe(200);
  });

  it("refuses, as the same password, a change that edits only past byte 72 of a long current one", async () => {
    const longCurrent = `${"x".repeat(72)}-made-before-the-rule`;
    getCurrentUserMock.mockResolvedValue(user({ passwordHash: await bcrypt.hash(longCurrent, 4) }));

    const response = await POST(request({ currentPassword: longCurrent, newPassword: "x".repeat(72) }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Your new password must be different from your current one.",
    });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("writes a new hash and bumps sessionVersion in a transaction, then emails the user", async () => {
    const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(userUpdateMock).toHaveBeenCalledTimes(1);
    const { where, data } = userUpdateMock.mock.calls[0][0];
    expect(where).toEqual({ id: USER_ID, sessionVersion: 3, passwordHash: currentHash });
    expect(data.sessionVersion).toEqual({ increment: 1 });
    expect(data.passwordHash).not.toBe(currentHash);
    await expect(bcrypt.compare("new-password", data.passwordHash)).resolves.toBe(true);
    expect(deliverAccountEmailMock).toHaveBeenCalledWith(
      "owner@example.com",
      expect.objectContaining({ subject: "Your Vibe Socials password was changed" }),
      "notice",
    );
  });

  // R6-security L2: a link asked for before the password changed may have
  // been asked for by whoever the change locks out.
  it("deletes unused email-change requests (and so their links) in the same transaction", async () => {
    const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));
    expect(response.status).toBe(200);
    expect(changeRequestDeleteManyMock).toHaveBeenCalledWith({ where: { userId: "user-1", usedAt: null } });
  });

  // R109 tokens: a reset link sent before the change kept working for up to
  // an hour after it, though the change-email confirm route assumes it doesn't.
  it("deletes this person's unused reset links in the same transaction, and no one else's", async () => {
    type Token = { userId: string; type: string; usedAt: Date | null };
    let tokens: Token[] = [
      { userId: USER_ID, type: "password_reset", usedAt: null },
      { userId: USER_ID, type: "password_reset", usedAt: new Date("2026-12-01T00:00:00Z") },
      { userId: USER_ID, type: "email_verify", usedAt: null },
      { userId: "user-2", type: "password_reset", usedAt: null },
    ];
    accountTokenDeleteManyMock.mockImplementation(async ({ where }: { where: Partial<Token> }) => {
      const before = tokens.length;
      tokens = tokens.filter((t) => !Object.entries(where).every(([k, v]) => t[k as keyof Token] === v));
      return { count: before - tokens.length };
    });

    const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));

    expect(response.status).toBe(200);
    expect(accountTokenDeleteManyMock).toHaveBeenCalledTimes(1);
    expect(tokens).toEqual([
      { userId: USER_ID, type: "password_reset", usedAt: new Date("2026-12-01T00:00:00Z") },
      { userId: USER_ID, type: "email_verify", usedAt: null },
      { userId: "user-2", type: "password_reset", usedAt: null },
    ]);
  });

  it("still succeeds when the email is not sent", async () => {
    deliverAccountEmailMock.mockResolvedValue(false);

    const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));

    expect(response.status).toBe(200);
  });
});

// Red team 2026-12-24: changing a password in a loop could use the whole service's email for the day.
it("changes the password without another notice once the day's notices went", async () => {
  capMock.mockResolvedValueOnce(false);
  const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));
  expect(response.status).toBe(200);
  expect(userUpdateMock).toHaveBeenCalledTimes(1);
  expect(capMock).toHaveBeenLastCalledWith("password-changed", "owner@example.com");
  expect(deliverAccountEmailMock).not.toHaveBeenCalled();
});

// Red team follow-up 2026-12-24: a request held open past a password reset or
// sign-out-everywhere must not set its own password over the new one.
it("changes nothing when the session or password changed while the request was open", async () => {
  userUpdateMock.mockResolvedValue({ count: 0 });
  const response = await POST(request({ currentPassword: "old-password", newPassword: "new-password" }));
  expect(response.status).toBe(401);
  expect(response.headers.get("x-signed-out")).toBe("1");
  expect(changeRequestDeleteManyMock).not.toHaveBeenCalled();
  expect(accountTokenDeleteManyMock).not.toHaveBeenCalled();
  expect(deliverAccountEmailMock).not.toHaveBeenCalled();
});
