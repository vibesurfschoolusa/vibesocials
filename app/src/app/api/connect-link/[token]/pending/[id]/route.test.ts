import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * /api/connect-link/[token]/pending/[id] (16): the visitor chooses which of
 * several accounts a link flow connects. The link comes from the token (rule
 * 2), the row must be the creator's in the link's workspace AND stamped with
 * this link; POST checks rule 3 again. Answers as the owner's
 * /api/connections/pending/[id] does; never a token.
 */

const h = vi.hoisted(() => ({
  linkFind: vi.fn(),
  linkUpdate: vi.fn(),
  connectionFind: vi.fn(),
  pendingFind: vi.fn(),
  pendingDeleteMany: vi.fn(),
  isOwner: vi.fn(),
  rateLimit: vi.fn(),
  saveFacebookPage: vi.fn(),
  notifyConnect: vi.fn(),
  notifyRefused: vi.fn(),
  saveLinkedIn: vi.fn(),
  after: vi.fn(),
}));
// R72: the owners' email runs after the response; the test runs the task at once, unawaited.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: h.after,
}));
vi.mock("@/server/notifications/refusedConnectEmail", () => ({ notifyOwnersOfRefusedConnect: h.notifyRefused }));
vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceConnectLink: { findUnique: h.linkFind, update: h.linkUpdate },
    socialConnection: { findUnique: h.connectionFind },
    pendingConnection: { findUnique: h.pendingFind, deleteMany: h.pendingDeleteMany },
  },
}));
vi.mock("@/lib/workspace", () => ({ isWorkspaceOwner: h.isOwner }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: h.rateLimit }));
vi.mock("@/server/notifications/clientConnectEmail", () => ({ notifyOwnersOfClientConnect: h.notifyConnect }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/server/connections/saveConnection", async (importOriginal) => ({
  // The real key rule: whether the connected account was on the list.
  connectionAccountKey: (await importOriginal<typeof import("@/server/connections/saveConnection")>()).connectionAccountKey,
  saveFacebookPageConnection: h.saveFacebookPage,
  saveInstagramConnection: vi.fn(),
  saveLinkedInConnection: h.saveLinkedIn,
  savePinterestConnection: vi.fn(),
  fetchInstagramAccountDetails: vi.fn(),
}));

import { generateInviteToken } from "@/lib/inviteToken";
import { sealSecret } from "@/lib/tokenCrypto";

import { DELETE, GET, POST } from "./route";

const ORIGIN = "https://app.example.com";
const NOW = new Date("2026-11-11T08:00:00Z");
const TOKEN = generateInviteToken().raw;

const PAYLOAD = {
  platform: "facebook_page",
  expiresAt: new Date(NOW.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString(),
  pages: [
    { id: "page-1", name: "My Surf School", accessToken: "page-token-1" },
    { id: "page-2", name: "Client Cafe", accessToken: "page-token-2" },
  ],
};

function pendingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "pending-1",
    workspaceId: "ws-1",
    userId: "user-creator",
    platform: "facebook_page",
    payload: sealSecret(JSON.stringify(PAYLOAD)),
    expiresAt: new Date(NOW.getTime() + 10 * 60 * 1000),
    createdAt: NOW,
    connectLinkId: "link-1",
    ...overrides,
  };
}

function context(id = "pending-1", token = TOKEN) {
  return { params: Promise.resolve({ token, id }) };
}

