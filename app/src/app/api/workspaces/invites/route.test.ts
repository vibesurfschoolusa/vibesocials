import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// workspaces/active/route.test.ts). route.ts imports `@/lib/db`,
// `@/lib/workspace` (the shared `requireOwnerContext` owner gate — review
// fix round 1, Minor 1; its 401/403 mapping is unit-tested in
// src/lib/workspace.test.ts), and `@/lib/inviteToken` at module scope, so
// all three must be mocked before route.ts is imported below.
// `INVITE_TTL_MS` is kept REAL via importActual (route.ts does arithmetic
// against the real value).
const {
  findFirstMock,
  updateManyMock,
  createMock,
  transactionMock,
  executeRawMock,
  requireOwnerContextMock,
  generateInviteTokenMock,
  memberCountMock,
  rateCounts,
} = vi.hoisted(() => ({
  // An in-memory checkRateLimit: uses per person and route, as the real fixed window counts them.
  rateCounts: new Map<string, number>(),
  memberCountMock: vi.fn(),
  findFirstMock: vi.fn(),
  updateManyMock: vi.fn(),
  createMock: vi.fn(),
  transactionMock: vi.fn(),
  executeRawMock: vi.fn(),
  requireOwnerContextMock: vi.fn(),
  generateInviteTokenMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceInvite: {
      findFirst: findFirstMock,
      updateMany: updateManyMock,
      create: createMock,
    },
    workspaceMember: { count: memberCountMock },
    $transaction: transactionMock,
  },
}));

// Red team 2026-12-24: the confirmed-email gate reads the workspace's
// unconfirmed rule; a fresh account's workspace is one the free limits count.
vi.mock("@/app/api/upload/uploadBudget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/upload/uploadBudget")>()),
  unconfirmedRuleFor: vi.fn(async () => ({ counted: true, confirmedOwner: false })),
}));
vi.mock("@/lib/rateLimit", () => ({
  checkRateLimit: vi.fn(async ({ userId, route, limit }: { userId: string; route: string; limit: number }) => {
    const key = `${userId}:${route}`;
    const used = (rateCounts.get(key) ?? 0) + 1;
    rateCounts.set(key, used);
    return used > limit ? { allowed: false, retryAfterSeconds: 1800 } : { allowed: true };
  }),
}));

vi.mock("@/lib/workspace", () => ({
  requireOwnerContext: requireOwnerContextMock,
}));

vi.mock("@/lib/inviteToken", async () => {
  const actual = await vi.importActual<typeof import("@/lib/inviteToken")>("@/lib/inviteToken");
  return {
    ...actual,
    generateInviteToken: generateInviteTokenMock,
  };
});

import { NextResponse } from "next/server";

import { INVITE_TTL_MS } from "@/lib/inviteToken";
import {
  MISSING_WORKSPACE_ID_CODE,
  WORKSPACE_CHANGED_CODE,
  WORKSPACE_CHANGED_SAVE_MESSAGE,
} from "@/lib/workspaceChanged";
import { tooManyTriesSentence } from "@/lib/tooManyTries";
import { DELETE, GET, INVITES_LIMIT_REASON, POST } from "./route";

/** R32: a read from a page drawn for `workspaceId` (the mock's own by default; null sends none). */
function req(workspaceId: string | null = "ws-1", query = ""): Request {
  const address = new URL(`http://localhost/api/workspaces/invites${query}`);
  if (workspaceId !== null) address.searchParams.set("workspaceId", workspaceId);
  return new Request(address);
}

