import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Platform } from "@prisma/client";

/**
 * Client connect link (16), through the real callbacks: a visitor's flow
 * (link state or X handshake row, plus the sealed cookie) is saved exactly as
 * the creator's own connect would save it, without a session, and they land on
 * their own page. An ordinary owner's X handshake never finishes as a link
 * flow and a link's handshake never finishes as an ordinary one.
 */

const h = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  isOwner: vi.fn(),
  create: vi.fn(),
  updateMany: vi.fn(),
  connectionFind: vi.fn(),
  pendingCreate: vi.fn(),
  pendingDeleteMany: vi.fn(),
  pendingCount: vi.fn(),
  linkFind: vi.fn(),
  linkUpdate: vi.fn(),
  handshakeFind: vi.fn(),
  handshakeDelete: vi.fn(),
  fetch: vi.fn(),
}));

// R72: the owners' client-connect email runs in after(), which needs a request
// scope; these tests are about the save and the landing page, so it is held.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getCurrentUser: h.getCurrentUser }));
vi.mock("@/lib/workspace", () => ({ isWorkspaceOwner: h.isOwner }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { create: h.create, updateMany: h.updateMany, findUnique: h.connectionFind },
    pendingConnection: { create: h.pendingCreate, deleteMany: h.pendingDeleteMany, count: h.pendingCount },
    workspaceConnectLink: { findUnique: h.linkFind, update: h.linkUpdate },
    oAuthHandshake: { findUnique: h.handshakeFind, delete: h.handshakeDelete },
    $transaction: (operations: Array<Promise<unknown>>) => Promise.all(operations),
  },
}));

import { generateInviteToken } from "@/lib/inviteToken";
import { createConnectLinkState } from "@/lib/oauthState";
import { sealConnectCookie } from "@/server/connectLink/cookie";

import { GET as facebookPageGET } from "./facebook_page/callback/route";
import { GET as gbpGET } from "./google_business_profile/callback/route";
import { GET as instagramGET } from "./instagram/callback/route";
import { GET as linkedinGET } from "./linkedin/callback/route";
import { GET as pinterestGET } from "./pinterest/callback/route";
import { GET as tiktokGET } from "./tiktok/callback/route";
import { GET as xGET } from "./x/callback/route";
import { GET as youtubeGET } from "./youtube/callback/route";

const ORIGIN = "https://app.example.com";
const NOW = new Date("2026-11-11T08:00:00.000Z");
const TOKEN = generateInviteToken().raw;
const CREATOR = "user-creator";
const WORKSPACE = "ws-1";
const ALL: Platform[] = ["tiktok", "youtube", "google_business_profile", "instagram", "facebook_page", "linkedin", "pinterest", "x"];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function provider(url: string, pages = 1): Response {
  // R105-P: the Meta callbacks read the granted permissions; none declined.
  if (url.includes("/me/permissions")) return json({ data: [{ permission: "pages_show_list", status: "granted" }] });
  if (url.includes("/me/accounts")) {
    return json({
      data: Array.from({ length: pages }, (_, i) => ({
        id: `page-${i + 1}`,
        name: `Page ${i + 1}`,
        access_token: `page-token-${i + 1}`,
        instagram_business_account: { id: `ig-${i + 1}` },
      })),
    });
  }
  if (url.includes("/ig-1")) return json({ username: "brand" });
  if (url.includes("youtube/v3/channels")) return json({ items: [{ id: "chan-1", snippet: { title: "Channel" } }] });
  if (url.includes("tiktokapis.com/v2/user/info")) return json({ data: { user: { display_name: "Brand" } } });
  if (url.includes("tiktokapis.com")) return json({ access_token: "tt", open_id: "open-1", scope: "video.publish", token_type: "Bearer" });
  if (url.includes("oauth/v2/accessToken")) return json({ access_token: "li", expires_in: 5184000, scope: "w_organization_social" }); // 60 days, as LinkedIn gives
  if (url.includes("/rest/organizationAcls")) {
    return json({ elements: [{ role: "ADMINISTRATOR", organization: "urn:li:organization:101", state: "APPROVED" }] });
  }
  if (url.includes("/rest/organizations/101")) return json({ id: 101, localizedName: "Org" });
  if (url.includes("/v5/oauth/token")) {
    return json({ access_token: "pin", refresh_token: "pin-r", expires_in: 2592000, scope: "boards:read", token_type: "bearer" });
  }
  if (url.includes("/v5/user_account")) return json({ id: "9001", username: "brand", account_type: "BUSINESS" });
  if (url.includes("/v5/boards")) return json({ items: [{ id: "555", name: "Board" }], bookmark: null });
  if (url.includes("api.twitter.com/oauth/access_token")) {
    return new Response("oauth_token=a&oauth_token_secret=b&screen_name=brand&user_id=42");
  }
  return json({ access_token: "generic", expires_in: 3600, token_type: "Bearer" });
}