function request(method: string, body?: unknown): Request {
  return new Request(`${ORIGIN}/api/connect-link/${TOKEN}/pending/pending-1`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  for (const m of Object.values(h)) m.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("NEXTAUTH_URL", ORIGIN);
  h.linkFind.mockResolvedValue({
    id: "link-1",
    workspaceId: "ws-1",
    createdById: "user-creator",
    platforms: ["facebook_page"],
    expiresAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000),
    revokedAt: null,
    workspace: { name: "Surf Co", pausedAt: null, pausedReason: null },
  });
  h.isOwner.mockResolvedValue(true);
  h.rateLimit.mockResolvedValue({ allowed: true });
  h.pendingFind.mockResolvedValue(pendingRow());
  h.pendingDeleteMany.mockResolvedValue({ count: 1 });
  h.connectionFind.mockResolvedValue(null);
  h.linkUpdate.mockResolvedValue({});
  h.saveFacebookPage.mockResolvedValue({ ok: true });
  h.after.mockImplementation((task: () => unknown) => {
    void task();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("GET: the accounts to choose from", () => {
  it("lists names and ids only, never a token", async () => {
    const res = await GET(request("GET"), context());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      platform: "facebook_page",
      candidates: [
        { id: "page-1", name: "My Surf School" },
        { id: "page-2", name: "Client Cafe" },
      ],
      // R42 pages-a L6: the life the choice has left, so /c's Cancel sentences say it.
      lifeLeftSeconds: 600,
    });
    expect(JSON.stringify(body)).not.toContain("page-token");
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it.each([
    ["an owner's own choice from Settings", pendingRow({ connectLinkId: null })],
    ["another link's choice", pendingRow({ connectLinkId: "link-2" })],
    ["another user's choice", pendingRow({ userId: "user-other" })],
    ["another workspace's choice", pendingRow({ workspaceId: "ws-2" })],
    ["no row", null],
  ])("%s is a 404 with the gone sentence (R29: no button named)", async (_name, row) => {
    h.pendingFind.mockResolvedValue(row);
    const res = await GET(request("GET"), context());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "This choice has ended: it expired, or an account was already chosen. The list below shows what is connected." });
  });

  it("an inactive link is a 404 that says so", async () => {
    h.linkFind.mockResolvedValue(null);
    const res = await GET(request("GET"), context());
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/not active/);
    expect(h.pendingFind).not.toHaveBeenCalled();
  });

  it("is rate limited per network", async () => {
    h.rateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });
    const res = await GET(request("GET"), context());
    expect(res.status).toBe(429);
  });
});

// R33 client-journey L2: a choice whose place was taken meanwhile is not offered again.
describe("GET: the place is taken", () => {
  it("answers the connected 404 and lists no accounts", async () => {
    h.connectionFind.mockResolvedValue({ platform: "facebook_page", needsReconnect: false, expiresAt: null, refreshToken: null });

    const res = await GET(request("GET"), context());

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "Facebook Page is connected. There is nothing more to choose here.",
      connected: true,
    });
  });

  it("one that needs reconnecting still lists the accounts", async () => {
    h.connectionFind.mockResolvedValue({ platform: "facebook_page", needsReconnect: true, expiresAt: null, refreshToken: null });

    const res = await GET(request("GET"), context());

    expect(res.status).toBe(200);
    expect((await res.json()).candidates).toHaveLength(2);
  });
});

// R31 follow-up: the load error said only "Failed to load the accounts."
describe("GET: a load that fails", () => {
  it("is a 500 that says to reload, naming no button", async () => {
    h.pendingFind.mockRejectedValue(new Error("db down"));
    const res = await GET(request("GET"), context());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "The accounts couldn't be loaded. Reload this page to try again." });
  });
});