const OWNER_CONTEXT = {
  user: { id: "user-1", sessionVersion: 0, email: "owner@example.com", name: "Owner", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") },
  workspace: { id: "ws-1", name: "Acme", companyWebsite: null, defaultHashtags: null },
  role: "owner" as const,
  memberCount: 2,
};

// What the (mocked) shared owner gate resolves for the two error cases —
// the routes return these as-is.
const unauthorizedResponse = () =>
  NextResponse.json({ error: "Unauthorized" }, { status: 401 });
const forbiddenResponse = () =>
  NextResponse.json({ error: "Your role or workspace changed. Reload the page." }, { status: 403 });

/** The Team card sends the workspace its page was rendered for (F3). */
function inviteRequest(method: "POST" | "DELETE", body: unknown = { workspaceId: "ws-1" }): Request {
  return new Request("http://localhost/api/workspaces/invites", {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === null ? undefined : JSON.stringify(body),
  });
}

function makeInviteRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "invite-1",
    workspaceId: "ws-1",
    tokenHash: "existing-hash",
    createdById: "user-1",
    expiresAt: new Date("2026-07-19T00:00:00Z"),
    revokedAt: null,
    usedCount: 0,
    createdAt: new Date("2026-07-12T00:00:00Z"),
    ...overrides,
  };
}

beforeEach(() => {
  rateCounts.clear();
  findFirstMock.mockReset();
  updateManyMock.mockReset();
  createMock.mockReset();
  transactionMock.mockReset();
  executeRawMock.mockReset();
  requireOwnerContextMock.mockReset();
  generateInviteTokenMock.mockReset();
  memberCountMock.mockReset();
  memberCountMock.mockResolvedValue(1);

  requireOwnerContextMock.mockResolvedValue(OWNER_CONTEXT);
  generateInviteTokenMock.mockReturnValue({ raw: "RAW_TOKEN_VALUE", hash: "hashed-token-value" });

  // Default transaction implementation: invoke the callback with a `tx`
  // whose methods are the same spies the tests assert against (mirrors
  // workspace.test.ts / media/[id]/route.test.ts). `$executeRaw` receives
  // the per-workspace pg_advisory_xact_lock POST takes (review fix round 1
  // — single-active-invite race).
  transactionMock.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback({
      $executeRaw: executeRawMock,
      // The caller, read again in the transaction (lib/currentAuthority.ts; refusals in staleAuthority.test.ts).
      $queryRaw: async () => [{ sessionVersion: 0, role: "owner" }],
      workspaceInvite: { findFirst: findFirstMock, updateMany: updateManyMock, create: createMock },
      workspaceMember: { count: memberCountMock },
    }),
  );

  delete process.env.NEXTAUTH_URL;
});

// R32 lead follow-up: a page drawn for another workspace (another tab
// switched) gets the switch sentence; a page that sent no id, the reload one.
describe("GET /api/workspaces/invites - the page's workspace", () => {
  it("409s another workspace's id and reads nothing", async () => {
    const res = await GET(req("ws-2"));
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: WORKSPACE_CHANGED_SAVE_MESSAGE, code: WORKSPACE_CHANGED_CODE });
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("400s a page that sent no id and reads nothing", async () => {
    const res = await GET(req(null));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(MISSING_WORKSPACE_ID_CODE);
    expect(findFirstMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/workspaces/invites", () => {
  // The invite rows below are made on 2026-07-12 and expire on 2026-07-19.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-13T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 401 when unauthenticated", async () => {
    requireOwnerContextMock.mockResolvedValue(unauthorizedResponse());

    const response = await GET(req());

    expect(response.status).toBe(401);
    expect(findFirstMock).not.toHaveBeenCalled();
  });

  it("returns 403 for a member", async () => {
    requireOwnerContextMock.mockResolvedValue(forbiddenResponse());

    const response = await GET(req());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Your role or workspace changed. Reload the page.",
    });
  });

  it("returns { invite: null } when there is no active invite", async () => {
    findFirstMock.mockResolvedValue(null);

    const response = await GET(req());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ invite: null });
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", revokedAt: null },
      orderBy: { createdAt: "desc" },
    });
  });

  it("returns active invite metadata WITHOUT the raw token or tokenHash (url is always null)", async () => {
    findFirstMock.mockResolvedValue(makeInviteRow());

    const response = await GET(req());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      invite: {
        // R78-E: the id Revoke sends back, so only this link is revoked.
        id: "invite-1",
        url: null,
        expiresAt: "2026-07-19T00:00:00.000Z",
        createdAt: "2026-07-12T00:00:00.000Z",
      },
    });
    expect(JSON.stringify(body)).not.toContain("hash");
    // R10-client-journey L3: the same maker rule as Join.
    expect(memberCountMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-1", role: "owner" },
    });
  });

  // R10-client-journey L3: the card offers Create instead of a link that no longer works.
  it("an expired link: { invite: null }, so the card offers Create", async () => {
    findFirstMock.mockResolvedValue(makeInviteRow());
    vi.setSystemTime(new Date("2026-07-19T00:00:00Z"));

    await expect((await GET(req())).json()).resolves.toEqual({ invite: null });
  });

  it("a link whose maker is no longer an owner (demoted before #151, or deleted): { invite: null }", async () => {
    findFirstMock.mockResolvedValue(makeInviteRow({ createdById: "user-old" }));
    memberCountMock.mockResolvedValue(0);

    await expect((await GET(req())).json()).resolves.toEqual({ invite: null });
    expect(memberCountMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-old", role: "owner" },
    });
  });
});

