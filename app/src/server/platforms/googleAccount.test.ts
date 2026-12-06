import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: h.info, warn: h.warn, error: vi.fn() } }));

import { GOOGLE_BUSINESS_PROFILE_SCOPES, YOUTUBE_SCOPES } from "@/lib/oauthScopes";

import {
  GOOGLE_ACCOUNT_ID_KEY,
  GOOGLE_TOKENINFO_URL,
  googleAccountIdOf,
  googleTokenCovers,
  readGoogleAccountId,
  shareGoogleToken,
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

  it("sets it, or removes it for an unknown account, keeping every other key", () => {
    expect(withGoogleAccountId({ locationName: "accounts/1/locations/2" }, "g-1")).toEqual({
      locationName: "accounts/1/locations/2",
      [GOOGLE_ACCOUNT_ID_KEY]: "g-1",
    });
    expect(withGoogleAccountId({ channelId: "c", [GOOGLE_ACCOUNT_ID_KEY]: "g-1" }, null)).toEqual({ channelId: "c" });
    expect(withGoogleAccountId(null, "g-1")).toEqual({ [GOOGLE_ACCOUNT_ID_KEY]: "g-1" });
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

describe("shareGoogleToken", () => {
  const token = { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: new Date("2026-12-05T12:00:00Z") };

  it("gives the newest token to every other connection of the same Google account whose needs it covers", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 2 });
    await expect(
      shareGoogleToken({ socialConnection: { updateMany } }, { googleAccountId: "g-1", fromId: "conn-new", scopes: ALL_SCOPES, ...token }),
    ).resolves.toBe(2);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: { not: "conn-new" },
        platform: { in: ["youtube", "google_business_profile"] },
        metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" },
      },
      data: { ...token, scopes: ALL_SCOPES },
    });
  });

  it("a YouTube connection keeps its own token when the new one lacks the YouTube permissions", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    await shareGoogleToken(
      { socialConnection: { updateMany } },
      { googleAccountId: "g-1", fromId: "conn-new", scopes: [...GOOGLE_BUSINESS_PROFILE_SCOPES], ...token },
    );
    expect(updateMany.mock.calls[0][0].where.platform).toEqual({ in: ["google_business_profile"] });
  });

  it("a token whose scopes are unknown is shared with nobody", async () => {
    const updateMany = vi.fn();
    await expect(
      shareGoogleToken({ socialConnection: { updateMany } }, { googleAccountId: "g-1", fromId: "conn-new", scopes: undefined, ...token }),
    ).resolves.toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