describe("POST: the visitor's choice", () => {
  it("connects the chosen account as the creator's, deletes the choice, records the use, ends the flow", async () => {
    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, platform: "facebook_page" });
    expect(h.saveFacebookPage).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: "user-creator",
      // R101: marked as made through the link.
      viaConnectLink: true,
      page: { id: "page-2", name: "Client Cafe", accessToken: "page-token-2" },
      expiresAt: new Date(PAYLOAD.expiresAt),
    });
    expect(h.pendingDeleteMany).toHaveBeenCalledWith({ where: { id: "pending-1" } });
    expect(h.linkUpdate).toHaveBeenCalledWith({ where: { id: "link-1" }, data: { lastUsedAt: NOW } });
    expect(res.headers.get("set-cookie")).toMatch(/^vs_connect=;/);
  });

  it("rule 3 again: a working account that arrived meanwhile is never replaced", async () => {
    h.connectionFind.mockResolvedValue({ needsReconnect: false });

    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(res.status).toBe(409);
    // R32 client-journey L2: marked, so the page ends the choice and reads its rows again.
    expect(await res.json()).toEqual({
      error: "Facebook Page is already connected. Ask the person who sent you this link if it should be changed.",
      connected: true,
    });
    expect(h.saveFacebookPage).not.toHaveBeenCalled();
    // R33 client-journey L2: the choice ends, so a reload never offers it again.
    expect(h.pendingDeleteMany).toHaveBeenCalledWith({ where: { id: "pending-1" } });
  });

  it("rule 3 again: a failure deleting the choice still answers the 409", async () => {
    h.connectionFind.mockResolvedValue({ needsReconnect: false });
    h.pendingDeleteMany.mockRejectedValue(new Error("db down"));

    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(res.status).toBe(409);
    expect((await res.json()).connected).toBe(true);
  });

  // R6 review low 1: a reconnect through the link only ever replaces the same account.
  it("a different account than the one connected is a 409 naming it, and nothing changes or is told", async () => {
    h.saveFacebookPage.mockResolvedValue({
      ok: false,
      reason: "different_account",
      connectedName: "My Surf School",
      signedInName: "Client Cafe",
    });

    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(
      // R7-client-journey L4: what works for a client is the owner disconnecting it.
      // R52 client-journey L1: one who manages the Page ticks it first.
      "If you manage My Surf School, press Reconnect, sign in with a Facebook account that manages it and tick it when Facebook lists the Pages. If not, ask the workspace owner to disconnect it, then connect yours.",
    );
    expect(h.pendingDeleteMany).not.toHaveBeenCalled();
    expect(h.linkUpdate).not.toHaveBeenCalled();
    expect(h.notifyConnect).not.toHaveBeenCalled();
    // R7-client-journey L4: the choose-an-account path tells the owners too.
    expect(h.notifyRefused).toHaveBeenCalledTimes(1);
    expect(h.notifyRefused).toHaveBeenCalledWith({ workspaceId: "ws-1", platform: "facebook_page" });
  });

  it("a choice that is not one of the accounts is a 400 with the owner route's sentence", async () => {
    const res = await POST(request("POST", { candidateId: "page-9" }), context());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "That account isn't one of the choices." });
  });

  it("no candidateId is a 400 with the owner route's sentence", async () => {
    const res = await POST(request("POST", {}), context());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "candidateId is required." });
  });

  it("an owner's own choice is a 404, and nothing is saved", async () => {
    h.pendingFind.mockResolvedValue(pendingRow({ connectLinkId: null }));
    const res = await POST(request("POST", { candidateId: "page-2" }), context());
    expect(res.status).toBe(404);
    expect(h.saveFacebookPage).not.toHaveBeenCalled();
  });

  it("a save failure is a 500 that names no token", async () => {
    h.saveFacebookPage.mockRejectedValue(new Error("db down"));
    const res = await POST(request("POST", { candidateId: "page-2" }), context());
    expect(res.status).toBe(500);
    // R31 new-customer L3: true, with a next step (the save may have gone through).
    expect(await res.json()).toEqual({
      error: "Something went wrong on our side, so the account may have been connected. Reload this page to see.",
    });
  });

  // R37 client-journey L1: nothing is saved before connectPendingCandidate, so
  // a database error there never says "may have been connected".
  const BEFORE_SAVE = {
    error: "That account wasn't connected: something went wrong on our side. Reload this page and choose it again.",
  };
  it.each<[string, () => void]>([
    ["the link", () => h.linkFind.mockRejectedValue(new Error("db down"))],
    ["the choice's stamp", () => h.pendingFind.mockRejectedValueOnce(new Error("db down"))],
    ["the choice itself", () => h.pendingFind.mockResolvedValueOnce(pendingRow()).mockRejectedValueOnce(new Error("db down"))],
    ["whether the place is taken", () => h.connectionFind.mockRejectedValue(new Error("db down"))],
  ])("a database error reading %s: the account wasn't connected, reload and choose again", async (_name, fail) => {
    fail();
    const res = await POST(request("POST", { candidateId: "page-2" }), context());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(BEFORE_SAVE);
    expect(h.saveFacebookPage).not.toHaveBeenCalled();
  });

  // R31 new-customer L3: the account is connected; a failed clean-up must not say it failed.
  it("a failure deleting the choice after the save still answers connected", async () => {
    h.pendingDeleteMany.mockRejectedValue(new Error("db blip"));
    const res = await POST(request("POST", { candidateId: "page-2" }), context());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, platform: "facebook_page" });
    expect(h.notifyConnect).toHaveBeenCalledTimes(1);
    expect(res.headers.get("set-cookie")).toMatch(/^vs_connect=;/);
  });
});

