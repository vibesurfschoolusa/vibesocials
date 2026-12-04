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
vi.mock("@/lib/db", () => ({
  prisma: {
    user: { findUnique: findUniqueUserMock },
    get accountToken() {
      return tokenTable.current;
    },
  },
}));
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperatorAfterResponse: vi.fn(async () => {}) }));

import { makeFakeAccountTokenStore } from "@/lib/accountToken.fakeStore";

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
  tokenTable.current = makeFakeAccountTokenStore().db.accountToken;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/auth/forgot-password: the caps per address", () => {
  const START = new Date("2026-12-04T06:00:00.000Z");
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets 2 minutes apart all go, 20 a UTC day; the 21st is not sent and the answer is still the same 200", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 21; i += 1) {
      vi.setSystemTime(new Date(START.getTime() + i * 2 * 60 * 1000));
      const response = await POST(req(i % 2 ? "Ana@Example.com" : "ana@example.com"));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true });
      expect(sendMock).toHaveBeenCalledTimes(Math.min(i + 1, 20));
    }
  });
});