type Handler = (request: NextRequest) => Promise<Response>;
const CALLBACKS: Record<Platform, Handler> = {
  tiktok: tiktokGET,
  youtube: youtubeGET,
  google_business_profile: gbpGET,
  instagram: instagramGET,
  facebook_page: facebookPageGET,
  linkedin: linkedinGET,
  pinterest: pinterestGET,
  x: xGET as Handler,
};

function cookie(linkId = "link-1", nonce = "nonce-1"): string {
  return `vs_connect=${encodeURIComponent(sealConnectCookie({ linkId, nonce, token: TOKEN }))}`;
}

function linkRequest(platform: Platform, withCookie = true): NextRequest {
  const url = new URL(`/api/auth/${platform}/callback`, ORIGIN);
  if (platform === "x") {
    url.searchParams.set("oauth_token", "req-token");
    url.searchParams.set("oauth_verifier", "v");
  } else {
    url.searchParams.set("code", "auth-code");
    url.searchParams.set(
      "state",
      createConnectLinkState({ linkId: "link-1", nonce: "nonce-1", userId: CREATOR, workspaceId: WORKSPACE }),
    );
  }
  return new NextRequest(url, withCookie ? { headers: { cookie: cookie() } } : undefined);
}

function handshake(overrides: Record<string, unknown> = {}) {
  return {
    token: "req-token",
    tokenSecret: "secret",
    userId: CREATOR,
    workspaceId: WORKSPACE,
    expiresAt: new Date(NOW.getTime() + 5 * 60 * 1000),
    createdAt: NOW,
    connectLinkId: "link-1",
    connectLinkNonce: "nonce-1",
    ...overrides,
  };
}