// F4 (R1 M4): the owner did not make this connect, so they are told, once.
describe("POST: the owners are told about the connect (F4)", () => {
  it("one email per successful choice, naming the link's workspace and the platform", async () => {
    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(res.status).toBe(200);
    expect(h.notifyConnect).toHaveBeenCalledTimes(1);
    expect(h.notifyConnect).toHaveBeenCalledWith({ workspaceId: "ws-1", platform: "facebook_page", sameEnd: false });
  });

  it("a second submit of the same choice is a 404 and tells nobody again", async () => {
    await POST(request("POST", { candidateId: "page-2" }), context());
    // The first submit deleted the waiting choice.
    h.pendingFind.mockResolvedValue(null);

    const again = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(again.status).toBe(404);
    expect(h.notifyConnect).toHaveBeenCalledTimes(1);
  });

  it("nobody is told when the choice fails", async () => {
    await POST(request("POST", { candidateId: "page-9" }), context());
    h.connectionFind.mockResolvedValue({ needsReconnect: false });
    await POST(request("POST", { candidateId: "page-2" }), context());
    h.connectionFind.mockResolvedValue(null);
    h.saveFacebookPage.mockRejectedValue(new Error("db down"));
    await POST(request("POST", { candidateId: "page-2" }), context());

    expect(h.notifyConnect).not.toHaveBeenCalled();
  });

  it("nobody is told when the visitor cancels", async () => {
    await DELETE(request("DELETE"), context());
    expect(h.notifyConnect).not.toHaveBeenCalled();
  });

  // R72 client-journey-2: the email runs after the response, so it never holds up the client.
  it(
    "a send that never ends does not delay the answer, and the email is still attempted",
    async () => {
      h.notifyConnect.mockReturnValue(new Promise(() => {}));

      const res = await POST(request("POST", { candidateId: "page-2" }), context());

      expect(res.status).toBe(200);
      expect(h.after).toHaveBeenCalledTimes(1);
      expect(h.notifyConnect).toHaveBeenCalledWith({ workspaceId: "ws-1", platform: "facebook_page", sameEnd: false });
    },
    5_000,
  );

  it("the email is handed to after(), not sent before the answer", async () => {
    h.after.mockImplementation(() => {});

    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(res.status).toBe(200);
    expect(h.notifyConnect).not.toHaveBeenCalled();
    await (h.after.mock.calls[0][0] as () => Promise<void>)();
    expect(h.notifyConnect).toHaveBeenCalledTimes(1);
  });
});

