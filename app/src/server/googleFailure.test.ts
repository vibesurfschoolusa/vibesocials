import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ flagRejectedToken: vi.fn() }));
vi.mock("./platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./platforms/connectionHealth")>()),
  flagRejectedToken: h.flagRejectedToken,
}));

import { FETCH_TIMEOUT_CODE } from "@/lib/fetchWithTimeout";

import {
  classifyGoogleFailure,
  flagIfTokenRejected,
  googleFailureKind,
  isExpiredTokenFailure,
  withGoogleTokenRetry,
} from "./googleFailure";

/**
 * JJ3 lead review: Google failures were turned into text in three places
 * (Reviews routes, the link route, the Settings location picker), each with
 * its own rule. One rule now sorts a failure into a kind; each surface words
 * the kind itself.
 */
const failure = (fields: Record<string, unknown>) => Object.assign(new Error("Google failed"), fields);
const refresh = (status: number | undefined, oauthError?: string) =>
  failure({ code: "GOOGLE_TOKEN_REFRESH_FAILED", status, ...(oauthError ? { oauthError } : {}) });

afterEach(() => vi.restoreAllMocks());

describe("googleFailureKind", () => {
  // R25 platform-clients L2: an API 401 and a missing scope flag the row
  // (flagIfTokenRejected), so the card shows Reconnect: the kind is reconnect.
  it.each([
    ["an API 401 (the token no longer works)", failure({ status: 401 })],
    ["a 403 for a missing scope", failure({ status: 403, googleReasons: ["accesstokenscopeinsufficient"] })],
  ])("reconnect: %s", (_label, error) => {
    expect(googleFailureKind(error)).toBe("reconnect");
  });

  // R25 platform-clients L3: retrying never helps; choosing the location again does.
  it.each([
    ["a store code no location has any more", failure({ code: "GBP_STORE_CODE_NOT_FOUND" })],
    ["a store code more than one location has", failure({ code: "GBP_STORE_CODE_NOT_UNIQUE" })],
  ])("chooseAgain: %s", (_label, error) => {
    expect(googleFailureKind(error)).toBe("chooseAgain");
  });

  // R25 pages L5: the review was deleted on Google.
  // R80: since #330 a reply first READS the review (to see whether it changed);
  // a review the reviewer deleted answers that read with a 404, and "try again
  // in a minute" would never help.
  it("reviewGone: a 404 on the read before a reply", () => {
    expect(googleFailureKind(failure({ status: 404, code: "GBP_REVIEW_FETCH_FAILED" }))).toBe("reviewGone");
    expect(googleFailureKind(failure({ status: 503, code: "GBP_REVIEW_FETCH_FAILED" }))).toBe("tryLater");
  });

  it("reviewGone: a 404 on a reply", () => {
    expect(googleFailureKind(failure({ status: 404, code: "GBP_REVIEWS_REPLY_FAILED" }))).toBe("reviewGone");
  });

  // JJ3 lead review: the chosen location was removed from Google Business Profile.
  it.each([
    ["the reviews of the location", failure({ status: 404, code: "GBP_REVIEWS_FETCH_FAILED" })],
    ["the location's review link", failure({ status: 404, code: "GBP_REVIEW_LINK_FETCH_FAILED" })],
    ["the location's numbers", failure({ status: 404, code: "GBP_LISTING_METRICS_FETCH_FAILED" })],
  ])("notFound: a 404 on %s", (_label, error) => {
    expect(googleFailureKind(error)).toBe("notFound");
  });

  it.each([
    ["a row already flagged", failure({ code: "RECONNECT_REQUIRED" })],
    ["a row removed meanwhile", failure({ code: "CONNECTION_GONE" })],
    ["no refresh token", failure({ code: "GOOGLE_NO_REFRESH_TOKEN" })],
    ["a refresh refused with invalid_grant", refresh(400, "invalid_grant")],
    ["a refresh 400 unauthorized_client", refresh(400, "unauthorized_client")],
    ["a refresh 401 without an OAuth code", refresh(401)],
    ["invalid_grant with no status", refresh(undefined, "invalid_grant")],
  ])("reconnect: %s", (_label, error) => {
    expect(googleFailureKind(error)).toBe("reconnect");
  });

  it.each([
    ["no reason", failure({ status: 403 })],
    ["an empty reason list", failure({ status: 403, googleReasons: [] })],
    ["forbidden", failure({ status: 403, googleReasons: ["forbidden"] })],
    ["PERMISSION_DENIED", failure({ status: 403, googleReasons: ["permissiondenied"] })],
  ])("access: a 403 with %s", (_label, error) => {
    expect(googleFailureKind(error)).toBe("access");
  });

  it.each([
    ["a 403 SERVICE_DISABLED", failure({ status: 403, googleReasons: ["servicedisabled"] })],
    ["a 403 accessNotConfigured", failure({ status: 403, googleReasons: ["accessnotconfigured"] })],
    ["a 403 quotaExceeded", failure({ status: 403, googleReasons: ["quotaexceeded"] })],
    ["a 403 rate limit among other reasons", failure({ status: 403, googleReasons: ["forbidden", "ratelimitexceeded"] })],
    ["a 429", failure({ status: 429 })],
    ["a 500", failure({ status: 500 })],
    ["a 503", failure({ status: 503 })],
    ["no answer at all", new TypeError("fetch failed")],
    ["our own timeout", failure({ code: FETCH_TIMEOUT_CODE })],
    ["a refresh 503", refresh(503)],
    ["a refresh 429", refresh(429)],
    ["a refresh invalid_client (our OAuth client)", refresh(401, "invalid_client")],
    ["missing OAuth credentials", failure({ code: "GOOGLE_MISSING_OAUTH_CREDENTIALS" })],
    ["another refresh holding the lock", failure({ code: "CONNECTION_REFRESH_BUSY" })],
  ])("tryLater: %s", (_label, error) => {
    expect(googleFailureKind(error)).toBe("tryLater");
  });

  it.each([
    ["a 404 with no call named", failure({ status: 404 })],
    ["a token that changed meanwhile (nothing flagged)", failure({ code: "CONNECTION_TOKEN_CHANGED" })],
    ["a refresh 403 (not flagged)", refresh(403, "unauthorized_client")],
    ["a JSON parse error", new SyntaxError("Unexpected token < in JSON at position 0")],
    ["a programming TypeError", new TypeError("Cannot read properties of undefined")],
    ["something that is not an error", "boom"],
    ["nothing", undefined],
  ])("other: %s", (_label, error) => {
    expect(googleFailureKind(error)).toBe("other");
  });
});

