import type { Prisma, SocialConnection } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R115-G: the Google refresh path keeps one live refresh token per Google
 * account. It fills a connection's Google account id the first time it
 * refreshes (one tokeninfo call, then kept), shares a refresh token Google
 * returns with the account's other connections, and recovers an invalid_grant
 * with a newer token another connection of the same account holds, instead of
 * flagging Reconnect.
 */

const h = vi.hoisted(() => ({
  update: vi.fn(),
  updateMany: vi.fn(),
  findUnique: vi.fn(),
  findMany: vi.fn(),
  executeRaw: vi.fn(),
  transaction: vi.fn(),
  txUpdate: vi.fn(),
  txUpdateMany: vi.fn(),
  txFindMany: vi.fn(),
  txExecuteRaw: vi.fn(),
  warn: vi.fn(),
  memberFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { update: h.update, updateMany: h.updateMany, findUnique: h.findUnique, findMany: h.findMany },
    workspaceMember: { findMany: h.memberFindMany },
    $executeRaw: h.executeRaw,
    $transaction: h.transaction,
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() } }));
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperatorAfterResponse: vi.fn(async () => {}),
}));

import { GOOGLE_BUSINESS_PROFILE_SCOPES, YOUTUBE_SCOPES } from "@/lib/oauthScopes";

import { FETCH_TIMEOUT_CODE } from "@/lib/fetchWithTimeout";

import { GOOGLE_ACCOUNT_ID_KEY, GOOGLE_TOKENINFO_URL, googleTokenTag, withGoogleAccountId } from "./googleAccount";
import { refreshGoogleToken } from "./googleTokens";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ALL_SCOPES = [...YOUTUBE_SCOPES, ...GOOGLE_BUSINESS_PROFILE_SCOPES];

function makeConnection(overrides: Partial<SocialConnection> = {}): SocialConnection {
  return {
    id: "conn-1",
    userId: "user-1",
    workspaceId: "ws-1",
    platform: "google_business_profile",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: new Date("2020-01-01T00:00:00Z"),
    accountIdentifier: "google_business_profile",
    scopes: [...GOOGLE_BUSINESS_PROFILE_SCOPES],
    metadata: withGoogleAccountId({ locationName: null }, "g-1", "old-refresh") as Prisma.JsonValue,
    needsReconnect: false,
    lastRefreshErrorCode: null,
    refreshFailedAt: null,
    reconnectEmailedAt: null,
    expiryWarnedFor: null,
    refreshExpiresAt: null,
    createdAt: new Date("2020-01-01T00:00:00Z"),
    updatedAt: new Date("2020-01-01T00:00:00Z"),
    ...overrides,
  };
}

type Route = (body: URLSearchParams) => Response;

/** Google: the token endpoint answers per refresh token; tokeninfo as given. */
function google(tokens: Record<string, Route>, tokeninfo: () => Response = () => Response.json({ sub: "g-1" })) {
  const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(GOOGLE_TOKENINFO_URL)) return tokeninfo();
    if (url === TOKEN_URL) {
      const body = new URLSearchParams(String(init?.body));
      const route = tokens[body.get("refresh_token") ?? ""];
      if (route) return route(body);
    }
    return new Response("unexpected", { status: 599 });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const ok = (fields: Record<string, unknown> = {}): Route => () =>
  Response.json({ access_token: "fresh-access", expires_in: 3600, token_type: "Bearer", ...fields });
const invalidGrant: Route = () => Response.json({ error: "invalid_grant" }, { status: 400 });

function tokenRequests(fetch: ReturnType<typeof google>): string[] {
  return fetch.mock.calls
    .filter(([input]) => String(input) === TOKEN_URL)
    .map(([, init]) => new URLSearchParams(String((init as RequestInit).body)).get("refresh_token") ?? "");
}

/** Owners by workspace for the Google share's same-owner check; a workspace not listed is owned by user-1. */
const OWNERS: Record<string, string[]> = {};
function ownerRows({ where }: { where: { workspaceId: { in: string[] } } }) {
  return where.workspaceId.in.flatMap((workspaceId) => (OWNERS[workspaceId] ?? ["user-1"]).map((userId) => ({ workspaceId, userId })));
}

const READ_AT = new Date("2020-01-01T00:00:00Z");
const REFRESHED_AT = new Date("2026-12-05T10:00:00Z");