describe("DELETE: Cancel", () => {
  it("drops the choice and ends the flow", async () => {
    const res = await DELETE(request("DELETE"), context());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.pendingDeleteMany).toHaveBeenCalledWith({ where: { id: "pending-1" } });
    expect(res.headers.get("set-cookie")).toMatch(/^vs_connect=;/);
  });

  // R31 new-customer L3: no bare "Failed to cancel."
  it("a failure is a 500 with a true sentence and a next step", async () => {
    h.pendingDeleteMany.mockRejectedValue(new Error("db down"));
    const res = await DELETE(request("DELETE"), context());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "Couldn't cancel the choice just now. Press Cancel again, or leave this page: the choice ends by itself in 10 minutes.",
    });
  });

  // R42 pages-a L6: the choice lasts 15 minutes from when it was made, so the sentence says the time left.
  it.each([
    ["12 minutes in", 3 * 60 * 1000, "the choice ends by itself in 3 minutes"],
    ["at 14:30", 30 * 1000, "the choice ends by itself within a minute"],
  ])("%s: a failed cancel says the time left", async (_when, leftMs, phrase) => {
    h.pendingFind.mockResolvedValue(pendingRow({ expiresAt: new Date(NOW.getTime() + leftMs) }));
    h.pendingDeleteMany.mockRejectedValue(new Error("db down"));
    const res = await DELETE(request("DELETE"), context());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: `Couldn't cancel the choice just now. Press Cancel again, or leave this page: ${phrase}.`,
    });
  });

  it("a failure before the choice was read: within 15 minutes of coming back from the platform", async () => {
    h.linkFind.mockRejectedValue(new Error("db down"));
    const res = await DELETE(
      new Request(`${ORIGIN}/api/connect-link/${TOKEN}/pending/pending-1?platform=facebook_page`, { method: "DELETE" }),
      context(),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error:
        "Couldn't cancel the choice just now. Press Cancel again, or leave this page: the choice ends by itself within 15 minutes of when you came back from Facebook Page.",
    });
  });

  it("an expired choice gets the ended answer, never a time left", async () => {
    h.pendingFind.mockResolvedValue(pendingRow({ expiresAt: new Date(NOW.getTime() - 1000) }));
    const res = await DELETE(request("DELETE"), context());
    expect(res.status).toBe(404);
    expect(h.pendingDeleteMany).toHaveBeenCalledTimes(1); // only the expired row's clean-up
    expect((await res.json()).error).not.toMatch(/ends by itself/);
  });

  it("another link's choice is a 404 and is left alone", async () => {
    h.pendingFind.mockResolvedValue(pendingRow({ connectLinkId: "link-2" }));
    const res = await DELETE(request("DELETE"), context());
    expect(res.status).toBe(404);
    expect(h.pendingDeleteMany).not.toHaveBeenCalled();
  });
});

// R7 review 3: on the client's page too, a list that included the connected one says to choose it.
describe("POST: a refused choice, by whether the connected one was on the list", () => {
  const refused = { ok: false, reason: "different_account", connectedName: "My Surf School", signedInName: "Client Cafe" };

  it("the list contains the connected Page: choose it from the list", async () => {
    h.connectionFind.mockResolvedValue({ platform: "facebook_page", accountIdentifier: "page-1", metadata: {}, needsReconnect: true });
    h.saveFacebookPage.mockResolvedValue(refused);

    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(
      "Choose My Surf School from the list, or ask the workspace owner to disconnect it first.",
    );
    // R8-client-journey L3: the client only picked the wrong item; the owners aren't told to disconnect the right one.
    expect(h.notifyRefused).not.toHaveBeenCalled();
  });

  it("the list lacks it: the different-account sentence", async () => {
    h.connectionFind.mockResolvedValue({ platform: "facebook_page", accountIdentifier: "page-9", metadata: {}, needsReconnect: true });
    h.saveFacebookPage.mockResolvedValue(refused);

    const res = await POST(request("POST", { candidateId: "page-2" }), context());

    expect((await res.json()).error).toBe(
      "If you manage My Surf School, press Reconnect, sign in with a Facebook account that manages it and tick it when Facebook lists the Pages. If not, ask the workspace owner to disconnect it, then connect yours.",
    );
    // R8-client-journey L3: the connected account wasn't among the choices: the owners are told.
    expect(h.notifyRefused).toHaveBeenCalledTimes(1);
    expect(h.notifyRefused).toHaveBeenCalledWith({ workspaceId: "ws-1", platform: "facebook_page" });
  });
});