beforeEach(() => {
  for (const m of Object.values(h)) m.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  for (const [key, value] of Object.entries({
    NEXTAUTH_SECRET: "test-secret",
    NEXTAUTH_URL: ORIGIN,
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    TIKTOK_CLIENT_KEY: "k",
    TIKTOK_CLIENT_SECRET: "s",
    TIKTOK_REDIRECT_URI: `${ORIGIN}/cb`,
    GOOGLE_GBP_CLIENT_ID: "k",
    GOOGLE_GBP_CLIENT_SECRET: "s",
    GOOGLE_GBP_REDIRECT_URI: `${ORIGIN}/cb`,
    YOUTUBE_REDIRECT_URI: `${ORIGIN}/cb`,
    FACEBOOK_APP_ID: "k",
    FACEBOOK_APP_SECRET: "s",
    INSTAGRAM_REDIRECT_URI: `${ORIGIN}/cb`,
    FACEBOOK_PAGE_REDIRECT_URI: `${ORIGIN}/cb`,
    LINKEDIN_CLIENT_ID: "k",
    LINKEDIN_CLIENT_SECRET: "s",
    LINKEDIN_REDIRECT_URI: `${ORIGIN}/cb`,
    PINTEREST_APP_ID: "1",
    PINTEREST_APP_SECRET: "s",
    PINTEREST_REDIRECT_URI: `${ORIGIN}/cb`,
    X_CONSUMER_KEY: "k",
    X_CONSUMER_SECRET: "s",
    X_CALLBACK_URL: `${ORIGIN}/cb`,
  })) {
    vi.stubEnv(key, value);
  }
  vi.stubGlobal("fetch", h.fetch);
  h.fetch.mockImplementation(async (input: string | URL) => provider(String(input)));
  for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});

  h.linkFind.mockResolvedValue({
    id: "link-1",
    workspaceId: WORKSPACE,
    createdById: CREATOR,
    platforms: ALL,
    expiresAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000),
    revokedAt: null,
    workspace: { name: "Surf Co", pausedAt: null, pausedReason: null },
  });
  h.isOwner.mockResolvedValue(true);
  h.connectionFind.mockResolvedValue(null);
  // The shared save creates a first connection (R6 second review 3).
  h.create.mockResolvedValue({ id: "conn-1" });
  h.updateMany.mockResolvedValue({ count: 1 });
  h.linkUpdate.mockResolvedValue({});
  h.pendingCreate.mockResolvedValue({ id: "pending-1" });
  h.pendingDeleteMany.mockResolvedValue({ count: 0 });
  h.pendingCount.mockResolvedValue(1);
  h.handshakeFind.mockResolvedValue(handshake());
  h.handshakeDelete.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(ALL)("%s: a visitor's flow through the real callback", (platform) => {
  it("is saved as the creator's connect in the link's workspace, with no session, and lands on the visitor's page", async () => {
    const res = await CALLBACKS[platform](linkRequest(platform));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?success=${platform}_connected`);
    expect(h.getCurrentUser).not.toHaveBeenCalled();
    expect(h.isOwner).toHaveBeenCalledWith(CREATOR, WORKSPACE);
    expect(h.create).toHaveBeenCalledTimes(1);
    const args = h.create.mock.calls[0][0] as { data: { userId: string; workspaceId: string; platform: string } };
    expect(args.data).toMatchObject({ userId: CREATOR, workspaceId: WORKSPACE, platform });
    // R101: marked as made through the link, so a removal can revoke the client's grant.
    expect((args.data as unknown as { metadata: Record<string, unknown> }).metadata).toMatchObject({ viaConnectLink: true });
    expect(h.linkUpdate).toHaveBeenCalledWith({ where: { id: "link-1" }, data: { lastUsedAt: NOW } });
    expect(res.headers.get("set-cookie")).toMatch(/^vs_connect=;/);
  });

  it("with the place already taken by a working account, nothing is exchanged or written", async () => {
    h.connectionFind.mockResolvedValue({ needsReconnect: false });

    const res = await CALLBACKS[platform](linkRequest(platform));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?error=${platform}_already_connected`);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
});

// R105-P item 1c: the client switched a needed permission off on Facebook's
// screen; nothing is saved and their page names it (lib/connectLink.ts).
describe("a Meta link flow with a needed permission switched off", () => {
  it.each([
    ["facebook_page", "pages_manage_posts"],
    ["instagram", "instagram_content_publish"],
  ] as const)("%s: nothing saved, the visitor's page gets the permission's code", async (platform, permission) => {
    h.fetch.mockImplementation(async (input: string | URL) => {
      const url = String(input);
      return url.includes("/me/permissions")
        ? json({ data: [{ permission, status: "declined" }, { permission: "pages_show_list", status: "granted" }] })
        : provider(url);
    });

    const res = await CALLBACKS[platform](linkRequest(platform));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?error=${platform}_declined_${permission}`);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.pendingCreate).not.toHaveBeenCalled();
  });
});

// R106-P L1: no Pages listed and business_management switched off: the
// visitor's page names that permission.
describe("a Meta link flow with no Pages and business_management switched off", () => {
  it.each(["facebook_page", "instagram"] as const)("%s: nothing saved, the visitor's page gets its code", async (platform) => {
    h.fetch.mockImplementation(async (input: string | URL) => {
      const url = String(input);
      return url.includes("/me/permissions")
        ? json({ data: [{ permission: "business_management", status: "declined" }] })
        : provider(url, 0);
    });

    const res = await CALLBACKS[platform](linkRequest(platform));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?error=${platform}_declined_business_management`);
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe("a link flow without its cookie, in a browser signed in as the creator", () => {
  it.each(ALL.filter((p) => p !== "x"))("%s: refused, never the signed-in path", async (platform) => {
    h.getCurrentUser.mockResolvedValue({ id: CREATOR });

    const res = await CALLBACKS[platform](linkRequest(platform, false));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c`);
    expect(h.getCurrentUser).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  // R55 client-journey L1: the X callback finds the link's handshake row and
  // gives the same reopen page as the others, never /settings.
  it("x: the link's handshake row gets the same /c reopen page", async () => {
    h.getCurrentUser.mockResolvedValue({ id: CREATOR });

    const res = await xGET(linkRequest("x", false));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c`);
    expect(h.getCurrentUser).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe("a choice at the end of a link flow", () => {
  // R56 client-journey-2 L2: the row is made with its link, and replaces only
  // that link's earlier choice, never the owner's open one.
  const SEVERAL: Record<"facebook_page" | "instagram" | "linkedin" | "pinterest", (url: string) => Response> = {
    facebook_page: (url) => provider(url, 2),
    instagram: (url) => (url.includes("/ig-2") ? json({ username: "cafe" }) : provider(url, 2)),
    linkedin: (url) => {
      if (url.includes("/rest/organizationAcls")) {
        return json({
          elements: [
            { role: "ADMINISTRATOR", organization: "urn:li:organization:101", state: "APPROVED" },
            { role: "ADMINISTRATOR", organization: "urn:li:organization:102", state: "APPROVED" },
          ],
        });
      }
      if (url.includes("/rest/organizations/102")) return json({ id: 102, localizedName: "Org 2" });
      return provider(url);
    },
    pinterest: (url) =>
      url.includes("/v5/boards")
        ? json({ items: [{ id: "555", name: "Board" }, { id: "556", name: "Board 2" }], bookmark: null })
        : provider(url),
  };
  it.each(Object.keys(SEVERAL) as Array<keyof typeof SEVERAL>)(
    "%s: the choice is made with the link's id and replaces only that link's earlier choice",
    async (platform) => {
      h.fetch.mockImplementation(async (input: string | URL) => SEVERAL[platform](String(input)));

      const res = await CALLBACKS[platform](linkRequest(platform));

      expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?choose=pending-1`);
      expect(h.pendingCreate.mock.calls[0][0].data).toMatchObject({
        workspaceId: WORKSPACE,
        userId: CREATOR,
        platform,
        connectLinkId: "link-1",
      });
      expect(h.pendingDeleteMany).toHaveBeenCalledWith({
        where: {
          workspaceId: WORKSPACE,
          userId: CREATOR,
          OR: [{ platform, connectLinkId: "link-1" }, { expiresAt: { lte: NOW } }],
        },
      });
    },
  );

  it("facebook_page with several Pages: the pending row is the creator's, stamped with the link, and the visitor chooses on their page", async () => {
    h.fetch.mockImplementation(async (input: string | URL) => provider(String(input), 2));

    const res = await facebookPageGET(linkRequest("facebook_page"));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?choose=pending-1`);
    expect(h.pendingCreate.mock.calls[0][0].data).toMatchObject({ workspaceId: WORKSPACE, userId: CREATOR });
    expect(h.pendingCount).toHaveBeenCalledWith({
      where: { id: "pending-1", workspaceId: WORKSPACE, userId: CREATOR, connectLinkId: "link-1" },
    });
    expect(h.create).not.toHaveBeenCalled();
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});

// R32 platform-clients M1: the visitor's Page can be past Graph's first page.
describe("a link flow whose Page is on the second page of /me/accounts", () => {
  function pagedAccounts(second: "ig" | "fail") {
    return async (input: string | URL) => {
      const url = String(input);
      if (!url.includes("/me/accounts")) return url.includes("/ig-2") ? json({ username: "cafe" }) : provider(url);
      if (!new URL(url).searchParams.get("after")) {
        return json({
          data: [{ id: "page-1", name: "No IG", access_token: "page-token-1" }],
          paging: { cursors: { after: "c1" }, next: "https://graph.facebook.com/v26.0/me/accounts?after=c1" },
        });
      }
      if (second === "fail") return json({ error: { message: "An unexpected error has occurred." } }, 500);
      return json({
        data: [{ id: "page-2", name: "Cafe", access_token: "page-token-2", instagram_business_account: { id: "ig-2" } }],
        paging: { cursors: { after: "c2" } },
      });
    };
  }

  it("facebook_page: the visitor's Page on the second page is offered in the choice on their page", async () => {
    h.fetch.mockImplementation(pagedAccounts("ig"));

    const res = await facebookPageGET(linkRequest("facebook_page"));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?choose=pending-1`);
    const pages = (h.fetch.mock.calls as Array<[string | URL]>).map((c) => String(c[0])).filter((u) => u.includes("/me/accounts"));
    expect(pages).toHaveLength(2);
    expect(h.pendingCount).toHaveBeenCalledWith({
      where: { id: "pending-1", workspaceId: WORKSPACE, userId: CREATOR, connectLinkId: "link-1" },
    });
    expect(h.create).not.toHaveBeenCalled();
  });

  it("facebook_page: a second page that fails says the Pages couldn't be read, never that there are none", async () => {
    h.fetch.mockImplementation(pagedAccounts("fail"));

    const res = await facebookPageGET(linkRequest("facebook_page"));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?error=facebook_page_failed_to_fetch_pages`);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.pendingCreate).not.toHaveBeenCalled();
  });

  it("instagram: the account on the second page connects and the visitor lands on their page", async () => {
    h.fetch.mockImplementation(pagedAccounts("ig"));

    const res = await instagramGET(linkRequest("instagram"));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?success=instagram_connected`);
    expect(h.create.mock.calls[0][0].data).toMatchObject({ platform: "instagram", accountIdentifier: "ig-2" });
  });

  it("instagram: a second page that fails says the Pages couldn't be read, not that none has Instagram", async () => {
    h.fetch.mockImplementation(pagedAccounts("fail"));

    const res = await instagramGET(linkRequest("instagram"));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?error=instagram_failed_to_fetch_pages`);
    expect(h.create).not.toHaveBeenCalled();
  });
});

// Fix round 1: what the platform itself said decides the visitor's sentence,
// not the code a callback picks for a provider error.
describe("the platform's own refusal in a link flow", () => {
  function refusal(platform: Platform, params: Record<string, string>): NextRequest {
    const request = linkRequest(platform);
    const url = new URL(request.url);
    url.searchParams.delete("code");
    url.searchParams.delete("oauth_verifier");
    if (platform === "x") url.searchParams.delete("oauth_token");
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return new NextRequest(url, { headers: { cookie: cookie() } });
  }

  it.each<[string, Platform, Record<string, string>, "cancelled" | "connect_failed"]>([
    ["Google (YouTube) access_denied", "youtube", { error: "access_denied" }, "cancelled"],
    ["Google (Business Profile) access_denied", "google_business_profile", { error: "access_denied" }, "cancelled"],
    ["LinkedIn user_cancelled_login", "linkedin", { error: "user_cancelled_login" }, "cancelled"],
    ["LinkedIn user_cancelled_authorize", "linkedin", { error: "user_cancelled_authorize" }, "cancelled"],
    ["LinkedIn unauthorized_scope_error", "linkedin", { error: "unauthorized_scope_error" }, "connect_failed"],
    ["Meta (Facebook Page) user_denied", "facebook_page", { error: "access_denied", error_reason: "user_denied" }, "cancelled"],
    ["Meta (Instagram) user_denied", "instagram", { error: "access_denied", error_reason: "user_denied" }, "cancelled"],
    ["Pinterest access_denied", "pinterest", { error: "access_denied" }, "cancelled"],
    ["TikTok access_denied", "tiktok", { error: "access_denied" }, "cancelled"],
    ["X denied", "x", { denied: "req-token" }, "cancelled"],
    ["TikTok server_error", "tiktok", { error: "server_error" }, "connect_failed"],
  ])("%s: the platform's answer decides the visitor's sentence, whatever code the callback chose", async (_name, platform, params, outcome) => {
    const res = await CALLBACKS[platform](refusal(platform, params));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?error=${platform}_${outcome}`);
    expect(h.create).not.toHaveBeenCalled();
    expect(res.headers.get("set-cookie")).toMatch(/^vs_connect=;/);
  });

  it("a refusal on a flow whose place is already taken still says already connected", async () => {
    h.connectionFind.mockResolvedValue({ needsReconnect: false });

    const res = await tiktokGET(refusal("tiktok", { error: "access_denied" }));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?error=tiktok_already_connected`);
  });
});

// Fix round 2: X treats only a non-empty `denied` as a refusal, and so must the wrapper.
describe("x: an empty denied parameter", () => {
  it("with a token and verifier that connect, the success passes through and the use is recorded", async () => {
    const request = linkRequest("x");
    const url = new URL(request.url);
    url.searchParams.set("denied", "");

    const res = await xGET(new NextRequest(url, { headers: { cookie: cookie() } }));

    expect(res.headers.get("location")).toBe(`${ORIGIN}/c/${TOKEN}?success=x_connected`);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.linkUpdate).toHaveBeenCalledWith({ where: { id: "link-1" }, data: { lastUsedAt: NOW } });
  });
});
