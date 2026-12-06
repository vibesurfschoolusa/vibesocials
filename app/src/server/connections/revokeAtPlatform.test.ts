import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: log }));
// The live connections the re-check right before each revoke sees, and the daily clear's UPDATE.
const db = vi.hoisted(() => ({ findFirst: vi.fn(), findMany: vi.fn(), executeRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: { socialConnection: { findFirst: db.findFirst, findMany: db.findMany }, $executeRaw: db.executeRaw },
}));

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
import { matchesConnectionWhere, type ConnectionRow } from "./connectionWhere.testkit";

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

type Row = ConnectionRow;
const matches = matchesConnectionWhere;

/** A transaction client whose live connections are `rows` (the removed ones already gone). */
function liveTx(rows: Row[]) {
  return {
    socialConnection: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const hit = rows.find((row) => matches(row, where));
        return hit ? { id: hit.id } : null;
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matches(row, where)).map((row) => ({ id: row.id, metadata: row.metadata })),
      ),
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

  // R115-G: connections of one Google account may hold the very same refresh token now.
  it("the same Google account (by its id) connected elsewhere by someone else, even through a link: skipped", async () => {
    const linkMade = removed({ metadata: { channelId: "UC-client", viaConnectLink: true, googleAccountId: "g-1" } });
    const sameAccount = row({ id: "conn-gbp-9", userId: "user-9", workspaceId: "ws-9", metadata: { locationName: "accounts/5/locations/5", googleAccountId: "g-1" } });

    expect(await revokesAfterRemoval(liveTx([sameAccount]) as never, [linkMade])).toEqual([]);
    expect(
      await revokesAfterRemoval(liveTx([{ ...sameAccount, metadata: { locationName: "accounts/5/locations/5", googleAccountId: "g-2" } }]) as never, [linkMade]),
    ).toHaveLength(1);
  });

  it("the same Google account connected since the commit: the look right before the call skips the revoke", async () => {
    const [target] = await revokesAfterRemoval(liveTx([]) as never, [removed({ metadata: { channelId: "UC-x", googleAccountId: "g-1" } })]);
    const later = row({ id: "conn-new", platform: "google_business_profile", userId: "user-9", workspaceId: "ws-9", metadata: { googleAccountId: "g-1" } });
    expect(matches(later, target.sharedWhere as Record<string, unknown>)).toBe(true);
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
  const META: Omit<RemovedConnection, "accessToken" | "refreshToken"> = {
    id: "conn-yt",
    platform: "youtube",
    userId: "user-1",
    workspaceId: "ws-1",
    accountIdentifier: "Surf Channel",
    metadata: { channelId: "UC-channel-1" },
  };
  function readTx(rows: Omit<RemovedConnection, "accessToken" | "refreshToken">[], tokens: Record<string, () => unknown> = {}) {
    return {
      socialConnection: {
        findMany: vi.fn(async () => rows),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          (tokens[where.id] ?? (() => ({ accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH })))(),
        ),
      },
      $executeRaw: vi.fn(async () => 0),
    };
  }

  it("reads the connections the delete will remove, each revocable one's tokens on their own", async () => {
    const tx = readTx([META]);

    const rows = await connectionsBeingRemoved(tx as never, { workspaceId: "ws-1", platform: "youtube" });

    expect(rows).toEqual([removed()]);
    expect(tx.socialConnection.findMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", platform: "youtube" },
      select: { id: true, platform: true, userId: true, workspaceId: true, accountIdentifier: true, metadata: true },
    });
    expect(tx.socialConnection.findUnique).toHaveBeenCalledWith({
      where: { id: "conn-yt" },
      select: { accessToken: true, refreshToken: true },
    });
  });

  // Reviewer fix round 2: a token that cannot be opened never blocks the removal.
  it("a token that cannot be opened: that row's revoke is dropped (logged with ids only), the others are read", async () => {
    const tiktok = { ...META, id: "conn-tt", platform: "tiktok" as const, accountIdentifier: "open-1" };
    const tx = readTx([META, tiktok], {
      "conn-yt": () => {
        throw new Error("Sealed secret is truncated or corrupt");
      },
    });

    const rows = await connectionsBeingRemoved(tx as never, { workspaceId: "ws-1" });

    expect(rows.map((r) => [r.id, r.accessToken, r.refreshToken])).toEqual([
      ["conn-yt", null, null],
      ["conn-tt", OLD_ACCESS, OLD_REFRESH],
    ]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("could not be opened"), {
      platform: "youtube",
      connectionId: "conn-yt",
      workspaceId: "ws-1",
    });
    const targets = await revokesAfterRemoval(liveTx([]) as never, rows);
    expect(targets.map((t) => t.connectionId)).toEqual(["conn-tt"]);
  });

  it("platforms with no revoke: no token is read", async () => {
    const tx = readTx([{ ...META, platform: "facebook_page" }, { ...META, platform: "x" }]);

    await connectionsBeingRemoved(tx as never, { workspaceId: "ws-1" });

    expect(tx.socialConnection.findUnique).not.toHaveBeenCalled();
  });

  it("a YouTube connection: its results lose the video id and link, and nothing else changes on them", async () => {
    const tx = readTx([META]);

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
    const tx = readTx([{ ...META, platform: "tiktok" }, { ...META, platform: "google_business_profile" }]);

    await connectionsBeingRemoved(tx as never, { workspaceId: "ws-1" });

    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

// Reviewer fix round 2: account deletion decides before the handover, so the
// rows being removed are still there and must never count as sharing, and the
// connections handed over to an heir count as the same person's.
describe("revokesAfterRemoval: decided before the delete", () => {
  it("the rows being removed never count as sharing their own grant", async () => {
    const yt = removed();
    const gbp = removed({ id: "conn-gbp", platform: "google_business_profile", metadata: { locationName: "accounts/1/locations/2" } });
    const stillThere = [yt, gbp].map((r) => row({ id: r.id, platform: r.platform, userId: r.userId, workspaceId: r.workspaceId, metadata: r.metadata as Record<string, unknown> }));

    const targets = await revokesAfterRemoval(liveTx(stillThere) as never, [yt, gbp]);

    expect(targets.map((t) => t.connectionId)).toEqual(["conn-yt", "conn-gbp"]);
  });

  it("a Google connection handed over from this person counts as sharing, also in the re-check after the commit", async () => {
    // Before the handover: still in the leaver's name, so the decision skips.
    const handedOver = row({ id: "conn-w2-gbp", userId: "user-1", workspaceId: "ws-2" });
    expect(await revokesAfterRemoval(liveTx([handedOver]) as never, [removed()], { sameAccountIds: ["conn-w2-gbp"] })).toEqual([]);

    // Were it decided with nothing live then, the re-check still finds it under the heir's name.
    const [target] = await revokesAfterRemoval(liveTx([]) as never, [removed()], { sameAccountIds: ["conn-w2-gbp"] });
    const afterHandover = { ...handedOver, userId: "heir-1" };
    db.findFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      matches(afterHandover, where) ? { id: afterHandover.id } : null,
    );
    db.findMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      matches(afterHandover, where) ? [{ id: afterHandover.id, metadata: afterHandover.metadata }] : [],
    );
    const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await revokeAtPlatform([target]);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a handed-over TikTok connection of another TikTok account does not stop a TikTok revoke", async () => {
    const tiktok = removed({ id: "conn-tt", platform: "tiktok", accountIdentifier: "open-1" });
    const [target] = await revokesAfterRemoval(liveTx([]) as never, [tiktok], { sameAccountIds: ["conn-w2-tt"] });

    expect(matches(row({ id: "conn-w2-tt", platform: "tiktok", accountIdentifier: "open-2", userId: "heir-1" }), target.sharedWhere as Record<string, unknown>)).toBe(false);
  });
});