describe("classifyGoogleFailure: one log line per failure", () => {
  it("logs the kind, status, code and reasons once, and nothing that could be a token", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = failure({
      status: 403,
      code: "GBP_REVIEWS_FETCH_FAILED",
      googleReasons: ["servicedisabled"],
      accessToken: "ya29.secret",
    });

    expect(classifyGoogleFailure(error, "GET /api/reviews")).toBe("tryLater");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[Google] request failed", {
      where: "GET /api/reviews",
      kind: "tryLater",
      status: 403,
      code: "GBP_REVIEWS_FETCH_FAILED",
      reasons: ["servicedisabled"],
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("ya29");
  });

  it("an unexpected failure logs its name, never its message", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    classifyGoogleFailure(new SyntaxError("Unexpected token < at https://example.com/?token=x"), "GET /api/reviews");

    expect(warn).toHaveBeenCalledWith("[Google] request failed", { where: "GET /api/reviews", kind: "other", name: "SyntaxError" });
  });

  it("logs the OAuth code of a refresh failure, when there is one", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    classifyGoogleFailure(refresh(400, "invalid_grant"), "picker");

    expect(warn).toHaveBeenCalledWith("[Google] request failed", {
      where: "picker",
      kind: "reconnect",
      status: 400,
      code: "GOOGLE_TOKEN_REFRESH_FAILED",
      oauthError: "invalid_grant",
    });
  });
});

// R25 platform-clients L2: a token Google's API refused flags the row, guarded
// by the tokens that call sent, so the card shows Reconnect.
describe("flagIfTokenRejected", () => {
  const USED = { id: "conn-1", accessToken: "tok", refreshToken: "ref" };

  it.each([
    ["an API 401", failure({ status: 401, code: "GBP_REVIEWS_FETCH_FAILED" })],
    ["a 403 for a missing scope", failure({ status: 403, googleReasons: ["accesstokenscopeinsufficient"] })],
  ])("flags the row on %s and hands the failure back", async (_label, error) => {
    h.flagRejectedToken.mockResolvedValue("flagged");

    await expect(flagIfTokenRejected(error, USED)).resolves.toBe(error);
    expect(h.flagRejectedToken).toHaveBeenCalledWith(USED, "GOOGLE_API_TOKEN_REJECTED");
  });

  it.each([
    ["a 503", failure({ status: 503 })],
    ["a 429", failure({ status: 429 })],
    ["a 403 permission refusal", failure({ status: 403, googleReasons: ["permissiondenied"] })],
    ["a refresh refused (flagged by the refresh itself)", refresh(401)],
    ["no answer", new TypeError("fetch failed")],
  ])("flags nothing on %s", async (_label, error) => {
    h.flagRejectedToken.mockReset();

    await expect(flagIfTokenRejected(error, USED)).resolves.toBe(error);
    expect(h.flagRejectedToken).not.toHaveBeenCalled();
  });

  it("tokens that changed meanwhile: nothing flagged, and the failure is one to retry", async () => {
    h.flagRejectedToken.mockResolvedValue("superseded");

    const settled = await flagIfTokenRejected(failure({ status: 401 }), USED);

    expect(settled).toMatchObject({ code: "CONNECTION_TOKEN_CHANGED" });
    expect(googleFailureKind(settled)).toBe("other");
  });
});

