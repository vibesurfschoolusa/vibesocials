import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Platform } from "@prisma/client";

// The state-based OAuth start routes (`./<platform>/start/route.ts`): an
// unconfigured platform redirects to /settings with
// `<platform>_not_configured` (shown by lib/oauthResult.ts), never a raw JSON
// 500. Start routes only build the provider URL; nothing is fetched.
const { requireOwnerContextForOAuthStartMock } = vi.hoisted(() => ({
  requireOwnerContextForOAuthStartMock: vi.fn(),
}));

vi.mock("@/lib/workspace", () => ({
  requireOwnerContextForOAuthStart: requireOwnerContextForOAuthStartMock,
}));
// Only X's start writes (its server-side handshake row).
const { handshakeUpsertMock } = vi.hoisted(() => ({ handshakeUpsertMock: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: { oAuthHandshake: { upsert: handshakeUpsertMock, deleteMany: vi.fn(async () => ({ count: 0 })) } },
}));

import { GET as facebookPageStart } from "./facebook_page/start/route";
import { GET as gbpStart } from "./google_business_profile/start/route";
import { GET as instagramStart } from "./instagram/start/route";
import { GET as linkedinStart } from "./linkedin/start/route";
import { GET as pinterestStart } from "./pinterest/start/route";
import { GET as tiktokStart } from "./tiktok/start/route";
import { GET as xStart } from "./x/start/route";
import { GET as youtubeStart } from "./youtube/start/route";
import { NextResponse } from "next/server";

const ORIGIN = "https://app.example.com";

interface StartCase {
  platform: Platform;
  GET: (request: NextRequest) => Promise<Response>;
  /** Env vars the start route requires; each is blanked in turn. */
  env: Record<string, string>;
  authorizeHost: string;
}

const CASES: StartCase[] = [
  {
    platform: "youtube",
    GET: youtubeStart,
    env: { GOOGLE_GBP_CLIENT_ID: "g-id", YOUTUBE_REDIRECT_URI: `${ORIGIN}/api/auth/youtube/callback` },
    authorizeHost: "accounts.google.com",
  },
  {
    platform: "instagram",
    GET: instagramStart,
    env: { FACEBOOK_APP_ID: "fb-id", INSTAGRAM_REDIRECT_URI: `${ORIGIN}/api/auth/instagram/callback` },
    authorizeHost: "www.facebook.com",
  },
  {
    platform: "facebook_page",
    GET: facebookPageStart,
    env: { FACEBOOK_APP_ID: "fb-id", FACEBOOK_PAGE_REDIRECT_URI: `${ORIGIN}/api/auth/facebook_page/callback` },
    authorizeHost: "www.facebook.com",
  },
  // Already redirected before this change; kept here as the reference shape.
  {
    platform: "tiktok",
    GET: tiktokStart,
    env: { TIKTOK_CLIENT_KEY: "tt-key", TIKTOK_REDIRECT_URI: `${ORIGIN}/api/auth/tiktok/callback` },
    authorizeHost: "www.tiktok.com",
  },
  {
    platform: "linkedin",
    GET: linkedinStart,
    env: { LINKEDIN_CLIENT_ID: "li-id", LINKEDIN_REDIRECT_URI: `${ORIGIN}/api/auth/linkedin/callback` },
    authorizeHost: "www.linkedin.com",
  },
  {
    platform: "google_business_profile",
    GET: gbpStart,
    env: {
      GOOGLE_GBP_CLIENT_ID: "g-id",
      GOOGLE_GBP_REDIRECT_URI: `${ORIGIN}/api/auth/google_business_profile/callback`,
    },
    authorizeHost: "accounts.google.com",
  },
  {
    platform: "pinterest",
    GET: pinterestStart,
    env: {
      PINTEREST_APP_ID: "1234567",
      PINTEREST_APP_SECRET: "pin-secret",
      PINTEREST_REDIRECT_URI: `${ORIGIN}/api/auth/pinterest/callback`,
    },
    authorizeHost: "www.pinterest.com",
  },
];

function startRequest(platform: Platform): NextRequest {
  return new NextRequest(new URL(`/api/auth/${platform}/start`, ORIGIN));
}