describe("POST /api/workspaces/invites", () => {
  it("returns 401 when unauthenticated", async () => {
    requireOwnerContextMock.mockResolvedValue(unauthorizedResponse());

    const response = await POST(inviteRequest("POST"));

    expect(response.status).toBe(401);
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("returns 403 for a member", async () => {
    requireOwnerContextMock.mockResolvedValue(forbiddenResponse());

    const response = await POST(inviteRequest("POST"));

    expect(response.status).toBe(403);
    expect(transactionMock).not.toHaveBeenCalled();
  });

  // Red team 2026-12-24: anyone can register an address they don't own and
  // sign in unconfirmed, so an invite (a way to plant a second owner before the
  // real person recovers the account) waits for the email to be confirmed.
  it("refuses an owner whose email is not confirmed, making no invite", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    requireOwnerContextMock.mockResolvedValue({ ...OWNER_CONTEXT, user: { ...OWNER_CONTEXT.user, emailVerifiedAt: null } });

    const response = await POST(inviteRequest("POST"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Confirm your email address to make an invite link. If the confirmation email is gone, use Resend email in the banner at the top of the page.",
      code: "EMAIL_UNCONFIRMED",
    });
    expect(transactionMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it("revokes prior active invites for this workspace before creating the new one (single-active policy)", async () => {
    createMock.mockResolvedValue(
      makeInviteRow({ tokenHash: "hashed-token-value", expiresAt: new Date(Date.now() + INVITE_TTL_MS) }),
    );

    await POST(inviteRequest("POST"));

    expect(updateManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(createMock).toHaveBeenCalledWith({
      data: {
        workspaceId: "ws-1",
        tokenHash: "hashed-token-value",
        createdById: "user-1",
        expiresAt: expect.any(Date),
      },
    });
    // Revoke-then-create happens inside one transaction.
    expect(transactionMock).toHaveBeenCalledTimes(1);
    const revokeOrder = updateManyMock.mock.invocationCallOrder[0];
    const createOrder = createMock.mock.invocationCallOrder[0];
    expect(revokeOrder).toBeLessThan(createOrder);
  });

  it("takes a per-workspace advisory lock BEFORE revoke-then-create (review fix round 1 — two concurrent POSTs can't both leave an active invite)", async () => {
    createMock.mockResolvedValue(makeInviteRow());

    await POST(inviteRequest("POST"));

    // The ws-owners lock first (the caller is still an owner), then the invites' own.
    expect(executeRawMock).toHaveBeenCalledTimes(2);
    // $executeRaw is a tagged-template call: (TemplateStringsArray, ...values).
    // The SQL must be the xact-scoped advisory lock, keyed per workspace —
    // same pattern as ensurePersonalWorkspace in src/lib/workspace.ts.
    const [strings, lockKey] = executeRawMock.mock.calls[1] as [readonly string[], string];
    expect(strings.join("?")).toContain("pg_advisory_xact_lock(hashtext(");
    expect(lockKey).toBe("ws-invite:ws-1");
    // Order: lock -> revoke -> create, all inside the one transaction.
    const lockOrder = executeRawMock.mock.invocationCallOrder[1];
    expect(lockOrder).toBeLessThan(updateManyMock.mock.invocationCallOrder[0]);
    expect(updateManyMock.mock.invocationCallOrder[0]).toBeLessThan(
      createMock.mock.invocationCallOrder[0],
    );
  });

  it("sets expiresAt to now + INVITE_TTL_MS", async () => {
    const before = Date.now();
    createMock.mockImplementation(async ({ data }: { data: { expiresAt: Date } }) => ({
      ...makeInviteRow(),
      expiresAt: data.expiresAt,
    }));

    const response = await POST(inviteRequest("POST"));
    const after = Date.now();
    const body = await response.json();

    const expiresAtMs = new Date(body.expiresAt).getTime();
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + INVITE_TTL_MS);
    expect(expiresAtMs).toBeLessThanOrEqual(after + INVITE_TTL_MS);
  });

  it("returns { url, expiresAt } with url built from NEXTAUTH_URL + the raw token", async () => {
    process.env.NEXTAUTH_URL = "https://vibesocials.example";
    createMock.mockResolvedValue(makeInviteRow({ expiresAt: new Date("2026-07-19T00:00:00Z") }));

    const response = await POST(inviteRequest("POST"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      url: "https://vibesocials.example/join/RAW_TOKEN_VALUE",
      expiresAt: "2026-07-19T00:00:00.000Z",
      id: "invite-1",
    });
  });

  it.each(["https://vibesocials.example ", "https://vibesocials.example/"])(
    "R115-C: NEXTAUTH_URL %j still gives a link that opens",
    async (value) => {
      process.env.NEXTAUTH_URL = value;
      createMock.mockResolvedValue(makeInviteRow());

      const body = await (await POST(inviteRequest("POST"))).json();

      expect(body.url).toBe("https://vibesocials.example/join/RAW_TOKEN_VALUE");
    },
  );

  it("falls back to a relative URL when NEXTAUTH_URL is unset", async () => {
    createMock.mockResolvedValue(makeInviteRow());

    const response = await POST(inviteRequest("POST"));
    const body = await response.json();

    expect(body.url).toBe("/join/RAW_TOKEN_VALUE");
  });

  it("never includes tokenHash in the response", async () => {
    createMock.mockResolvedValue(makeInviteRow());

    const response = await POST(inviteRequest("POST"));
    const body = await response.json();

    expect(JSON.stringify(body)).not.toContain("hash");
  });

  it("returns 500 (not an unhandled rejection) when the transaction throws", async () => {
    transactionMock.mockRejectedValue(new Error("db down"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await POST(inviteRequest("POST"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Couldn't create an invite link. Try again in a minute." });

    consoleSpy.mockRestore();
  });
});

describe("DELETE /api/workspaces/invites", () => {
  it("returns 401 when unauthenticated", async () => {
    requireOwnerContextMock.mockResolvedValue(unauthorizedResponse());

    const response = await DELETE(inviteRequest("DELETE"));

    expect(response.status).toBe(401);
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("returns 403 for a member", async () => {
    requireOwnerContextMock.mockResolvedValue(forbiddenResponse());

    const response = await DELETE(inviteRequest("DELETE"));

    expect(response.status).toBe(403);
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("revokes the active invite scoped to the workspace and returns { ok: true }", async () => {
    updateManyMock.mockResolvedValue({ count: 1 });

    const response = await DELETE(inviteRequest("DELETE"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it("is idempotent: still returns 200 { ok: true } when there was nothing to revoke", async () => {
    updateManyMock.mockResolvedValue({ count: 0 });

    const response = await DELETE(inviteRequest("DELETE"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});

// F3 (R1 security H1): the active workspace is one cookie for every tab, so
// an invite created from a tab left on workspace A must not invite people
// into workspace B.
describe.each(["POST", "DELETE"] as const)("%s /api/workspaces/invites and the rendered workspace", (method) => {
  const handler = method === "POST" ? POST : DELETE;

  it("409s another workspace's id, and writes nothing", async () => {
    const response = await handler(inviteRequest(method, { workspaceId: "ws-2" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
    expect(transactionMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", null],
    ["a body without the id", {}],
  ])("400s %s, and writes nothing", async (_label, body) => {
    const response = await handler(inviteRequest(method, body));

    expect(response.status).toBe(400);
    expect(transactionMock).not.toHaveBeenCalled();
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });
});

// R71 client-journey L2: every other link create allows 10 an hour per person;
// the invite create had no limit, so each call took a lock and wrote a row.
describe("POST /api/workspaces/invites - the hourly limit", () => {
  const LIMIT_TEXT =
    "You've made new invite links 10 times this hour, counted across all your workspaces. " + tooManyTriesSentence(1800);

  beforeEach(() => {
    createMock.mockResolvedValue(makeInviteRow({ expiresAt: new Date("2026-07-19T00:00:00Z") }));
  });

  it("allows 10 creates, and the 11th gets 429 with the too-many-tries text and makes nothing", async () => {
    for (let i = 0; i < 10; i += 1) {
      expect((await POST(inviteRequest("POST"))).status).toBe(200);
    }
    expect(transactionMock).toHaveBeenCalledTimes(10);

    const refused = await POST(inviteRequest("POST"));

    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("1800");
    await expect(refused.json()).resolves.toEqual({ error: LIMIT_TEXT, retryAfterSeconds: 1800 });
    expect(INVITES_LIMIT_REASON).toBe("You've made new invite links 10 times this hour, counted across all your workspaces.");
    expect(transactionMock).toHaveBeenCalledTimes(10);
  });

  it("another person is not affected", async () => {
    for (let i = 0; i < 11; i += 1) await POST(inviteRequest("POST"));
    requireOwnerContextMock.mockResolvedValue({ ...OWNER_CONTEXT, user: { ...OWNER_CONTEXT.user, id: "user-2" } });

    expect((await POST(inviteRequest("POST"))).status).toBe(200);
  });

  it("signed out, a member, or a page drawn for another workspace answers as before and uses no try", async () => {
    requireOwnerContextMock.mockResolvedValue(unauthorizedResponse());
    for (let i = 0; i < 11; i += 1) expect((await POST(inviteRequest("POST"))).status).toBe(401);
    requireOwnerContextMock.mockResolvedValue(forbiddenResponse());
    for (let i = 0; i < 11; i += 1) expect((await POST(inviteRequest("POST"))).status).toBe(403);
    requireOwnerContextMock.mockResolvedValue(OWNER_CONTEXT);
    for (let i = 0; i < 11; i += 1) {
      const response = await POST(inviteRequest("POST", { workspaceId: "ws-other" }));
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe(WORKSPACE_CHANGED_CODE);
    }
    expect(rateCounts.size).toBe(0);

    // The owner's own 10 are all still there.
    for (let i = 0; i < 10; i += 1) expect((await POST(inviteRequest("POST"))).status).toBe(200);
  });

  it("the success response is unchanged", async () => {
    process.env.NEXTAUTH_URL = "https://vibesocials.example";
    const response = await POST(inviteRequest("POST"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      url: "https://vibesocials.example/join/RAW_TOKEN_VALUE",
      expiresAt: "2026-07-19T00:00:00.000Z",
      id: "invite-1",
    });
  });
});

// R78-E: Revoke sends the id of the invite link it shows; a link a co-owner
// made since stays on.
describe("DELETE /api/workspaces/invites: only the link the card shows", () => {
  const REPLACED =
    "This invite link was already replaced by a newer one, which still works. Check the link shown now, then revoke it if you meant to.";

  beforeEach(() => {
    requireOwnerContextMock.mockResolvedValue(OWNER_CONTEXT);
  });

  it("still the live link: only it is revoked", async () => {
    updateManyMock.mockResolvedValue({ count: 1 });
    const response = await DELETE(inviteRequest("DELETE", { workspaceId: "ws-1", id: "invite-1" }));
    expect(response.status).toBe(200);
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "invite-1", workspaceId: "ws-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it("replaced since: 409 with the sentence", async () => {
    updateManyMock.mockResolvedValue({ count: 0 });
    findFirstMock.mockResolvedValue(makeInviteRow({ id: "invite-2", expiresAt: new Date(Date.now() + 60_000) }));
    const response = await DELETE(inviteRequest("DELETE", { workspaceId: "ws-1", id: "invite-1" }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: REPLACED, code: "LINK_REPLACED" });
  });

  it("already revoked and nothing live: ok", async () => {
    updateManyMock.mockResolvedValue({ count: 0 });
    findFirstMock.mockResolvedValue(null);
    const response = await DELETE(inviteRequest("DELETE", { workspaceId: "ws-1", id: "invite-1" }));
    expect(response.status).toBe(200);
  });

  it("the answer to Create carries the new link's id", async () => {
    createMock.mockResolvedValue(makeInviteRow({ id: "invite-9" }));
    const response = await POST(inviteRequest("POST"));
    expect((await response.json()).id).toBe("invite-9");
  });
});

// R79-O: Create revoked every live invite link, so a Team card still showing
// none (or yesterday's) turned off the link a co-owner had just sent someone.
// The card sends `replacesId` (the link it shows, or null for none).
describe("POST /api/workspaces/invites: replaces only the link the card shows", () => {
  const NEWER =
    "A newer invite link was made since this page loaded, and it still works. Check the link shown now, then make a new one if you meant to.";
  const live = (id: string) => makeInviteRow({ id, expiresAt: new Date(Date.now() + 60_000) });

  beforeEach(() => {
    createMock.mockResolvedValue(makeInviteRow({ id: "invite-9" }));
  });

  it("still the live link: replaced as before", async () => {
    findFirstMock.mockResolvedValue(live("invite-1"));
    const response = await POST(inviteRequest("POST", { workspaceId: "ws-1", replacesId: "invite-1" }));
    expect(response.status).toBe(200);
    expect(updateManyMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a link shown, replaced since", "invite-1"],
    ["none shown, a co-owner's link made since", null],
  ])("%s: 409, nothing revoked or made", async (_n, replacesId) => {
    findFirstMock.mockResolvedValue(live("invite-2"));
    const response = await POST(inviteRequest("POST", { workspaceId: "ws-1", replacesId }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: NEWER, code: "LINK_REPLACED" });
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("the live row is one the card hides (expired, or its maker no longer an owner): made", async () => {
    findFirstMock.mockResolvedValue(live("invite-2"));
    memberCountMock.mockResolvedValue(0);
    const response = await POST(inviteRequest("POST", { workspaceId: "ws-1", replacesId: null }));
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("without replacesId (a page open across the release): any live link replaced, as before", async () => {
    findFirstMock.mockResolvedValue(live("invite-2"));
    const response = await POST(inviteRequest("POST"));
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("a replacesId that is not a string or null is refused", async () => {
    const response = await POST(inviteRequest("POST", { workspaceId: "ws-1", replacesId: 5 }));
    expect(response.status).toBe(400);
    expect(transactionMock).not.toHaveBeenCalled();
  });
});
