import type { Platform, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  findUnique: vi.fn(),
  create: vi.fn(),
  updateMany: vi.fn(),
  txCreate: vi.fn(),
  txUpdateMany: vi.fn(),
  txFindMany: vi.fn(),
  txExecuteRaw: vi.fn(),
  transaction: vi.fn(),
  memberFindMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { findUnique: h.findUnique, create: h.create, updateMany: h.updateMany },
    $transaction: h.transaction,
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { GOOGLE_BUSINESS_PROFILE_SCOPES, YOUTUBE_SCOPES } from "@/lib/oauthScopes";
import {
  GOOGLE_ACCOUNT_ID_KEY,
  GOOGLE_ACCOUNT_TAG_KEY,
  googleRowsStillWhere,
  googleTokenTag,
  withGoogleAccountId,
} from "@/server/platforms/googleAccount";

import { saveSocialConnection, VIA_CONNECT_LINK_KEY } from "./saveConnection";

/**
 * R115-G: a Google sign-in's new refresh token is saved on its own connection
 * and, in the same transaction, on every other connection of the same Google
 * account whose needs it covers, so Google's 100-token limit never ends a live one.
 */

const READ_AT = new Date("2026-12-05T10:00:00.000Z");
const GBP_SCOPES = [...GOOGLE_BUSINESS_PROFILE_SCOPES];
const ALL_SCOPES = [...YOUTUBE_SCOPES, ...GOOGLE_BUSINESS_PROFILE_SCOPES];
const EXPIRES = new Date("2026-12-05T11:00:00.000Z");

function saveGoogle(
  platform: Platform,
  opts: { googleAccountId: string | null; scopes?: string[]; refreshToken?: string | null; viaConnectLink?: boolean; workspaceId?: string },
) {
  const metadata = (platform === "youtube" ? { channelId: "chan-1" } : { locationName: null }) as Prisma.InputJsonValue;
  const tokens = {
    accessToken: "new-access",
    refreshToken: opts.refreshToken === undefined ? "new-refresh" : opts.refreshToken,
    expiresAt: EXPIRES,
    accountIdentifier: platform === "youtube" ? "My Channel" : "google_business_profile",
    scopes: opts.scopes ?? GBP_SCOPES,
  };
  return saveSocialConnection({
    userId: "user-1",
    workspaceId: opts.workspaceId ?? "ws-2",
    viaConnectLink: opts.viaConnectLink,
    platform,
    signedInName: null,
    googleAccountId: opts.googleAccountId,
    create: { ...tokens, metadata },
    update: platform === "youtube" ? { ...tokens, metadata } : tokens,
  });
}

const NEW_TAG = googleTokenTag("new-refresh");

/** The account's other connections the share looked for. */
function sharedWith() {
  return h.txFindMany.mock.calls.map(([args]) => args as { where: Record<string, unknown> });
}

/** The token writes the share made (guarded by account and tag, never the saved row's own write or the flag clearing). */
function tokenWrites() {
  return h.txUpdateMany.mock.calls
    .map(([args]) => args as { where: Record<string, unknown>; data: Record<string, unknown> })
    .filter((args) => "AND" in args.where && !("needsReconnect" in args.where));
}

/** The share's guard: still account g-1, and still the first connection's token as read. */
const FIRST_STILL = googleRowsStillWhere("g-1", [{ id: "conn-first", tag: googleTokenTag("old-refresh") }]);

/** Owners by workspace for the Google share's same-owner check; a workspace not listed is owned by user-1. */
const OWNERS: Record<string, string[]> = {};
function ownerRows({ where }: { where: { workspaceId: { in: string[] } } }) {
  return where.workspaceId.in.flatMap((workspaceId) => (OWNERS[workspaceId] ?? ["user-1"]).map((userId) => ({ workspaceId, userId })));
}

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  for (const key of Object.keys(OWNERS)) delete OWNERS[key];
  h.memberFindMany.mockImplementation(async (args: Parameters<typeof ownerRows>[0]) => ownerRows(args));
  h.create.mockResolvedValue({ id: "conn-new" });
  h.updateMany.mockResolvedValue({ count: 1 });
  h.txCreate.mockResolvedValue({ id: "conn-new" });
  h.txUpdateMany.mockResolvedValue({ count: 1 });
  // The first workspace's connection of the same Google account, labelled for its own token.
  h.txFindMany.mockResolvedValue([{ id: "conn-first", workspaceId: "ws-first", refreshToken: "old-refresh", metadata: withGoogleAccountId({}, "g-1", "old-refresh") }]);
  h.txExecuteRaw.mockResolvedValue(1);
  h.transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
    work({
      socialConnection: { create: h.txCreate, updateMany: h.txUpdateMany, findMany: h.txFindMany },
      workspaceMember: { findMany: h.memberFindMany },
      $executeRaw: h.txExecuteRaw,
    }),
  );
});