beforeEach(() => {
  requireOwnerContextForOAuthStartMock.mockReset();
  requireOwnerContextForOAuthStartMock.mockResolvedValue({
    user: { id: "user-1" },
    workspace: { id: "ws-1" },
    role: "owner",
  });
  vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(CASES)("$platform OAuth start", ({ platform, GET, env, authorizeHost }) => {
  it.each(Object.keys(env))(
    "redirects to /settings?error=<platform>_not_configured when %s is missing",
    async (missing) => {
      for (const [key, value] of Object.entries(env)) {
        vi.stubEnv(key, key === missing ? "" : value);
      }

      const res = await GET(startRequest(platform));

      expect(res.status).toBe(307);
      const loc = new URL(res.headers.get("location") as string);
      expect(loc.origin).toBe(ORIGIN);
      expect(loc.pathname).toBe("/settings");
      expect(loc.searchParams.get("error")).toBe(`${platform}_not_configured`);
    },
  );

  it("redirects to the provider with a signed state when configured", async () => {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }

    const res = await GET(startRequest(platform));

    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location") as string);
    expect(loc.host).toBe(authorizeHost);
    expect(loc.searchParams.get("state")).toBeTruthy();
  });
});

// 2026-11-09: each connect asks only for what the app uses, because Meta App
// Review and Google verification reject apps that request more.
describe("requested permissions (least privilege)", () => {
  const scopesOf = async (GET: (request: NextRequest) => Promise<Response>, platform: Platform, env: Record<string, string>) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const res = await GET(startRequest(platform));
    return new URL(res.headers.get("location") as string).searchParams.get("scope") ?? "";
  };
  const envOf = (platform: Platform) => CASES.find((c) => c.platform === platform)!.env;

  // business_management: without it, GET /me/accounts returned zero Pages for a
  // Page owned by a business portfolio (checked live 2026-11-09).
  it("Facebook Page: list Pages, post, the read-engagement dependency, and business_management", async () => {
    const scope = await scopesOf(facebookPageStart, "facebook_page", envOf("facebook_page"));
    expect(scope.split(",")).toEqual([
      "pages_show_list",
      "pages_manage_posts",
      "pages_read_engagement",
      "business_management",
    ]);
  });

  it("Instagram: basic + content publish + the Page dependencies + business_management; no comments or messages", async () => {
    const scope = await scopesOf(instagramStart, "instagram", envOf("instagram"));
    expect(scope.split(",")).toEqual([
      "instagram_basic",
      "instagram_content_publish",
      "pages_show_list",
      "pages_read_engagement",
      "business_management",
    ]);
  });

  // openid: Google's tokeninfo names the account (`sub`) only for a sign-in
  // that includes it (seen live 6 Dec 2026: a 200 without `sub`), and one
  // live sign-in per Google account (googleAccount.ts) needs that name.
  it("YouTube: upload + read-only + openid, never youtube.force-ssl", async () => {
    const scope = await scopesOf(youtubeStart, "youtube", envOf("youtube"));
    expect(scope.split(" ")).toEqual([
      "https://www.googleapis.com/auth/youtube.upload",
      "https://www.googleapis.com/auth/youtube.readonly",
      "openid",
    ]);
  });

  // organizationAcls (which Pages the person administers) and the organization
  // lookup (each Page's name) need rw_organization_admin; posts, images and
  // videos need w_organization_social. The app reads no posts, so no
  // r_organization_social. LinkedIn's docs, checked 2026-11-09.
  it("LinkedIn: post as the Page, and find the Pages the person administers; nothing else", async () => {
    const scope = await scopesOf(linkedinStart, "linkedin", envOf("linkedin"));
    expect(scope.split(" ")).toEqual(["w_organization_social", "rw_organization_admin"]);
  });

  it("Google Business Profile: business.manage + openid only", async () => {
    const scope = await scopesOf(gbpStart, "google_business_profile", envOf("google_business_profile"));
    expect(scope).toBe("https://www.googleapis.com/auth/business.manage openid");
  });

  // Pinterest lists boards:write as required for POST /pins (API description
  // 5.28.0, checked 2026-11-10). No ads, catalogs or analytics scopes.
  it("Pinterest: create Pins, list boards, read the username; nothing else", async () => {
    const scope = await scopesOf(pinterestStart, "pinterest", envOf("pinterest"));
    expect(scope.split(",")).toEqual([
      "boards:read",
      "boards:write",
      "pins:read",
      "pins:write",
      "user_accounts:read",
    ]);
  });
});

describe("tiktok OAuth start: TikTok's authorization page", () => {
  it("always shows it (disable_auto_auth=1), so the user sees which account they connect", async () => {
    vi.stubEnv("TIKTOK_CLIENT_KEY", "tt-key");
    vi.stubEnv("TIKTOK_REDIRECT_URI", `${ORIGIN}/api/auth/tiktok/callback`);

    const res = await tiktokStart(startRequest("tiktok"));

    const loc = new URL(res.headers.get("location") as string);
    expect(loc.searchParams.get("disable_auto_auth")).toBe("1");
    expect(loc.searchParams.get("scope")).toBe("user.info.basic,video.publish");
  });
});

// F3 (R1 security H1): every start goes through the owner gate, which also
// refuses a page rendered for another workspace (lib/workspace.ts). When it
// refuses, the route answers with its redirect and signs no state, writes no
// handshake and calls no provider.
describe("a refused start (stale tab)", () => {
  const ALL = [...CASES, { platform: "x" as Platform, GET: xStart, env: {}, authorizeHost: "api.twitter.com" }];
  const REFUSED = `${ORIGIN}/settings?error=workspace_changed_example`;

  it.each(ALL)("$platform passes the request to the gate and returns its redirect", async ({ platform, GET, env }) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    requireOwnerContextForOAuthStartMock.mockResolvedValue(NextResponse.redirect(REFUSED));
    const request = new NextRequest(new URL(`/api/auth/${platform}/start?workspaceId=ws-2`, ORIGIN));

    const res = await GET(request);

    expect(requireOwnerContextForOAuthStartMock).toHaveBeenCalledWith(request, `${platform}_not_workspace_owner`);
    expect(res.headers.get("location")).toBe(REFUSED);
    expect(handshakeUpsertMock).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// R105-P item 1b: Facebook's Login dialog asks again for a permission the
// person declined only with auth_type=rerequest (developers.facebook.com/docs/
// facebook-login/guides/advanced/manual-flow), so a reconnect can restore it.
describe("Meta starts ask again for declined permissions", () => {
  it.each(CASES.filter((c) => c.platform === "facebook_page" || c.platform === "instagram"))(
    "$platform sends auth_type=rerequest",
    async ({ platform, GET, env }) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

      const res = await GET(startRequest(platform));

      const loc = new URL(res.headers.get("location") as string);
      expect(loc.searchParams.get("auth_type")).toBe("rerequest");
    },
  );
});
