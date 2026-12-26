import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// R85-A: the per-recipient cap lives in lib/accountEmails.ts (REAL here); the
// route must still answer the same 200 when it skips the email (SEC-1: no
// oracle). Resend, the limiter's store and the database are stand-ins.
const { sendMock, ResendMock, counts, consumeFixedWindowMock, findUniqueUserMock, tokenTable } = vi.hoisted(() => {
  const sendMock = vi.fn();
  const ResendMock = vi.fn().mockImplementation(function ResendCtor() {
    return { emails: { send: sendMock } };
  });
  const counts = new Map<string, number>();
  const consumeFixedWindowMock = vi.fn(async ({ key, limit }: { key: string; limit: number }) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count > limit ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true };
  });
  return { sendMock, ResendMock, counts, consumeFixedWindowMock, findUniqueUserMock: vi.fn(), tokenTable: { current: null as unknown } };
});

vi.mock("resend", () => ({ Resend: ResendMock }));
vi.mock("@/lib/rateLimit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
  consumeFixedWindow: consumeFixedWindowMock,
}));
const { gapRows } = vi.hoisted(() => ({ gapRows: new Map<string, { key: string; count: number; expiresAt: Date }>() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    user: { findUnique: findUniqueUserMock },
    get accountToken() {
      return tokenTable.current;
    },
    rateLimitEntry: {
      updateMany: async ({ where, data }: { where: { key: string; expiresAt: { lte: Date } }; data: { count: number; expiresAt: Date } }) => {
        const row = gapRows.get(where.key);
        if (!row || row.expiresAt.getTime() > where.expiresAt.lte.getTime()) return { count: 0 };
        gapRows.set(where.key, { ...row, ...data });
        return { count: 1 };
      },
      create: async ({ data }: { data: { key: string; count: number; expiresAt: Date } }) => {
        if (gapRows.has(data.key)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        gapRows.set(data.key, data);
        return data;
      },
    },
  },
}));
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperatorAfterResponse: vi.fn(async () => {}) }));
// R92-E: the day's email allowance always has room here; it is tested in
// server/notifications/emailAllowance.test.ts.
vi.mock("@/server/notifications/emailAllowance", () => ({
  emailAllowed: vi.fn(async () => true),
  countAcceptedEmail: vi.fn(async () => {}),
  countResendQuotaRefusal: vi.fn(async () => {}),
}));

import { makeFakeAccountTokenStore } from "@/lib/accountToken.fakeStore";

let store: ReturnType<typeof makeFakeAccountTokenStore>;

import { POST } from "./route";

function req(email: string) {
  return new Request("http://localhost/api/auth/forgot-password", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify({ email }),
  });
}

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubEnv("NEXTAUTH_URL", "https://app.example");
  counts.clear();
  sendMock.mockReset();
  sendMock.mockResolvedValue({ data: { id: "email_1" }, error: null });
  findUniqueUserMock.mockReset();
  findUniqueUserMock.mockResolvedValue({ id: "user-1", email: "ana@example.com" });
  gapRows.clear();
  store = makeFakeAccountTokenStore();
  tokenTable.current = store.db.accountToken;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/auth/forgot-password: the caps per address", () => {
  const START = new Date("2026-12-04T06:00:00.000Z");
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets 2 minutes apart all go, 5 a UTC day; the 6th is not sent and the answer is still the same 200", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 6; i += 1) {
      vi.setSystemTime(new Date(START.getTime() + i * 2 * 60 * 1000));
      const response = await POST(req(i % 2 ? "Ana@Example.com" : "ana@example.com"));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true });
      expect(sendMock).toHaveBeenCalledTimes(Math.min(i + 1, 5));
    }
  });

  // Red team follow-up 2026-12-24: addresses with and without an account use the
  // network's share alike, and past it both get the 429, so nobody waits for an
  // email that was never sent.
  it("the network's 15 a day count every address, and the 16th is refused for either", async () => {
    const ask = (i: number, exists: boolean) => {
      findUniqueUserMock.mockResolvedValue(exists ? { id: `user-${i}`, email: `a${i}@example.com` } : null);
      return POST(req(`a${i}@example.com`));
    };
    for (let i = 0; i < 15; i += 1) expect((await ask(i, i % 2 === 0)).status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(8);
    expect((await ask(15, true)).status).toBe(429);
    expect((await ask(16, false)).status).toBe(429);
    expect(sendMock).toHaveBeenCalledTimes(8);
  });

  // R85-A fix round 2: past the 5, the holder is never without a working link
  // for longer than one link's lifetime (60 minutes).
  it("past 5, a request while the last link is live is skipped; after it expires one is sent; a used link counts as none", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = async (minutes: number) => {
      vi.setSystemTime(new Date(START.getTime() + minutes * 60 * 1000));
      const response = await POST(req("ana@example.com"));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true });
    };
    for (let i = 0; i < 5; i += 1) await at(i * 2);
    expect(sendMock).toHaveBeenCalledTimes(5);
    // The 5th link (sent at minute 8) works until minute 68.
    await at(10);
    await at(67);
    expect(sendMock).toHaveBeenCalledTimes(5);
    await at(69);
    expect(sendMock).toHaveBeenCalledTimes(6);
    // That link is used: none is live, so the next request (2 minutes on) sends.
    for (const row of store.rows) row.usedAt = new Date(START.getTime() + 70 * 60 * 1000);
    await at(71);
    expect(sendMock).toHaveBeenCalledTimes(7);
    // A live one again: skipped.
    await at(73);
    expect(sendMock).toHaveBeenCalledTimes(7);
  });
});
