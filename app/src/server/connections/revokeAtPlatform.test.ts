import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: log }));
// The live connections the re-check right before each revoke sees, and the daily clear's UPDATE.
const db = vi.hoisted(() => ({ findFirst: vi.fn(), executeRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findFirst: db.findFirst }, $executeRaw: db.executeRaw } }));

import {
  REMOVED_YOUTUBE_LINKS_DAILY_LIMIT,
  clearRemovedYouTubeLinks,
  GOOGLE_REVOKE_URL,
  REVOKE_TIMEOUT_MS,
  TIKTOK_REVOKE_URL,
  connectionsBeingRemoved,
  revokeAtPlatform,
  revokesAfterRemoval,
  type RemovedConnection,
  type RevokeTarget,
} from "./revokeAtPlatform";

/**
 * R100-V: a Disconnect (and every other removal) revokes the token at the
 * platform, unless another live connection may hold the same grant (Google's
 * revoke ends every token of the project for that Google account; TikTok's
 * ends the app's access to that TikTok account).
 */

const OLD_REFRESH = "old-refresh-token-value";
const OLD_ACCESS = "old-access-token-value";

function removed(overrides: Partial<RemovedConnection> = {}): RemovedConnection {
  return {
    id: "conn-yt",
    platform: "youtube",
    userId: "user-1",
    workspaceId: "ws-1",
    accountIdentifier: "Surf Channel",
    metadata: { channelId: "UC-channel-1" },
    accessToken: OLD_ACCESS,
    refreshToken: OLD_REFRESH,
    ...overrides,
  } as RemovedConnection;
}

type Row = { id: string; platform: string; userId: string; workspaceId: string; accountIdentifier: string; metadata: Record<string, unknown> | null };

/** Evaluates the subset of a Prisma where clause the module uses, over live rows. */
function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return (value as Record<string, unknown>[]).some((w) => matches(row, w));
    if (key === "metadata") {
      const filter = value as { path: string[]; equals?: string; string_starts_with?: string };
      const found = row.metadata?.[filter.path[0]];
      if (typeof found !== "string") return false;
      if (filter.equals !== undefined) return found === filter.equals;
      if (filter.string_starts_with !== undefined) return found.startsWith(filter.string_starts_with);
      return false;
    }
    const actual = (row as Record<string, unknown>)[key];
    if (value && typeof value === "object" && "in" in (value as object)) return (value as { in: unknown[] }).in.includes(actual);
    return actual === value;
  });
}

/** A transaction client whose live connections are `rows` (the removed ones already gone). */
function liveTx(rows: Row[]) {
  return {
    socialConnection: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const hit = rows.find((row) => matches(row, where));
        return hit ? { id: hit.id } : null;
      }),
    },
  };
}

