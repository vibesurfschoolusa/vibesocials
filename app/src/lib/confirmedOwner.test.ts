import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { ruleMock, errorMock } = vi.hoisted(() => ({ ruleMock: vi.fn(), errorMock: vi.fn() }));

vi.mock("@/app/api/upload/uploadBudget", () => ({ unconfirmedRuleFor: ruleMock }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: errorMock } }));

import { unconfirmedOwnerRefusal } from "./confirmedOwner";

const UNCONFIRMED = { emailVerifiedAt: null };

beforeEach(() => {
  ruleMock.mockReset();
  errorMock.mockReset();
  ruleMock.mockResolvedValue({ counted: true, confirmedOwner: false });
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// Red team 2026-12-24: the same rule as the client upload link's gate
// (api/workspaces/upload-link, R86-A), so it refuses exactly where a stranger's
// fresh account could be: a workspace the free limits count.
describe("unconfirmedOwnerRefusal", () => {
  it("lets a confirmed owner through without reading anything", async () => {
    await expect(unconfirmedOwnerRefusal({ emailVerifiedAt: new Date() }, "ws-1", "invite")).resolves.toBeNull();
    expect(ruleMock).not.toHaveBeenCalled();
  });

  it("refuses an unconfirmed owner in a workspace the free limits count, naming what they tried to make", async () => {
    const response = await unconfirmedOwnerRefusal(UNCONFIRMED, "ws-1", "connect");
    expect(ruleMock).toHaveBeenCalledWith("ws-1");
    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toEqual({
      error:
        "Confirm your email address to make a client connect link. If the confirmation email is gone, use Resend email in the banner at the top of the page.",
      code: "EMAIL_UNCONFIRMED",
    });
  });

  it("lets an unconfirmed owner through where the free limits do not count (paying, exempt, grandfathered, the operator's)", async () => {
    ruleMock.mockResolvedValue({ counted: false, confirmedOwner: false });
    await expect(unconfirmedOwnerRefusal(UNCONFIRMED, "ws-1", "review")).resolves.toBeNull();
  });

  it("lets everyone through when the app cannot send email, since no confirmation could ever arrive", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(unconfirmedOwnerRefusal(UNCONFIRMED, "ws-1", "client-links")).resolves.toBeNull();
    expect(ruleMock).not.toHaveBeenCalled();
  });

  it("answers the limit-unchecked 503, and logs, when the workspace cannot be read", async () => {
    ruleMock.mockRejectedValue(new Error("db down"));
    const response = await unconfirmedOwnerRefusal(UNCONFIRMED, "ws-1", "invite");
    expect(response?.status).toBe(503);
    expect(errorMock).toHaveBeenCalledTimes(1);
  });
});