function flagged(): boolean {
  return h.update.mock.calls.some(([args]) => (args as { data: Record<string, unknown> }).data.needsReconnect === true);
}

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.update.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...makeConnection(), updatedAt: REFRESHED_AT, ...args.data }));
  h.updateMany.mockResolvedValue({ count: 1 });
  h.txUpdate.mockImplementation(async (args: { data: Record<string, unknown> }) => ({ ...makeConnection(), updatedAt: REFRESHED_AT, ...args.data }));
  h.txUpdateMany.mockResolvedValue({ count: 1 });
  h.txFindMany.mockResolvedValue([]);
  h.txExecuteRaw.mockResolvedValue(1);
  h.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
    work({
      socialConnection: { update: h.txUpdate, updateMany: h.txUpdateMany, findMany: h.txFindMany },
      workspaceMember: { findMany: h.memberFindMany },
      $executeRaw: h.txExecuteRaw,
    }),
  );
  // The stored tokens are still the ones the refresh used.
  h.findUnique.mockResolvedValue({ accessToken: "old-access", refreshToken: "old-refresh" });
  h.findMany.mockResolvedValue([]);
  for (const key of Object.keys(OWNERS)) delete OWNERS[key];
  h.memberFindMany.mockImplementation(async (args: Parameters<typeof ownerRows>[0]) => ownerRows(args));
  h.executeRaw.mockResolvedValue(1);
  vi.stubEnv("GOOGLE_GBP_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_GBP_CLIENT_SECRET", "client-secret");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("refreshGoogleToken: the Google account id, filled lazily", () => {
  it("an old connection without the id: one tokeninfo call after the refresh, and the id is kept in its metadata", async () => {
    const fetch = google({ "old-refresh": ok() });
    await refreshGoogleToken(makeConnection({ metadata: { locationName: "accounts/1/locations/2" } }));

    expect(fetch.mock.calls.filter(([input]) => String(input).startsWith(GOOGLE_TOKENINFO_URL))).toHaveLength(1);
    const tokeninfo = new URL(String(fetch.mock.calls.find(([input]) => String(input).startsWith(GOOGLE_TOKENINFO_URL))![0]));
    expect(tokeninfo.searchParams.get("access_token")).toBe("fresh-access");
    expect(h.executeRaw).toHaveBeenCalledTimes(1);
    const [sql, ...values] = h.executeRaw.mock.calls[0];
    expect(values).toContain("g-1");
    expect(values).toContain("conn-1");
    expect(values).toContain(googleTokenTag("old-refresh"));
    // Written only while the row is still the one just refreshed: a metadata
    // write or a relink to another Google account meanwhile skips the fill.
    expect((sql as string[]).join("?")).toContain('"updatedAt" = ?');
    expect(values).toContainEqual(REFRESHED_AT);
    // The token write itself is unchanged.
    expect(Object.keys(h.update.mock.calls[0][0].data).sort()).toEqual([
      "accessToken",
      "expiresAt",
      "lastRefreshErrorCode",
      "needsReconnect",
      "refreshFailedAt",
    ]);
  });

  it("an id brought back by a stale metadata write (its tag doesn't match the token) is read again", async () => {
    const fetch = google({ "old-refresh": ok() });
    await refreshGoogleToken(makeConnection({ metadata: withGoogleAccountId({}, "g-other", "someone-elses-refresh") as Prisma.JsonValue }));
    expect(fetch.mock.calls.filter(([input]) => String(input).startsWith(GOOGLE_TOKENINFO_URL))).toHaveLength(1);
    expect(h.executeRaw).toHaveBeenCalledTimes(1);
  });

  it("inside a publish step, only when the step keeps time for its next request after it (10 s or more left)", async () => {
    const fetch = google({ "old-refresh": ok() });
    await refreshGoogleToken(makeConnection({ metadata: {} }), { deadline: Date.now() + 9_000 });
    expect(fetch.mock.calls.filter(([input]) => String(input).startsWith(GOOGLE_TOKENINFO_URL))).toHaveLength(0);
    await refreshGoogleToken(makeConnection({ metadata: {} }), { deadline: Date.now() + 60_000 });
    expect(fetch.mock.calls.filter(([input]) => String(input).startsWith(GOOGLE_TOKENINFO_URL))).toHaveLength(1);
  });

  it("a connection that has the id: no tokeninfo call", async () => {
    const fetch = google({ "old-refresh": ok() });
    await refreshGoogleToken(makeConnection());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(h.executeRaw).not.toHaveBeenCalled();
  });

  it("tokeninfo failing: the refresh still succeeds, nothing more is written, logged once", async () => {
    google({ "old-refresh": ok() }, () => new Response("{}", { status: 500 }));
    const updated = await refreshGoogleToken(makeConnection({ metadata: { locationName: null } }));
    expect(updated.accessToken).toBe("fresh-access");
    expect(h.executeRaw).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledTimes(1);
  });
});