// R101: a connection made through a client's connect link is saved in the
// link creator's name, but the Google account signed in to is the client's. The
// same-person rule holds only between connections no link made; the workspace
// and same-account rules still hold for every connection.
describe("revokesAfterRemoval: connections made through a connect link", () => {
  const ownerYouTube = row({ id: "conn-own-yt", platform: "youtube", userId: "user-1", workspaceId: "ws-own", metadata: { channelId: "UC-own" } });
  const clientYouTube = (metadata: Record<string, unknown>) =>
    removed({ id: "conn-client-yt", workspaceId: "ws-client", metadata: { channelId: "UC-client", ...metadata } });

  it("a client's YouTube made through the link, the owner with their own YouTube elsewhere: revoked", async () => {
    const targets = await revokesAfterRemoval(liveTx([ownerYouTube]) as never, [clientYouTube({ viaConnectLink: true })]);

    expect(targets).toEqual([expect.objectContaining({ connectionId: "conn-client-yt", platform: "youtube", token: OLD_REFRESH })]);
  });

  it("the same, in the look again right before the call: the owner's own YouTube does not stop it", async () => {
    const [target] = await revokesAfterRemoval(liveTx([]) as never, [clientYouTube({ viaConnectLink: true })]);
    db.findFirst.mockReset().mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      matches(ownerYouTube, where) ? { id: ownerYouTube.id } : null,
    );
    db.findMany.mockReset().mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      matches(ownerYouTube, where) ? [{ id: ownerYouTube.id, metadata: ownerYouTube.metadata }] : [],
    );
    const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await revokeAtPlatform([target]);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the owner's own YouTube, with only clients' connections made through links under their name: revoked", async () => {
    const clientElsewhere = row({ id: "conn-client-gbp", userId: "user-1", workspaceId: "ws-client", metadata: { locationName: "accounts/5/locations/6", viaConnectLink: true } });

    const targets = await revokesAfterRemoval(liveTx([clientElsewhere]) as never, [removed({ workspaceId: "ws-own" })]);

    expect(targets.map((t) => t.connectionId)).toEqual(["conn-yt"]);
  });

  it("two connections the same person made themselves, in different workspaces: skipped as before", async () => {
    const targets = await revokesAfterRemoval(liveTx([ownerYouTube]) as never, [removed({ workspaceId: "ws-other" })]);

    expect(targets).toEqual([]);
  });

  it("a connection saved before the mark existed (no key), the owner with their own YouTube elsewhere: skipped as before", async () => {
    const targets = await revokesAfterRemoval(liveTx([ownerYouTube]) as never, [clientYouTube({})]);

    expect(targets).toEqual([]);
  });

  it("made through the link, with another Google connection in the same workspace: skipped", async () => {
    const sameWorkspace = row({ id: "conn-client-gbp", userId: "user-1", workspaceId: "ws-client", metadata: { locationName: "accounts/5/locations/6", viaConnectLink: true } });

    expect(await revokesAfterRemoval(liveTx([sameWorkspace]) as never, [clientYouTube({ viaConnectLink: true })])).toEqual([]);
  });

  // R101 fix round: two clients of one agency person, each through a link, in different workspaces.
  it("two clients' YouTube made through the same person's links in different workspaces: the removed one is revoked", async () => {
    const otherClient = row({ id: "conn-client2-yt", platform: "youtube", userId: "user-1", workspaceId: "ws-client-2", metadata: { channelId: "UC-client-2", viaConnectLink: true } });

    const targets = await revokesAfterRemoval(liveTx([otherClient]) as never, [clientYouTube({ viaConnectLink: true })]);

    expect(targets.map((t) => t.connectionId)).toEqual(["conn-client-yt"]);
  });

  it("two clients' YouTube made through the same person's links, of the same channel: skipped", async () => {
    const sameChannel = row({ id: "conn-client2-yt", platform: "youtube", userId: "user-1", workspaceId: "ws-client-2", metadata: { channelId: "UC-client", viaConnectLink: true } });

    expect(await revokesAfterRemoval(liveTx([sameChannel]) as never, [clientYouTube({ viaConnectLink: true })])).toEqual([]);
  });

  it("made through the link, with the same channel connected elsewhere: skipped", async () => {
    const sameChannel = row({ id: "conn-yt-2", platform: "youtube", userId: "user-9", workspaceId: "ws-9", metadata: { channelId: "UC-client" } });

    expect(await revokesAfterRemoval(liveTx([sameChannel]) as never, [clientYouTube({ viaConnectLink: true })])).toEqual([]);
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
    db.findMany.mockReset().mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      liveNow.filter((row) => matches(row, where)).map((row) => ({ id: row.id, metadata: row.metadata })),
    );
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
    // By address, not by call order: the two revokes run side by side.
    fetchMock.mockImplementation(async (url: string) => {
      if (url === GOOGLE_REVOKE_URL) return new Response("{}", { status: 400 });
      throw new Error("socket hang up");
    });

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