// R26 platform-clients L1: a failed early refresh leaves the stored token in
// use until it expires, and a long call can send it after that. Google's 401
// then says the token ran out, not that the grant is dead.
describe("a 401 on a token already past its stored expiry", () => {
  const tokens = { id: "conn-1", accessToken: "tok", refreshToken: "ref" };
  const expired = { ...tokens, expiresAt: new Date(Date.now() - 1000) };
  const fresh = { ...tokens, accessToken: "fresh", expiresAt: new Date(Date.now() + 60 * 60 * 1000) };
  const unauthorized = () => failure({ status: 401, code: "GBP_REVIEWS_FETCH_FAILED" });

  it("flags nothing, and is a failure to try again", async () => {
    h.flagRejectedToken.mockReset();

    const settled = await flagIfTokenRejected(unauthorized(), expired);

    expect(h.flagRejectedToken).not.toHaveBeenCalled();
    expect(isExpiredTokenFailure(settled)).toBe(true);
    expect(googleFailureKind(settled)).toBe("tryLater");
  });

  it("a 401 on a token still within its expiry flags as before", async () => {
    h.flagRejectedToken.mockReset();
    h.flagRejectedToken.mockResolvedValue("flagged");

    await flagIfTokenRejected(unauthorized(), fresh);

    expect(h.flagRejectedToken).toHaveBeenCalledWith({ id: "conn-1", accessToken: "fresh", refreshToken: "ref" }, "GOOGLE_API_TOKEN_REJECTED");
  });

  it("a missing scope is no expiry: flagged whatever the expiry", async () => {
    h.flagRejectedToken.mockReset();
    h.flagRejectedToken.mockResolvedValue("flagged");

    await flagIfTokenRejected(failure({ status: 403, googleReasons: ["accesstokenscopeinsufficient"] }), expired);

    expect(h.flagRejectedToken).toHaveBeenCalledTimes(1);
  });

  describe("withGoogleTokenRetry", () => {
    it("refreshes once and retries the call once: the retry's answer, nothing flagged", async () => {
      h.flagRejectedToken.mockReset();
      const call = vi.fn().mockRejectedValueOnce(unauthorized()).mockResolvedValueOnce("reviews");
      const renew = vi.fn().mockResolvedValue(fresh);

      await expect(withGoogleTokenRetry(expired, renew, call)).resolves.toBe("reviews");
      expect(renew).toHaveBeenCalledWith(expired);
      expect(call.mock.calls.map(([row]) => row.accessToken)).toEqual(["tok", "fresh"]);
      expect(h.flagRejectedToken).not.toHaveBeenCalled();
    });

    it("the same for a failure the flag path already settled (a listing's)", async () => {
      const settled = await flagIfTokenRejected(unauthorized(), expired);
      const call = vi.fn().mockRejectedValueOnce(settled).mockResolvedValueOnce("ok");

      await expect(withGoogleTokenRetry(expired, vi.fn().mockResolvedValue(fresh), call)).resolves.toBe("ok");
    });

    it("a terminal refresh: its own failure, which reads Reconnect (the refresh flags the row), and no retry", async () => {
      const call = vi.fn().mockRejectedValue(unauthorized());
      const dead = refresh(400, "invalid_grant");

      const error = await withGoogleTokenRetry(expired, vi.fn().mockRejectedValue(dead), call).catch((e: unknown) => e);

      expect(error).toBe(dead);
      expect(googleFailureKind(error)).toBe("reconnect");
      expect(call).toHaveBeenCalledTimes(1);
    });

    it("a 401 on a token within its expiry: no refresh, the failure as it was", async () => {
      const first = unauthorized();
      const renew = vi.fn();

      await expect(withGoogleTokenRetry(fresh, renew, vi.fn().mockRejectedValue(first))).rejects.toBe(first);
      expect(renew).not.toHaveBeenCalled();
    });

    it("the retry's own 401 is handed back as it is (the caller flags it), with no second refresh", async () => {
      const again = unauthorized();
      const renew = vi.fn().mockResolvedValue(fresh);
      const call = vi.fn().mockRejectedValueOnce(unauthorized()).mockRejectedValueOnce(again);

      await expect(withGoogleTokenRetry(expired, renew, call)).rejects.toBe(again);
      expect(renew).toHaveBeenCalledTimes(1);
    });
  });
});

// R37 platform-clients L1: a 403 whose body couldn't be read says nothing
// about access: Google's failure, to try again. Never flagged.
describe("a 403 whose body couldn't be read", () => {
  it("is tryLater, never access; an empty 403 stays access", () => {
    expect(googleFailureKind(failure({ status: 403, googleReasons: [], googleBodyUnreadable: true }))).toBe("tryLater");
    expect(googleFailureKind(failure({ status: 403, googleReasons: [] }))).toBe("access");
  });

  it("flags nothing", async () => {
    const error = failure({ status: 403, googleReasons: [], googleBodyUnreadable: true });
    await expect(flagIfTokenRejected(error, { id: "c1", accessToken: "a", refreshToken: "r" })).resolves.toBe(error);
    expect(h.flagRejectedToken).not.toHaveBeenCalled();
  });

  it("is logged as unreadable", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    classifyGoogleFailure(failure({ status: 403, googleReasons: [], googleBodyUnreadable: true }), "test");
    expect(warn).toHaveBeenCalledWith("[Google] request failed", { where: "test", kind: "tryLater", status: 403, unreadable: true });
  });
});
