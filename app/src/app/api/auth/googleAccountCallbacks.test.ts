import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R115-G: the YouTube and Business Profile callbacks read which Google account
 * signed in (tokeninfo `sub`) and hand it to the one save, which keeps it in the
 * connection's metadata and shares the new refresh token with that account's
 * other connections. Owner-made and link-made alike; tokeninfo failing never
 * fails the connect.
 */

const h = vi.hoisted(() => ({ save: vi.fn(), fetch: vi.fn(), link: { current: null as unknown } }));

vi.mock("@/server/connections/saveConnection", () => ({ saveSocialConnection: h.save }));
vi.mock("@/lib/oauthCallbackGuard", () => ({
  guardOAuthCallbackSession: vi.fn(async () => null),
  oauthCallbackFailed: vi.fn(({ error }: { error: unknown }) => {
    throw error;
  }),
}));
vi.mock("@/lib/oauthState", () => ({ verifyOAuthState: () => ({ valid: true, userId: "user-1", workspaceId: "ws-2" }) }));
vi.mock("@/lib/workspace", () => ({ isWorkspaceOwner: vi.fn(async () => true) }));
vi.mock("@/server/connectLink/callback", () => ({
  withConnectLink:
    (_platform: string, handler: (request: NextRequest, link: unknown) => Promise<Response>) =>
    (request: NextRequest) =>
      handler(request, h.link.current),
}));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { GOOGLE_BUSINESS_PROFILE_SCOPES, YOUTUBE_SCOPES } from "@/lib/oauthScopes";
import { GOOGLE_TOKENINFO_URL } from "@/server/platforms/googleAccount";

import { GET as gbpGET } from "./google_business_profile/callback/route";
import { GET as youtubeGET } from "./youtube/callback/route";

const ORIGIN = "https://app.example.com";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function provider(tokeninfo: () => Response) {
  return async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith(GOOGLE_TOKENINFO_URL)) return tokeninfo();
    if (url.includes("youtube/v3/channels")) return json({ items: [{ id: "chan-1", snippet: { title: "My Channel" } }] });
    return json({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 3600,
      token_type: "Bearer",
      scope: [...YOUTUBE_SCOPES, ...GOOGLE_BUSINESS_PROFILE_SCOPES].join(" "),
    });
  };
}

const CALLBACKS = [
  { platform: "youtube", GET: youtubeGET },
  { platform: "google_business_profile", GET: gbpGET },
] as const;

function request(platform: string) {
  return new NextRequest(`${ORIGIN}/api/auth/${platform}/callback?code=abc&state=signed`);
}

beforeEach(() => {
  h.save.mockReset();
  h.fetch.mockReset();
  h.save.mockResolvedValue({ ok: true });
  h.link.current = null;
  vi.stubGlobal("fetch", h.fetch);
  vi.stubEnv("GOOGLE_GBP_CLIENT_ID", "g-id");
  vi.stubEnv("GOOGLE_GBP_CLIENT_SECRET", "g-secret");
  vi.stubEnv("GOOGLE_GBP_REDIRECT_URI", `${ORIGIN}/api/auth/google_business_profile/callback`);
  vi.stubEnv("YOUTUBE_REDIRECT_URI", `${ORIGIN}/api/auth/youtube/callback`);
  for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(CALLBACKS)("$platform callback: the Google account signed in to", ({ platform, GET }) => {
  it("owner-made: reads the account id with the new access token and hands it to the save", async () => {
    h.fetch.mockImplementation(provider(() => json({ sub: "g-1" })));
    const res = await GET(request(platform));
    expect(res.headers.get("location")).toContain(`success=${platform}_connected`);
    const tokeninfo = h.fetch.mock.calls.map(([input]) => new URL(String(input))).find((url) => String(url).startsWith(GOOGLE_TOKENINFO_URL));
    expect(tokeninfo?.searchParams.get("access_token")).toBe("new-access");
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0][0]).toMatchObject({ platform, googleAccountId: "g-1", viaConnectLink: false });
    expect(h.save.mock.calls[0][0].create).toMatchObject({ refreshToken: "new-refresh" });
  });

  it("link-made: the same account id goes with the connect link's save", async () => {
    h.link.current = { id: "link-1", nonce: "n", userId: "user-1", workspaceId: "ws-2" };
    h.fetch.mockImplementation(provider(() => json({ sub: "g-1" })));
    await GET(request(platform));
    expect(h.save.mock.calls[0][0]).toMatchObject({ platform, googleAccountId: "g-1", viaConnectLink: true });
  });

  // R115: YouTube's daily allowance for the app used up: the page says when to
  // try again instead of "try again" (only YouTube reads its channel here).
  if (platform === "youtube") {
    it("the channel read refused for YouTube's daily allowance: redirects with the allowance code, nothing saved", async () => {
      const base = provider(() => json({ sub: "g-1" }));
      h.fetch.mockImplementation(async (input: string | URL) =>
        String(input).includes("youtube/v3/channels")
          ? json({ error: { code: 403, errors: [{ reason: "quotaExceeded" }] } }, 403)
          : base(input),
      );
      const res = await GET(request(platform));
      expect(res.headers.get("location")).toContain("error=youtube_quota_used_up");
      expect(h.save).not.toHaveBeenCalled();
    });
  }

  it.each([
    ["a 400 (definitely no id)", () => json({ error: "invalid_token" }, 400)],
    ["a 503 (transient)", () => json({}, 503)],
  ])("tokeninfo %s: the connect still succeeds, with no account id (nothing shared)", async (_label, tokeninfo) => {
    h.fetch.mockImplementation(provider(tokeninfo));
    const res = await GET(request(platform));
    expect(res.headers.get("location")).toContain(`success=${platform}_connected`);
    expect(h.save.mock.calls[0][0]).toMatchObject({ platform, googleAccountId: null });
  });
});
