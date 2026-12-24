import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: h.info, warn: h.warn, error: vi.fn() } }));

import { GOOGLE_BUSINESS_PROFILE_SCOPES, YOUTUBE_SCOPES } from "@/lib/oauthScopes";
import { type ConnectionRow, matchesConnectionWhere } from "@/server/connections/connectionWhere.testkit";

import {
  GOOGLE_ACCOUNT_ID_KEY,
  GOOGLE_ACCOUNT_ID_TIMEOUT_MS,
  GOOGLE_ACCOUNT_TAG_KEY,
  GOOGLE_TOKENINFO_URL,
  googleAccountIdOf,
  googleTokenCovers,
  googleTokenTag,
  lookupGoogleAccountId,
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

describe("lookupGoogleAccountId: three outcomes", () => {
  it.each([
    ["an id", () => Response.json({ sub: "g-1" }), { kind: "id", id: "g-1" }],
    ["a 400 answer: definitely no id", () => Response.json({ error: "invalid_token" }, { status: 400 }), { kind: "none" }],
    ["a 200 without sub: definitely no id", () => Response.json({ aud: "client" }), { kind: "none" }],
    ["a 429: transient", () => new Response("{}", { status: 429 }), { kind: "unavailable" }],
    ["a 503: transient", () => new Response("{}", { status: 503 }), { kind: "unavailable" }],
  ] as const)("%s", async (_label, answer, outcome) => {
    h.fetch.mockImplementation(async () => answer());
    await expect(lookupGoogleAccountId("access-1")).resolves.toEqual(outcome);
  });

  it("no answer (timeout or network): transient", async () => {
    h.fetch.mockRejectedValue(Object.assign(new Error("timed out"), { code: "FETCH_TIMEOUT" }));
    await expect(lookupGoogleAccountId("access-1")).resolves.toEqual({ kind: "unavailable" });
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
  type FakeRow = ConnectionRow & { refreshToken: string; needsReconnect: boolean; lastRefreshErrorCode: string | null };
  const row = (id: string, refreshToken: string, fields: Partial<FakeRow> = {}): FakeRow => ({
    id,
    platform: "google_business_profile",
    userId: "user-1",
    workspaceId: `ws-${id}`,
    accountIdentifier: "google_business_profile",
    refreshToken,
    metadata: withGoogleAccountId({}, "g-1", refreshToken) as Record<string, unknown>,
    needsReconnect: false,
    lastRefreshErrorCode: null,
    ...fields,
  });

  /**
   * A transaction over `rows` that answers as Postgres would: each update
   * matches its WHERE against the rows as they are when it runs. `beforeWrite`
   * runs between the read and the first write (another sign-in committing).
   */
  /** Owners by workspace; a workspace not listed is owned by user-1, as ws-new is. */
  function client(rows: FakeRow[], beforeWrite: () => void = () => {}, owners: Record<string, string[]> = {}) {
    let wrote = false;
    const updateMany = vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (!wrote) {
        wrote = true;
        beforeWrite();
      }
      const hit = rows.filter((r) => matchesConnectionWhere(r, where));
      for (const r of hit) Object.assign(r, data);
      return { count: hit.length };
    });
    return {
      socialConnection: {
        findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
          rows
            .filter((r) => matchesConnectionWhere(r, where))
            .map((r) => ({ id: r.id, refreshToken: r.refreshToken, metadata: { ...r.metadata }, workspaceId: r.workspaceId })),
        ),
        updateMany,
      },
      workspaceMember: {
        findMany: vi.fn(async ({ where }: { where: { workspaceId: { in: string[] } } }) =>
          where.workspaceId.in.flatMap((workspaceId) => (owners[workspaceId] ?? ["user-1"]).map((userId) => ({ workspaceId, userId }))),
        ),
      },
      $executeRaw: vi.fn().mockResolvedValue(1),
    };
  }

  const guard = (rows: Array<[string, string]>) => ({
    AND: [
      { metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" } },
      { OR: rows.map(([id, refresh]) => ({ id, metadata: { path: [GOOGLE_ACCOUNT_TAG_KEY], equals: googleTokenTag(refresh) } })) },
    ],
  });

  // Red team 2026-12-24: customers are separate people, so a workspace with no
  // owner in common (one that once held this Google account: a former agency,
  // or a client lured into connecting on its /c link) keeps its own token.
  it("never gives the token to a connection in a workspace with no owner in common", async () => {
    const rows = [row("conn-a", "old-a"), row("conn-b", "old-b", { platform: "youtube", needsReconnect: true, lastRefreshErrorCode: "TOKEN_REFRESH_FAILED" })];
    const tx = client(rows, () => {}, { "ws-conn-b": ["stranger"] });
    await expect(shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: ALL_SCOPES, ...token })).resolves.toBe(1);
    expect(rows.map((r) => r.refreshToken)).toEqual(["new-refresh", "old-b"]);
    expect(rows[1].needsReconnect).toBe(true);
    expect(tx.workspaceMember.findMany).toHaveBeenCalledWith({
      where: { workspaceId: { in: ["ws-new", "ws-conn-a", "ws-conn-b"] }, role: "owner" },
      select: { workspaceId: true, userId: true },
    });
  });

  it("shares with another workspace when one of its owners also owns this one (an operator's client workspace)", async () => {
    const rows = [row("conn-a", "old-a")];
    const tx = client(rows, () => {}, { "ws-new": ["operator", "client"], "ws-conn-a": ["operator"] });
    await expect(shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: ALL_SCOPES, ...token })).resolves.toBe(1);
    expect(rows[0].refreshToken).toBe("new-refresh");
  });

  it("gives the newest token, and its tag, to every other connection of the same Google account whose needs it covers, in guarded statements", async () => {
    const rows = [row("conn-a", "old-a"), row("conn-b", "old-b", { platform: "youtube" })];
    const tx = client(rows);
    await expect(shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: ALL_SCOPES, ...token })).resolves.toBe(2);
    expect(tx.socialConnection.findMany.mock.calls[0][0]).toEqual({
      where: {
        id: { not: "conn-new" },
        platform: { in: ["youtube", "google_business_profile"] },
        metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" },
      },
      select: { id: true, refreshToken: true, metadata: true, workspaceId: true },
    });
    expect(tx.socialConnection.updateMany.mock.calls[0][0]).toEqual({
      where: guard([["conn-a", "old-a"], ["conn-b", "old-b"]]),
      data: { ...token, scopes: ALL_SCOPES },
    });
    expect(rows.map((r) => r.refreshToken)).toEqual(["new-refresh", "new-refresh"]);
    // The retag is one raw statement guarded by the same account and each row's tag as read.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [sql, ...values] = tx.$executeRaw.mock.calls[0];
    expect((sql as string[]).join("?")).toMatch(/"metadata"->>\?::text = \?/);
    expect(values).toContainEqual(googleTokenTag("new-refresh"));
    expect(values).toContainEqual("g-1");
    expect(values).toContainEqual(["conn-a", "conn-b"]);
    expect(values).toContainEqual([googleTokenTag("old-a"), googleTokenTag("old-b")]);
  });

  it("a connection reconnected to another Google account between the read and the write is not touched", async () => {
    const rows = [row("conn-a", "old-a"), row("conn-b", "old-b")];
    const tx = client(rows, () => {
      rows[1].refreshToken = "account-b-token";
      rows[1].metadata = withGoogleAccountId({}, "g-2", "account-b-token") as Record<string, unknown>;
    });
    await expect(shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: ALL_SCOPES, ...token })).resolves.toBe(1);
    expect(rows[0].refreshToken).toBe("new-refresh");
    expect(rows[1].refreshToken).toBe("account-b-token");
  });

  it("a row whose id came back with a stale metadata write (its tag doesn't match its token) gets nothing", async () => {
    const stale = { ...row("conn-stale", "old-a"), refreshToken: "account-b-token" };
    const rows = [row("conn-a", "old-a"), stale];
    const tx = client(rows);
    await shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: ALL_SCOPES, ...token });
    expect(stale.refreshToken).toBe("account-b-token");
  });

  it("a recipient flagged only for its token is cleared; one flagged for anything else keeps its flag", async () => {
    const rows = [
      ...TOKEN_ONLY_RECONNECT_CODES.map((code, i) => row(`conn-${i}`, `old-${i}`, { needsReconnect: true, lastRefreshErrorCode: code })),
      row("conn-other", "old-other", { needsReconnect: true, lastRefreshErrorCode: "GBP_LOCATION_GONE" }),
    ];
    const tx = client(rows);
    // The fake's retag cannot run SQL: the rows take the new tag as Postgres would.
    tx.$executeRaw.mockImplementation(async () => {
      for (const r of rows) r.metadata = withGoogleAccountId(r.metadata, "g-1", "new-refresh") as Record<string, unknown>;
      return rows.length;
    });
    await shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: ALL_SCOPES, ...token });
    expect(rows.filter((r) => r.needsReconnect).map((r) => r.id)).toEqual(["conn-other"]);
    expect([...TOKEN_ONLY_RECONNECT_CODES].sort()).toEqual([
      "GBP_RECONNECT_REQUIRED",
      "GOOGLE_API_TOKEN_REJECTED",
      "GOOGLE_NO_REFRESH_TOKEN",
      "GOOGLE_TOKEN_REFRESH_FAILED",
      "YOUTUBE_RECONNECT_REQUIRED",
    ]);
    // The token write never carries a flag field.
    expect(tx.socialConnection.updateMany.mock.calls[0][0].data).not.toHaveProperty("needsReconnect");
  });

  // R124-T: a connection of the same account whose token can't be opened reads
  // refreshToken null (lib/db.ts). Its tag can't be checked, so it is not
  // trusted: it gets nothing (it keeps its sealed token and is reconnected on
  // its own), and the share does not fail for the others.
  it("a connection whose token can't be opened (reads null) gets nothing; the others still do", async () => {
    const unopened = { ...row("conn-x", "old-x"), refreshToken: null as unknown as string };
    const rows = [row("conn-a", "old-a"), unopened];
    const tx = client(rows);
    await expect(shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: ALL_SCOPES, ...token })).resolves.toBe(1);
    expect(rows[0].refreshToken).toBe("new-refresh");
    expect(unopened.refreshToken).toBeNull();
    expect(tx.socialConnection.updateMany.mock.calls[0][0].where).toEqual(guard([["conn-a", "old-a"]]));
  });

  it("a YouTube connection keeps its own token when the new one lacks the YouTube permissions", async () => {
    const tx = client([row("conn-a", "old-a")]);
    await shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: [...GOOGLE_BUSINESS_PROFILE_SCOPES], ...token });
    expect(tx.socialConnection.findMany.mock.calls[0][0].where.platform).toEqual({ in: ["google_business_profile"] });
  });

  it("a token whose scopes are unknown is shared with nobody", async () => {
    const tx = client([row("conn-a", "old-a")]);
    await expect(shareGoogleToken(tx as never, { googleAccountId: "g-1", fromId: "conn-new", workspaceId: "ws-new", scopes: undefined, ...token })).resolves.toBe(0);
    expect(tx.socialConnection.findMany).not.toHaveBeenCalled();
    expect(tx.socialConnection.updateMany).not.toHaveBeenCalled();
  });
});
