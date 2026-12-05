import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// R100-I item 1: in a Neon outage whose connections hang, the operator's
// notice is the only warning. Nothing here is mocked but Resend and the
// database, which never answers: the hour's claim (onceADay.ts), the day's
// email allowance and the accepted-count write (emailAllowance.ts) all meet
// the same hung store, and the notice must still go within its window.
const { sendMock, ResendMock } = vi.hoisted(() => {
  const sendMock = vi.fn();
  const ResendMock = vi.fn().mockImplementation(function ResendCtor() {
    return { emails: { send: sendMock } };
  });
  return { sendMock, ResendMock };
});
vi.mock("resend", () => ({ Resend: ResendMock }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/db", () => {
  const never = () => new Promise(() => {});
  return {
    prisma: {
      rateLimitEntry: {
        upsert: never,
        create: never,
        updateMany: never,
        findUnique: never,
        findMany: never,
        deleteMany: never,
      },
    },
  };
});

import {
  OPERATOR_NOTICE_QUICK_BOUND_MS,
  OPERATOR_NOTICE_SEND_BOUND_MS,
  notifyOperator,
  resetOperatorNoticesForTest,
} from "./operatorNotice";

describe("notifyOperator with a database that never answers", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
    sendMock.mockReset();
    sendMock.mockResolvedValue({ data: { id: "email_1" }, error: null });
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("a quick notice (onRequestError's) is sent within its 1 second", async () => {
    const started = performance.now();
    await expect(notifyOperator("server-error", "A page failed", ["Route: /queue"], { quick: true })).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(OPERATOR_NOTICE_QUICK_BOUND_MS);
    expect(sendMock).toHaveBeenCalledTimes(1);
  }, 5_000);

  it("an ordinary notice is sent within its 5 seconds", async () => {
    const started = performance.now();
    await expect(notifyOperator("scanner-overdue", "Posts are late", ["Oldest: 40 minutes"])).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(OPERATOR_NOTICE_SEND_BOUND_MS);
    expect(sendMock).toHaveBeenCalledTimes(1);
  }, 8_000);
});
