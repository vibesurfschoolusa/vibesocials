import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { upsertMock, deleteManyMock } = vi.hoisted(() => ({ upsertMock: vi.fn(), deleteManyMock: vi.fn() }));

vi.mock("./db", () => ({ prisma: { rateLimitEntry: { upsert: upsertMock, deleteMany: deleteManyMock } } }));

import { emailLimitKey } from "./emailLimitKey";
import { clearLoginLimitsAfterReset, LOGIN_EMAIL_IP_LIMIT, LOGIN_EMAIL_LIMIT, loginEmailIpUserId, loginEmailUserId } from "./loginLimit";
import { checkRateLimit } from "./rateLimit";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-16T10:07:00Z"));
  upsertMock.mockReset().mockResolvedValue({ count: 1 });
  deleteManyMock.mockReset().mockResolvedValue({ count: 1 });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// R32 new-customer L1: after a password reset the person's own (address,
// network) bucket is emptied, so the new password works at once. Red team
// follow-up 2026-12-24: and the address-wide one, which strangers on three
// networks can use up every hour. The per-network bucket stays, so a reset
// never buys a guesser more tries at other addresses.
describe("clearLoginLimitsAfterReset", () => {
  it("deletes exactly the two counters Log in keeps for this address, in the current windows", async () => {
    await checkRateLimit({ userId: loginEmailIpUserId("owner@example.test", "203.0.113.9"), ...LOGIN_EMAIL_IP_LIMIT, failClosed: true });
    await checkRateLimit({ userId: loginEmailUserId("owner@example.test"), ...LOGIN_EMAIL_LIMIT, failClosed: true });
    const counted = upsertMock.mock.calls.map(([args]) => (args as { where: { key: string } }).where.key);

    await clearLoginLimitsAfterReset("  Owner@Example.TEST ", "203.0.113.9");

    expect(deleteManyMock).toHaveBeenCalledTimes(1);
    expect(deleteManyMock).toHaveBeenCalledWith({ where: { key: { in: counted } } });
  });

  it("the address is normalised the way Log in normalises it", () => {
    expect(loginEmailIpUserId(" Owner@Example.TEST", "1.2.3.4")).toBe(loginEmailIpUserId("owner@example.test", "1.2.3.4"));
  });

  // R109-C fix round 1: the row holds a keyed hash of the address, never the address.
  it("the key holds a keyed hash of the address, never the address", () => {
    const userId = loginEmailIpUserId("Owner@Example.TEST", "1.2.3.4");
    expect(userId).toBe(`email-ip:${emailLimitKey("owner@example.test")}|1.2.3.4`);
    expect(userId).not.toMatch(/owner|example/i);
  });
});