const ownGuard = {
  AND: [
    { metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" } },
    { OR: [{ id: "conn-1", metadata: { path: ["googleAccountTokenTag"], equals: googleTokenTag("old-refresh") } }] },
  ],
};

describe("refreshGoogleToken: a refresh token Google returns", () => {
  it("is saved, and given to the account's other connections in the same transaction", async () => {
    h.txFindMany.mockResolvedValue([{ id: "conn-2", workspaceId: "ws-2", refreshToken: "old-2", metadata: withGoogleAccountId({}, "g-1", "old-2") as Prisma.JsonValue }]);
    google({ "old-refresh": ok({ refresh_token: "rotated-refresh", scope: ALL_SCOPES.join(" ") }) });
    await refreshGoogleToken(makeConnection());

    expect(h.transaction).toHaveBeenCalledTimes(1);
    // This row's own write is guarded by its account and its token's tag as read.
    expect(h.txUpdateMany.mock.calls[0][0]).toMatchObject({
      where: ownGuard,
      data: { accessToken: "fresh-access", refreshToken: "rotated-refresh" },
    });
    expect(h.txFindMany.mock.calls[0][0].where).toMatchObject({ id: { not: "conn-1" }, metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" } });
    expect(h.txUpdateMany.mock.calls[1][0]).toMatchObject({
      where: { AND: [{ metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" } }, { OR: [{ id: "conn-2" }] }] },
      data: { refreshToken: "rotated-refresh", accessToken: "fresh-access" },
    });
    // This row's own tag follows its new token (guarded the same way), so its id stays trusted.
    const retagged = h.txExecuteRaw.mock.calls.map((call) => call.slice(1));
    expect(retagged).toContainEqual(expect.arrayContaining([googleTokenTag("rotated-refresh"), "g-1", ["conn-1"], [googleTokenTag("old-refresh")]]));
  });

  it("this row was relinked to another Google account meanwhile: nothing written, nothing shared (superseded)", async () => {
    h.txFindMany.mockResolvedValue([{ id: "conn-2", workspaceId: "ws-2", refreshToken: "old-2", metadata: withGoogleAccountId({}, "g-1", "old-2") as Prisma.JsonValue }]);
    h.txUpdateMany.mockResolvedValueOnce({ count: 0 });
    google({ "old-refresh": ok({ refresh_token: "rotated-refresh", scope: ALL_SCOPES.join(" ") }) });
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "TOKEN_REFRESH_SUPERSEDED" });
    expect(h.txUpdateMany).toHaveBeenCalledTimes(1);
    expect(h.txFindMany).not.toHaveBeenCalled();
    expect(h.txExecuteRaw).not.toHaveBeenCalled();
  });
});

describe("refreshGoogleToken: invalid_grant while the same Google account has a newer token", () => {
  const sibling = (fields: Record<string, unknown> = {}) => {
    const refreshToken = (fields.refreshToken as string | undefined) ?? "newer-refresh";
    return { id: "conn-2", workspaceId: "ws-2", refreshToken, scopes: ALL_SCOPES, metadata: withGoogleAccountId({}, "g-1", refreshToken) as Prisma.JsonValue, ...fields };
  };

  // Red team 2026-12-24: customers are separate people. Another customer's
  // sign-in of the same Google account is never borrowed.
  it("never borrows the newer token of a workspace with no owner in common: flagged as before", async () => {
    const fetch = google({ "old-refresh": invalidGrant, "newer-refresh": ok() });
    h.findMany.mockResolvedValue([sibling()]);
    OWNERS["ws-2"] = ["stranger"];

    await expect(refreshGoogleToken(makeConnection())).rejects.toBeTruthy();

    expect(tokenRequests(fetch)).toEqual(["old-refresh"]);
    expect(h.memberFindMany).toHaveBeenCalledWith({
      where: { workspaceId: { in: ["ws-1", "ws-2"] }, role: "owner" },
      select: { workspaceId: true, userId: true },
    });
    expect(flagged()).toBe(true);
  });

  it("uses the other connection's newer token, saves it, and does not flag Reconnect", async () => {
    const fetch = google({ "old-refresh": invalidGrant, "newer-refresh": ok() });
    h.findMany.mockResolvedValue([sibling()]);

    const updated = await refreshGoogleToken(makeConnection());

    expect(tokenRequests(fetch)).toEqual(["old-refresh", "newer-refresh"]);
    expect(h.findMany.mock.calls[0][0].where).toMatchObject({
      id: { not: "conn-1" },
      needsReconnect: false,
      metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" },
    });
    expect(flagged()).toBe(false);
    expect(updated).toMatchObject({ accessToken: "fresh-access", refreshToken: "newer-refresh", needsReconnect: false });
    expect(h.update).not.toHaveBeenCalled();
    // Saved only while the row is still the one read under the lock.
    expect(h.txUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { id: "conn-1", updatedAt: READ_AT },
      data: { refreshToken: "newer-refresh", scopes: ALL_SCOPES, needsReconnect: false },
    });
    expect(h.txExecuteRaw.mock.calls.map((call) => call.slice(1))).toContainEqual(
      expect.arrayContaining([googleTokenTag("newer-refresh"), "g-1", ["conn-1"], [googleTokenTag("old-refresh")]]),
    );
  });

  it.each([
    ["tokeninfo refuses the token (400)", () => Response.json({ error: "invalid_token" }, { status: 400 })],
    ["tokeninfo answers without an account (200, no sub)", () => Response.json({ aud: "client" })],
  ])("%s: a definite 'no account' refuses the donor, and the connection is flagged as before", async (_label, tokeninfo) => {
    google({ "old-refresh": invalidGrant, "newer-refresh": ok() }, tokeninfo);
    h.findMany.mockResolvedValue([sibling()]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 400 });
    expect(h.txUpdateMany).not.toHaveBeenCalled();
    expect(flagged()).toBe(true);
  });

  it.each([
    ["tokeninfo busy (503)", () => new Response("{}", { status: 503 })],
    ["tokeninfo rate-limited (429)", () => new Response("{}", { status: 429 })],
  ])("%s: the donor is not used and nothing is flagged; a later refresh tries again", async (_label, tokeninfo) => {
    google({ "old-refresh": invalidGrant, "newer-refresh": ok() }, tokeninfo);
    h.findMany.mockResolvedValue([sibling()]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 });
    expect(h.txUpdateMany).not.toHaveBeenCalled();
    expect(flagged()).toBe(false);
  });

  it("tokeninfo gets no answer in time: not flagged either", async () => {
    const timeout = Object.assign(new Error("timed out"), { code: FETCH_TIMEOUT_CODE });
    google({ "old-refresh": invalidGrant, "newer-refresh": ok() }, () => {
      throw timeout;
    });
    h.findMany.mockResolvedValue([sibling()]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 });
    expect(flagged()).toBe(false);
  });

  it("the donor's token turns out to be another Google account (tokeninfo sub differs): not saved, flagged", async () => {
    const fetch = google({ "old-refresh": invalidGrant, "newer-refresh": ok() }, () => Response.json({ sub: "g-2" }));
    h.findMany.mockResolvedValue([sibling()]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED" });
    expect(tokenRequests(fetch)).toEqual(["old-refresh", "newer-refresh"]);
    expect(h.txUpdateMany).not.toHaveBeenCalled();
    expect(flagged()).toBe(true);
  });

  it("a donor whose id came back with a stale metadata write (tag doesn't match its token) is never used", async () => {
    const fetch = google({ "old-refresh": invalidGrant, "account-b-refresh": ok() });
    h.findMany.mockResolvedValue([{ ...sibling(), refreshToken: "account-b-refresh" }]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED" });
    expect(tokenRequests(fetch)).toEqual(["old-refresh"]);
    expect(flagged()).toBe(true);
  });

  it("this row's own id is stale (tag doesn't match its token): no recovery, flagged", async () => {
    const fetch = google({ "old-refresh": invalidGrant, "newer-refresh": ok() });
    h.findMany.mockResolvedValue([sibling()]);
    await expect(
      refreshGoogleToken(makeConnection({ metadata: withGoogleAccountId({}, "g-1", "an-older-refresh") as Prisma.JsonValue })),
    ).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED" });
    expect(h.findMany).not.toHaveBeenCalled();
    expect(tokenRequests(fetch)).toEqual(["old-refresh"]);
  });

  it("the donor's refresh gets no answer in time: rethrown, NOT flagged", async () => {
    const timeout = Object.assign(new Error("timed out"), { code: FETCH_TIMEOUT_CODE });
    google({ "old-refresh": invalidGrant, "newer-refresh": () => { throw timeout; } });
    h.findMany.mockResolvedValue([sibling()]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: FETCH_TIMEOUT_CODE });
    expect(flagged()).toBe(false);
  });

  it("the donor's refresh answers 503: rethrown with its status, NOT flagged", async () => {
    google({ "old-refresh": invalidGrant, "newer-refresh": () => Response.json({ error: "backend_error" }, { status: 503 }) });
    h.findMany.mockResolvedValue([sibling()]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED", status: 503 });
    expect(flagged()).toBe(false);
  });

  it("the step's time is spent before the donor's refresh: rethrown, NOT flagged", async () => {
    const fetch = google({ "old-refresh": invalidGrant, "newer-refresh": ok() });
    h.findMany.mockResolvedValue([sibling()]);
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValueOnce(now).mockReturnValue(now + 26_000);
    await expect(refreshGoogleToken(makeConnection(), { deadline: now + 30_000 })).rejects.toMatchObject({
      code: "PUBLISH_TIME_BUDGET_EXCEEDED",
    });
    spy.mockRestore();
    expect(tokenRequests(fetch)).toEqual(["old-refresh"]);
    expect(flagged()).toBe(false);
  });

  it("the other connection holds the same token: flagged as today, no second request", async () => {
    const fetch = google({ "old-refresh": invalidGrant });
    h.findMany.mockResolvedValue([sibling({ refreshToken: "old-refresh" })]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED" });
    expect(tokenRequests(fetch)).toEqual(["old-refresh"]);
    expect(flagged()).toBe(true);
  });

  it("the other connection's token doesn't cover this connection's needs: flagged as today", async () => {
    const fetch = google({ "old-refresh": invalidGrant, "newer-refresh": ok() });
    h.findMany.mockResolvedValue([sibling({ scopes: [...GOOGLE_BUSINESS_PROFILE_SCOPES] })]);
    await expect(refreshGoogleToken(makeConnection({ platform: "youtube", scopes: ALL_SCOPES }))).rejects.toMatchObject({
      code: "GOOGLE_TOKEN_REFRESH_FAILED",
    });
    expect(tokenRequests(fetch)).toEqual(["old-refresh"]);
    expect(flagged()).toBe(true);
  });

  it("the other connection's token is dead too (400 from the donor's refresh): this one is flagged, the other is left alone", async () => {
    google({ "old-refresh": invalidGrant, "newer-refresh": invalidGrant });
    h.findMany.mockResolvedValue([sibling()]);
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "GOOGLE_TOKEN_REFRESH_FAILED" });
    expect(h.update.mock.calls.map(([args]) => args.where)).toEqual([{ id: "conn-1" }]);
    expect(flagged()).toBe(true);
  });

  it("no Google account id yet: flagged as today, no search", async () => {
    google({ "old-refresh": invalidGrant });
    await expect(refreshGoogleToken(makeConnection({ metadata: { locationName: null } }))).rejects.toMatchObject({
      code: "GOOGLE_TOKEN_REFRESH_FAILED",
    });
    expect(h.findMany).not.toHaveBeenCalled();
    expect(flagged()).toBe(true);
  });

  it("the row changed meanwhile (a Reconnect, a relink): nothing written over it (superseded)", async () => {
    google({ "old-refresh": invalidGrant, "newer-refresh": ok() });
    h.findMany.mockResolvedValue([sibling()]);
    h.txUpdateMany.mockResolvedValue({ count: 0 });
    await expect(refreshGoogleToken(makeConnection())).rejects.toMatchObject({ code: "TOKEN_REFRESH_SUPERSEDED" });
    expect(h.txExecuteRaw).not.toHaveBeenCalled();
    expect(flagged()).toBe(false);
  });
});