// R7 review 4: a LinkedIn choice whose sign-in still ends within a week says so on /c.
describe("POST: the same-end flag on a LinkedIn choice", () => {
  const DAY = 24 * 60 * 60 * 1000;
  function linkedInRow(inDays: number) {
    const payload = {
      platform: "linkedin",
      token: { accessToken: "li", refreshToken: null, expiresAt: new Date(NOW.getTime() + inDays * DAY).toISOString(), scope: "s" },
      profile: { sub: "member-1", name: "A B", email: null, picture: null },
      organizations: [{ id: 111, name: "My Surf School" }, { id: 222, name: "Client Cafe" }],
    };
    return pendingRow({ platform: "linkedin", payload: sealSecret(JSON.stringify(payload)) });
  }

  beforeEach(() => {
    h.linkFind.mockResolvedValue({
      id: "link-1",
      workspaceId: "ws-1",
      createdById: "user-creator",
      platforms: ["linkedin"],
      expiresAt: new Date(NOW.getTime() + DAY),
      revokedAt: null,
      workspace: { name: "Surf Co", pausedAt: null, pausedReason: null },
    });
    h.saveLinkedIn.mockResolvedValue({ ok: true });
  });

  it("renewed (60 days): the usual answer", async () => {
    h.pendingFind.mockResolvedValue(linkedInRow(60));
    const res = await POST(request("POST", { candidateId: "111" }), context());
    expect(await res.json()).toEqual({ ok: true, platform: "linkedin" });
  });

  it("same end (3 days): sameEnd, for the success address", async () => {
    h.pendingFind.mockResolvedValue(linkedInRow(3));
    const res = await POST(request("POST", { candidateId: "111" }), context());
    expect(await res.json()).toEqual({ ok: true, platform: "linkedin", sameEnd: true });
    // R10-client-journey L2: and the owners' email says LinkedIn kept the end date.
    expect(h.notifyConnect).toHaveBeenCalledWith({ workspaceId: "ws-1", platform: "linkedin", sameEnd: true });
  });
});

// R29 client-journey L3: after a lost answer the reloaded page (?choose= still
// in the address) said "This choice expired. Connect again." while the row
// showed "Connected: Acme" and no Connect button. A gone choice never names a
// button; when the page says which platform it was for (?platform=, only one
// the link offers) and that place is taken, it says the platform is connected.
describe("a choice that is gone", () => {
  function hinted(method: string, platform: string, body?: unknown): Request {
    return new Request(`${ORIGIN}/api/connect-link/${TOKEN}/pending/pending-1?platform=${platform}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  beforeEach(() => {
    // The first submit deleted it.
    h.pendingFind.mockResolvedValue(null);
  });

  it("platform named and connected: says it is connected, on GET and POST", async () => {
    h.connectionFind.mockResolvedValue({ platform: "facebook_page", needsReconnect: false, expiresAt: null, refreshToken: null });
    for (const res of [
      await GET(hinted("GET", "facebook_page"), context()),
      await POST(hinted("POST", "facebook_page", { candidateId: "page-2" }), context()),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: "Facebook Page is connected. There is nothing more to choose here.",
        connected: true,
      });
    }
    expect(h.saveFacebookPage).not.toHaveBeenCalled();
    expect(h.notifyConnect).not.toHaveBeenCalled();
  });

  it("no platform named, or not connected: the neutral sentence, naming no button", async () => {
    const neutral = {
      error: "This choice has ended: it expired, or an account was already chosen. The list below shows what is connected.",
    };
    const none = await GET(request("GET"), context());
    expect(none.status).toBe(404);
    expect(await none.json()).toEqual(neutral);

    h.connectionFind.mockResolvedValue(null);
    const notConnected = await GET(hinted("GET", "facebook_page"), context());
    expect(await notConnected.json()).toEqual(neutral);
    expect(JSON.stringify(neutral)).not.toContain("Connect again");
  });

  it("a platform the link does not offer is not looked up", async () => {
    h.connectionFind.mockResolvedValue({ platform: "linkedin", needsReconnect: false, expiresAt: null, refreshToken: null });
    const res = await GET(hinted("GET", "linkedin"), context());
    expect((await res.json()).connected).toBeUndefined();
    expect(h.connectionFind).not.toHaveBeenCalled();
  });

  it("reads only the link's own workspace (what /c shows anyway)", async () => {
    h.pendingFind.mockResolvedValue(pendingRow({ connectLinkId: "link-other" }));
    h.connectionFind.mockResolvedValue({ platform: "facebook_page", needsReconnect: false, expiresAt: null, refreshToken: null });
    const res = await GET(hinted("GET", "facebook_page"), context());
    expect(res.status).toBe(404);
    expect(h.connectionFind.mock.calls[0][0].where).toEqual({
      workspaceId_platform: { workspaceId: "ws-1", platform: "facebook_page" },
    });
  });
});