describe("saveSocialConnection: one Google account, one live refresh token", () => {
  it("a second workspace's Business Profile by the same Google account: saved with the account id, and the first one gets the new token in the same transaction", async () => {
    h.findUnique.mockResolvedValue(null);
    await expect(saveGoogle("google_business_profile", { googleAccountId: "g-1" })).resolves.toEqual({ ok: true });

    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.txCreate).toHaveBeenCalledTimes(1);
    expect(h.txCreate.mock.calls[0][0].data.metadata).toEqual({ locationName: null, [GOOGLE_ACCOUNT_ID_KEY]: "g-1", [GOOGLE_ACCOUNT_TAG_KEY]: NEW_TAG });
    expect(sharedWith()[0].where).toEqual({
      id: { not: "conn-new" },
      platform: { in: ["google_business_profile"] },
      metadata: { path: [GOOGLE_ACCOUNT_ID_KEY], equals: "g-1" },
    });
    expect(tokenWrites()).toEqual([
      {
        where: FIRST_STILL,
        data: { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: EXPIRES, scopes: GBP_SCOPES },
      },
    ]);
  });

  it("a sign-in whose token also covers YouTube gives it to the account's YouTube connections too", async () => {
    h.findUnique.mockResolvedValue(null);
    await saveGoogle("google_business_profile", { googleAccountId: "g-1", scopes: ALL_SCOPES });
    expect(sharedWith()[0].where.platform).toEqual({ in: ["youtube", "google_business_profile"] });
  });

  it("a Reconnect of an existing Business Profile keeps its metadata, adds the account id, and shares in the same transaction", async () => {
    h.findUnique.mockResolvedValue({
      id: "conn-1",
      updatedAt: READ_AT,
      platform: "google_business_profile",
      accountIdentifier: "google_business_profile",
      metadata: { locationName: null, locationTitle: null },
      needsReconnect: true,
      refreshExpiresAt: null,
    });
    await expect(saveGoogle("google_business_profile", { googleAccountId: "g-1" })).resolves.toEqual({ ok: true });

    expect(h.updateMany).not.toHaveBeenCalled();
    const [saved, ...rest] = h.txUpdateMany.mock.calls.map(([args]) => args);
    expect(saved.where).toEqual({ id: "conn-1", updatedAt: READ_AT });
    expect(saved.data.metadata).toEqual({ locationName: null, locationTitle: null, [GOOGLE_ACCOUNT_ID_KEY]: "g-1", [GOOGLE_ACCOUNT_TAG_KEY]: NEW_TAG });
    expect(rest[0].where).toEqual(FIRST_STILL);
    expect(sharedWith()[0].where.id).toEqual({ not: "conn-1" });
  });

  it("a row changed meanwhile is not shared from: the transaction writes nothing else and the save reads again", async () => {
    h.findUnique
      .mockResolvedValueOnce({ id: "conn-1", updatedAt: READ_AT, platform: "youtube", accountIdentifier: "My Channel", metadata: { channelId: "chan-1" }, needsReconnect: false, refreshExpiresAt: null })
      .mockResolvedValueOnce({ id: "conn-1", updatedAt: new Date(), platform: "youtube", accountIdentifier: "My Channel", metadata: { channelId: "chan-1" }, needsReconnect: false, refreshExpiresAt: null });
    h.txUpdateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    await expect(saveGoogle("youtube", { googleAccountId: "g-1", scopes: ALL_SCOPES })).resolves.toEqual({ ok: true });
    // 1st: refused save (no share); 2nd: save; then the share.
    expect(sharedWith()).toHaveLength(1);
    expect(tokenWrites()).toHaveLength(1);
  });

  it("a connect link's sign-in (link-made) shares the same way and keeps its mark", async () => {
    h.findUnique.mockResolvedValue(null);
    await saveGoogle("youtube", { googleAccountId: "g-1", scopes: ALL_SCOPES, viaConnectLink: true });
    expect(h.txCreate.mock.calls[0][0].data.metadata).toEqual({
      channelId: "chan-1",
      [GOOGLE_ACCOUNT_ID_KEY]: "g-1",
      [GOOGLE_ACCOUNT_TAG_KEY]: NEW_TAG,
      [VIA_CONNECT_LINK_KEY]: true,
    });
    expect(sharedWith()).toHaveLength(1);
  });

  it("tokeninfo failed (account unknown): the save still succeeds, shares with nobody, and drops an old account id", async () => {
    h.findUnique.mockResolvedValue({
      id: "conn-1",
      updatedAt: READ_AT,
      platform: "google_business_profile",
      accountIdentifier: "google_business_profile",
      metadata: { locationName: null, [GOOGLE_ACCOUNT_ID_KEY]: "g-old", [GOOGLE_ACCOUNT_TAG_KEY]: "0123456789abcdef" },
      needsReconnect: false,
      refreshExpiresAt: null,
    });
    await expect(saveGoogle("google_business_profile", { googleAccountId: null })).resolves.toEqual({ ok: true });
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.updateMany).toHaveBeenCalledTimes(1);
    expect(h.updateMany.mock.calls[0][0].data.metadata).toEqual({ locationName: null });
  });

  it("no refresh token in Google's answer: nothing to share", async () => {
    h.findUnique.mockResolvedValue(null);
    await saveGoogle("google_business_profile", { googleAccountId: "g-1", refreshToken: null });
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.create.mock.calls[0][0].data.metadata).toEqual({ locationName: null, [GOOGLE_ACCOUNT_ID_KEY]: "g-1" });
  });
});
