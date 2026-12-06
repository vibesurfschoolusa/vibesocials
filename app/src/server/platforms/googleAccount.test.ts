import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: h.info, warn: h.warn, error: vi.fn() } }));

import { GOOGLE_BUSINESS_PROFILE_SCOPES, YOUTUBE_SCOPES } from "@/lib/oauthScopes";

import {
  GOOGLE_ACCOUNT_ID_KEY,
  GOOGLE_ACCOUNT_ID_TIMEOUT_MS,
  GOOGLE_ACCOUNT_TAG_KEY,
  GOOGLE_TOKENINFO_URL,
  googleAccountIdOf,
  googleTokenCovers,
  googleTokenTag,
  readGoogleAccountId,
  shareGoogleToken,
  TOKEN_ONLY_RECONNECT_CODES,
  trustedGoogleAccountId,
  withGoogleAccountId,
} from "./googleAccount";

/**
 * R115-G: one Google account keeps one live refresh token in the database, so
 * Google's 100-tokens-per-account limit only ever ends tokens we discarded.
 */

const ALL_SCOPES = [...YOUTUBE_SCOPES, ...GOOGLE_BUSINESS_PROFILE_SCOPES];

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  vi.stubGlobal("fetch", h.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readGoogleAccountId", () => {
  it("asks Google's tokeninfo endpoint and returns the account's stable id (sub)", async () => {
    h.fetch.mockResolvedValue(Response.json({ sub: "1234567890", aud: "client", scope: GOOGLE_BUSINESS_PROFILE_SCOPES[0] }));
    await expect(readGoogleAccountId("access-1")).resolves.toBe("1234567890");
    const url = new URL(String(h.fetch.mock.calls[0][0]));
    expect(`${url.origin}${url.pathname}`).toBe(GOOGLE_TOKENINFO_URL);
    expect(url.searchParams.get("access_token")).toBe("access-1");
  });

  it("a refused answer: null, logged once, without the token", async () => {
    h.fetch.mockResolvedValue(new Response("{}", { status: 400 }));
    await expect(readGoogleAccountId("access-1")).resolves.toBeNull();
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain("access-1");
  });

  it("no answer (network): null, logged once, without the token", async () => {
    h.fetch.mockRejectedValue(new TypeError("fetch failed for https://oauth2.googleapis.com/tokeninfo?access_token=access-1"));
    await expect(readGoogleAccountId("access-1")).resolves.toBeNull();
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain("access-1");
  });

  it("an answer without sub: null, logged once", async () => {
    h.fetch.mockResolvedValue(Response.json({ aud: "client" }));
    await expect(readGoogleAccountId("access-1")).resolves.toBeNull();
    expect(h.warn).toHaveBeenCalledTimes(1);
  });
});

describe("the account id in a connection's metadata", () => {
  it("reads it only when it is a non-empty string", () => {
    expect(googleAccountIdOf({ [GOOGLE_ACCOUNT_ID_KEY]: "g-1" })).toBe("g-1");
    expect(googleAccountIdOf({ [GOOGLE_ACCOUNT_ID_KEY]: "" })).toBeNull();
    expect(googleAccountIdOf(null)).toBeNull();
    expect(googleAccountIdOf([])).toBeNull();
  });

  it("sets it with its token's tag, or removes both for an unknown account, keeping every other key", () => {
    expect(withGoogleAccountId({ locationName: "accounts/1/locations/2" }, "g-1", "refresh-a")).toEqual({
      locationName: "accounts/1/locations/2",
      [GOOGLE_ACCOUNT_ID_KEY]: "g-1",
      [GOOGLE_ACCOUNT_TAG_KEY]: googleTokenTag("refresh-a"),
    });
    expect(withGoogleAccountId({ channelId: "c", [GOOGLE_ACCOUNT_ID_KEY]: "g-1", [GOOGLE_ACCOUNT_TAG_KEY]: "x" }, null, "refresh-a")).toEqual({ channelId: "c" });
    expect(withGoogleAccountId(null, "g-1", null)).toEqual({ [GOOGLE_ACCOUNT_ID_KEY]: "g-1" });
  });
});

describe("googleTokenCovers", () => {
  it("a token covers a connection only when its granted scopes include everything that platform needs", () => {
    expect(googleTokenCovers("youtube", ALL_SCOPES)).toBe(true);
    expect(googleTokenCovers("google_business_profile", ALL_SCOPES.join(" "))).toBe(true);
    expect(googleTokenCovers("youtube", [...GOOGLE_BUSINESS_PROFILE_SCOPES])).toBe(false);
    expect(googleTokenCovers("youtube", [YOUTUBE_SCOPES[0]])).toBe(false);
    expect(googleTokenCovers("google_business_profile", null)).toBe(false);
    expect(googleTokenCovers("tiktok", ALL_SCOPES)).toBe(false);
  });
});