const row = (overrides: Partial<Row>): Row => ({
  id: "conn-other",
  platform: "google_business_profile",
  userId: "user-2",
  workspaceId: "ws-2",
  accountIdentifier: "google_business_profile",
  metadata: { locationName: "accounts/999/locations/1" },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("revokesAfterRemoval: when the grant may be shared", () => {
  it("YouTube with no other Google connection anywhere: revoked once, with the refresh token", async () => {
    const tx = liveTx([row({ platform: "tiktok", workspaceId: "ws-1", userId: "user-1", accountIdentifier: "open-1" })]);

    const targets = await revokesAfterRemoval(tx as never, [removed()]);

    expect(targets).toEqual([
      expect.objectContaining({ connectionId: "conn-yt", workspaceId: "ws-1", platform: "youtube", token: OLD_REFRESH }),
    ]);
  });

  it("Google with no refresh token stored: the access token is revoked", async () => {
    const targets = await revokesAfterRemoval(liveTx([]) as never, [removed({ refreshToken: null })]);

    expect(targets.map((t) => t.token)).toEqual([OLD_ACCESS]);
  });

  it("YouTube with a live Business Profile connection in the same workspace: skipped and logged with ids only", async () => {
    const tx = liveTx([row({ workspaceId: "ws-1" })]);

    const targets = await revokesAfterRemoval(tx as never, [removed()]);

    expect(targets).toEqual([]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("revoke skipped: grant may be shared"), {
      platform: "youtube",
      connectionId: "conn-yt",
      workspaceId: "ws-1",
    });
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(OLD_REFRESH);
  });

  it("YouTube when the same app user has a Google connection in another workspace: skipped", async () => {
    const tx = liveTx([row({ platform: "youtube", userId: "user-1", metadata: { channelId: "UC-other" } })]);

    expect(await revokesAfterRemoval(tx as never, [removed()])).toEqual([]);
  });

  it("YouTube when the same channel is connected in another workspace by someone else: skipped", async () => {
    const tx = liveTx([row({ platform: "youtube", metadata: { channelId: "UC-channel-1" } })]);

    expect(await revokesAfterRemoval(tx as never, [removed()])).toEqual([]);
  });

  it("a Business Profile connection elsewhere with another account and user: YouTube is still revoked", async () => {
    const tx = liveTx([row({})]);

    expect(await revokesAfterRemoval(tx as never, [removed()])).toHaveLength(1);
  });

  it("Business Profile when the same Business Profile account is connected elsewhere: skipped", async () => {
    const gbp = removed({
      id: "conn-gbp",
      platform: "google_business_profile",
      accountIdentifier: "google_business_profile",
      metadata: { locationName: "accounts/999/locations/7" },
    });

    expect(await revokesAfterRemoval(liveTx([row({})]) as never, [gbp])).toEqual([]);
    expect(
      await revokesAfterRemoval(liveTx([row({ metadata: { locationName: "accounts/9990/locations/7" } })]) as never, [gbp]),
    ).toHaveLength(1);
  });

  it("TikTok with the same TikTok account (open_id) connected in another workspace: skipped", async () => {
    const tiktok = removed({ id: "conn-tt", platform: "tiktok", accountIdentifier: "open-1", metadata: { username: "surf" }, refreshToken: "tt-refresh" });

    expect(await revokesAfterRemoval(liveTx([row({ platform: "tiktok", accountIdentifier: "open-1" })]) as never, [tiktok])).toEqual([]);
    expect(await revokesAfterRemoval(liveTx([row({ platform: "tiktok", accountIdentifier: "open-2", userId: "user-1", workspaceId: "ws-1" })]) as never, [tiktok])).toEqual([
      expect.objectContaining({ connectionId: "conn-tt", workspaceId: "ws-1", platform: "tiktok", token: OLD_ACCESS }),
    ]);
  });

  it("Meta, LinkedIn, Pinterest and X: nothing to revoke with the tokens kept", async () => {
    const tx = liveTx([]);
    const others = (["facebook_page", "instagram", "linkedin", "pinterest", "x"] as const).map((platform) =>
      removed({ id: `conn-${platform}`, platform }),
    );

    expect(await revokesAfterRemoval(tx as never, others)).toEqual([]);
    expect(tx.socialConnection.findFirst).not.toHaveBeenCalled();
  });
});

describe("connectionsBeingRemoved", () => {
  function readTx(rows: RemovedConnection[]) {
    return {
      socialConnection: { findMany: vi.fn(async () => rows) },
      $executeRaw: vi.fn(async () => 0),
    };
  }

  it("reads the connections the delete will remove, with their tokens", async () => {
    const tx = readTx([removed()]);

    const rows = await connectionsBeingRemoved(tx as never, { workspaceId: "ws-1", platform: "youtube" });

    expect(rows).toEqual([removed()]);
    expect(tx.socialConnection.findMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", platform: "youtube" },
      select: expect.objectContaining({ id: true, accessToken: true, refreshToken: true, userId: true, accountIdentifier: true, metadata: true }),
    });
  });

  it("a YouTube connection: its results lose the video id and link, and nothing else changes on them", async () => {
    const tx = readTx([removed()]);

    await connectionsBeingRemoved(tx as never, { workspaceId: "ws-1", platform: "youtube" });

    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join("?");
    expect(sql).toMatch(/UPDATE "PostJobResult" SET "externalPostId" = NULL, "externalPostUrl" = NULL WHERE/);
    expect(sql).toContain(`"platform" = 'youtube'`);
    // The status stays (still shown as published), and @updatedAt is not bumped (publish-health reads it).
    expect(sql).not.toMatch(/"status"\s*=/);
    expect(sql).not.toContain("updatedAt");
    expect(values).toEqual(expect.arrayContaining(["conn-yt", "ws-1"]));
  });

  it("other platforms: no result is changed", async () => {
    const tx = readTx([removed({ platform: "tiktok" }), removed({ platform: "google_business_profile" })]);

    await connectionsBeingRemoved(tx as never, { workspaceId: "ws-1" });

    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

describe("revokeAtPlatform", () => {
  let google: RevokeTarget;
  let tiktok: RevokeTarget;
  let fetchMock: ReturnType<typeof vi.fn>;
  /** The connections live when the revoke runs (after the commit). */
  let liveNow: Row[];

  beforeEach(async () => {
    [google, tiktok] = await revokesAfterRemoval(liveTx([]) as never, [
      removed(),
      removed({ id: "conn-tt", platform: "tiktok", accountIdentifier: "open-1", metadata: { username: "surf" } }),
    ]);
    liveNow = [];
    db.findFirst.mockReset().mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      const hit = liveNow.find((row) => matches(row, where));
      return hit ? { id: hit.id } : null;
    });
    fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("TIKTOK_CLIENT_KEY", "tt-client-key");
    vi.stubEnv("TIKTOK_CLIENT_SECRET", "tt-client-secret");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("Google: one form POST to Google's revoke endpoint with the token", async () => {
    await revokeAtPlatform([google]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(GOOGLE_REVOKE_URL);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ token: OLD_REFRESH });
  });

  it("TikTok: one form POST to TikTok's revoke endpoint with the app's key and secret and the access token", async () => {
    await revokeAtPlatform([tiktok]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TIKTOK_REVOKE_URL);
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      client_key: "tt-client-key",
      client_secret: "tt-client-secret",
      token: OLD_ACCESS,
    });
  });

  it("a refusal or a network failure never throws, and the log carries no token", async () => {
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 400 }));
    fetchMock.mockRejectedValueOnce(new Error("socket hang up"));

    await expect(revokeAtPlatform([google, tiktok])).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("revoke"), expect.objectContaining({ platform: "youtube", connectionId: "conn-yt", status: 400 }));
    const logged = JSON.stringify(log.warn.mock.calls);
    expect(logged).not.toContain(OLD_REFRESH);
    expect(logged).not.toContain(OLD_ACCESS);
    expect(logged).not.toContain("tt-client-secret");
  });

  it(
    "a platform that never answers is given up after the time limit",
    async () => {
      fetchMock.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
          }),
      );
      vi.useFakeTimers();
      try {
        const done = revokeAtPlatform([google]);
        await vi.advanceTimersByTimeAsync(REVOKE_TIMEOUT_MS + 10);
        await expect(done).resolves.toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
      expect(REVOKE_TIMEOUT_MS).toBe(5_000);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("revoke"), expect.objectContaining({ platform: "youtube", timedOut: true }));
    },
    5_000,
  );

  it("TikTok without the app's key set: no call, logged", async () => {
    vi.stubEnv("TIKTOK_CLIENT_KEY", "");

    await revokeAtPlatform([tiktok]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  // The lead's fix round: Switch account to the same account, saved before the revoke runs.
  it("a same-account switch saved before the revoke runs: no revoke, logged with ids only", async () => {
    liveNow = [row({ id: "conn-new", platform: "youtube", workspaceId: "ws-1", userId: "user-1", metadata: { channelId: "UC-channel-1" } })];

    await revokeAtPlatform([google]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("revoke skipped: grant may be shared"), {
      platform: "youtube",
      connectionId: "conn-yt",
      workspaceId: "ws-1",
    });
  });

  it("the same TikTok account connected again anywhere before the revoke runs: no revoke", async () => {
    liveNow = [row({ id: "conn-tt-2", platform: "tiktok", accountIdentifier: "open-1" })];

    await revokeAtPlatform([tiktok]);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("another account connected since, sharing nothing: the revoke still goes", async () => {
    liveNow = [row({ id: "conn-tt-2", platform: "tiktok", accountIdentifier: "open-2" })];

    await revokeAtPlatform([tiktok]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the re-check cannot be read: no revoke (it might be shared), logged", async () => {
    db.findFirst.mockRejectedValue(new Error("db down"));

    await expect(revokeAtPlatform([google])).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("nothing to revoke: no call", async () => {
    await revokeAtPlatform([]);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// The lead's fix round: a YouTube result whose connection is gone keeps no video
// id or link. The connection health sweep runs this once a day, bounded.
describe("clearRemovedYouTubeLinks", () => {
  beforeEach(() => {
    db.executeRaw.mockReset().mockResolvedValue(7);
  });

  it("clears the id and link of YouTube results with no connection, at most the daily limit, and says how many", async () => {
    await expect(clearRemovedYouTubeLinks()).resolves.toBe(7);

    expect(db.executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = db.executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join("?");
    expect(sql).toMatch(/^UPDATE "PostJobResult" SET "externalPostId" = NULL, "externalPostUrl" = NULL WHERE "id" IN \(SELECT "id" FROM "PostJobResult" WHERE/);
    // Only YouTube, only rows whose connection is gone (a live connection's rows are untouched).
    expect(sql).toContain(`"platform" = 'youtube'`);
    expect(sql).toContain(`"socialConnectionId" IS NULL`);
    expect(sql).toContain(`("externalPostId" IS NOT NULL OR "externalPostUrl" IS NOT NULL)`);
    // Bounded, and nothing else on the row changes (status, updatedAt).
    expect(sql).toContain("LIMIT ?");
    expect(values).toEqual([REMOVED_YOUTUBE_LINKS_DAILY_LIMIT]);
    expect(REMOVED_YOUTUBE_LINKS_DAILY_LIMIT).toBe(2_000);
    expect(sql).not.toMatch(/"status"\s*=/);
    expect(sql).not.toContain("updatedAt");
  });
});