describe("the account id is trusted only with the refresh token it was read for", () => {
  it("a row whose tag matches its refresh token: trusted; an id written back with an old tag: not", () => {
    const tagged = withGoogleAccountId({ locationName: null }, "g-1", "refresh-a");
    expect(tagged).toEqual({ locationName: null, [GOOGLE_ACCOUNT_ID_KEY]: "g-1", [GOOGLE_ACCOUNT_TAG_KEY]: googleTokenTag("refresh-a") });
    expect(trustedGoogleAccountId({ metadata: tagged, refreshToken: "refresh-a" })).toBe("g-1");
    // The row now holds account B's token, but a stale metadata write brought back A's id and tag.
    expect(trustedGoogleAccountId({ metadata: tagged, refreshToken: "refresh-b" })).toBeNull();
    expect(trustedGoogleAccountId({ metadata: { [GOOGLE_ACCOUNT_ID_KEY]: "g-1" }, refreshToken: "refresh-a" })).toBeNull();
    expect(trustedGoogleAccountId({ metadata: tagged, refreshToken: null })).toBeNull();
  });

  it("the tag is a short one-way fingerprint, never the token", () => {
    expect(googleTokenTag("refresh-a")).toMatch(/^[0-9a-f]{16}$/);
    expect(googleTokenTag("refresh-a")).not.toContain("refresh");
    expect(googleTokenTag("refresh-a")).not.toBe(googleTokenTag("refresh-b"));
  });

  it("connect waits at most 5 s for tokeninfo", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    h.fetch.mockResolvedValue(Response.json({ sub: "g-1" }));
    await readGoogleAccountId("access-1");
    expect(GOOGLE_ACCOUNT_ID_TIMEOUT_MS).toBe(5_000);
    expect(timeout).toHaveBeenCalledWith(5_000);
    timeout.mockRestore();
  });
});

describe("shareGoogleToken", () => {
  const token = { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: new Date("2026-12-05T12:00:00Z") };
  const row = (id: string, refreshToken: string, googleAccountId = "g-1") => ({
    id,
    refreshToken,
    metadata: withGoogleAccountId({}, googleAccountId, refreshToken),
  });

  function client(rows: Array<ReturnType<typeof row>>) {
    return {
      socialConnection: { findMany: vi.fn().mockResolvedValue(rows), updateMany: vi.fn().mockResolvedValue({ count: rows.length }) },
      $executeRaw: vi.fn().mockResolvedValue(rows.length),
    };
  }

  it("gives the newest token, and its tag, to every other connection of the same Google account whose needs it covers", async () => {
    const tx = client([row("conn-a", "old-a"), row("conn-b", "old-b")]);
    await expect(shareGoogleToken(tx, { googleAccountId: "g-1", fromId: "conn-new", scopes: ALL_SCOPES, ...token })).resolves.toBe(2);
    expect(tx.socialConnection.findMany).toHaveBeenCalledWith({
      where: {
        id: { not: "conn-new" },
        platform: { in: ["youtube", "google_business_profile"] },
        metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" },
      },
      select: { id: true, refreshToken: true, metadata: true },
    });
    expect(tx.socialConnection.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["conn-a", "conn-b"] } },
      data: { ...token, scopes: ALL_SCOPES },
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const values = tx.$executeRaw.mock.calls[0].slice(1);
    expect(values).toContainEqual(googleTokenTag("new-refresh"));
    expect(values).toContainEqual(["conn-a", "conn-b"]);
  });

  it("a row whose id came back with a stale metadata write (its tag doesn't match its token) gets nothing", async () => {
    const stale = { ...row("conn-stale", "old-a"), refreshToken: "account-b-token" };
    const tx = client([row("conn-a", "old-a"), stale]);
    await shareGoogleToken(tx, { googleAccountId: "g-1", fromId: "conn-new", scopes: ALL_SCOPES, ...token });
    expect(tx.socialConnection.updateMany.mock.calls[0][0].where).toEqual({ id: { in: ["conn-a"] } });
  });

  it("a recipient flagged only for its token is cleared; one flagged for anything else keeps its flag", async () => {
    const tx = client([row("conn-a", "old-a")]);
    await shareGoogleToken(tx, { googleAccountId: "g-1", fromId: "conn-new", scopes: ALL_SCOPES, ...token });
    expect(tx.socialConnection.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["conn-a"] }, needsReconnect: true, lastRefreshErrorCode: { in: [...TOKEN_ONLY_RECONNECT_CODES] } },
      data: { needsReconnect: false, lastRefreshErrorCode: null, refreshFailedAt: null },
    });
    expect([...TOKEN_ONLY_RECONNECT_CODES].sort()).toEqual([
      "GBP_RECONNECT_REQUIRED",
      "GOOGLE_NO_REFRESH_TOKEN",
      "GOOGLE_TOKEN_REFRESH_FAILED",
      "YOUTUBE_RECONNECT_REQUIRED",
    ]);
    // The token write never carries a flag field.
    expect(tx.socialConnection.updateMany.mock.calls[0][0].data).not.toHaveProperty("needsReconnect");
  });

  it("a YouTube connection keeps its own token when the new one lacks the YouTube permissions", async () => {
    const tx = client([row("conn-a", "old-a")]);
    await shareGoogleToken(tx, { googleAccountId: "g-1", fromId: "conn-new", scopes: [...GOOGLE_BUSINESS_PROFILE_SCOPES], ...token });
    expect(tx.socialConnection.findMany.mock.calls[0][0].where.platform).toEqual({ in: ["google_business_profile"] });
  });

  it("a token whose scopes are unknown is shared with nobody", async () => {
    const tx = client([row("conn-a", "old-a")]);
    await expect(shareGoogleToken(tx, { googleAccountId: "g-1", fromId: "conn-new", scopes: undefined, ...token })).resolves.toBe(0);
    expect(tx.socialConnection.findMany).not.toHaveBeenCalled();
    expect(tx.socialConnection.updateMany).not.toHaveBeenCalled();
  });
});
