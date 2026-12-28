import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// api/settings/route.test.ts). route.ts imports `@/lib/db` (a real
// `new PrismaClient()` requiring DATABASE_URL), `@/lib/workspace` and
// `@/server/googleReviews` at module scope, so all three must be mocked
// before route.ts is imported below.
const { findFirstMock, updateMock, getWorkspaceContextMock, refreshAccessTokenMock, checkRateLimitMock, flagRejectedTokenMock } =
  vi.hoisted(() => ({
    findFirstMock: vi.fn(),
    updateMock: vi.fn(),
    getWorkspaceContextMock: vi.fn(),
    refreshAccessTokenMock: vi.fn(),
    checkRateLimitMock: vi.fn(),
    flagRejectedTokenMock: vi.fn(),
  }));

vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: flagRejectedTokenMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { findFirst: findFirstMock, update: updateMock },
  },
}));

vi.mock("@/lib/workspace", () => ({
  getWorkspaceContext: getWorkspaceContextMock,
}));

vi.mock("@/server/googleReviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/googleReviews")>()),
  refreshAccessToken: refreshAccessTokenMock,
}));

import { GET } from "./route";

const CONTEXT = {
  user: { id: "user-1", email: "owner@example.com", name: "Owner" },
  workspace: { id: "ws-1", name: "Acme" },
  role: "owner" as const,
  memberCount: 1,
};

const CONNECTION = {
  id: "conn-1",
  workspaceId: "ws-1",
  platform: "google_business_profile",
  accessToken: "token-abc",
  refreshToken: "refresh-abc",
  expiresAt: null,
};

const originalFetch = global.fetch;

/** GET, with or without the workspace the Reviews page was rendered for (R27 lead addition). */
function list(workspaceId?: string) {
  const query = workspaceId === undefined ? "" : `?workspaceId=${encodeURIComponent(workspaceId)}`;
  return GET(new Request(`http://localhost/api/reviews/locations${query}`));
}

beforeEach(() => {
  vi.clearAllMocks();
  getWorkspaceContextMock.mockResolvedValue(CONTEXT);
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  flagRejectedTokenMock.mockResolvedValue("flagged");
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe("GET /api/reviews/locations", () => {
  it("returns 401 when there is no workspace context", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);

    const response = await list();

    expect(response.status).toBe(401);
  });

  // The reviews page renders a red "Couldn't load reviews" ErrorState for any
  // non-ok response. Having no Google Business Profile connection is the normal
  // state for every new user, not a failure — so it must come back 200 with an
  // explicit `connected: false`, which the client turns into the "Connect
  // Google Business Profile" empty state.
  it("returns 200 with connected:false when the workspace has no GBP connection", async () => {
    findFirstMock.mockResolvedValue(null);

    const response = await list();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ locations: [], connected: false });
    expect(body.error).toBeUndefined();
  });

  it("reports connected:true with no locations when Google returns no accounts", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ accounts: [] }),
    }) as unknown as typeof fetch;

    const response = await list();
    const body = await response.json();

    // R26 client-journey L3: the picker's notice, with the owner's in-place sign-in.
    expect(response.status).toBe(200);
    expect(body).toEqual({
      locations: [],
      connected: true,
      notice:
        "Google found no locations for this Google account. If your business has a listing, sign in to Google again with the account that manages it. If it doesn't have one yet, create or verify it in Google Business Profile first.",
      signIn: true,
    });
  });

  // "Ask for a review" must not take a list cut short for all there are.
  it("says when the list isn't whole: an account refused, or more pages than are read", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    let endless = false;
    let page = 0;
    global.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (!String(url).includes("/locations")) {
        return Response.json({ accounts: endless ? [{ name: "accounts/1" }] : [{ name: "accounts/1" }, { name: "accounts/2" }] });
      }
      if (!endless && String(url).includes("accounts/2")) return Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 });
      return Response.json({ locations: [{ name: "locations/9", title: "Main Street" }], ...(endless ? { nextPageToken: `p${++page}` } : {}) });
    }) as unknown as typeof fetch;
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await (await list()).json()).toMatchObject({ complete: false, notice: expect.any(String) });
    endless = true;
    const cut = await (await list()).json();
    expect(cut.complete).toBe(false);
    expect(cut.notice).toBeUndefined();
  });

  // "Ask for a review" offers an owner only the locations this workspace watches.
  it("marks the listed locations an owner doesn't watch", async () => {
    findFirstMock.mockResolvedValue({ ...CONNECTION, metadata: { watchedLocations: ["accounts/1/locations/9"] } });
    global.fetch = vi.fn().mockImplementation(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("/locations")
          ? { locations: [{ name: "locations/9", title: "Main Street" }, { name: "locations/8", title: "Another client" }] }
          : { accounts: [{ name: "accounts/1" }] },
    })) as unknown as typeof fetch;

    const { locations } = await (await list()).json();
    expect(locations).toEqual([
      { name: "accounts/1/locations/9", locationName: "Main Street", title: "Main Street" },
      { name: "accounts/1/locations/8", locationName: "Another client", title: "Another client", watched: false },
    ]);
  });

  it("reports connected:true alongside the locations it found", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes("/accounts") && !String(url).includes("/locations")) {
        return Promise.resolve({ ok: true, json: async () => ({ accounts: [{ name: "accounts/1" }] }) });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          locations: [{ name: "locations/9", title: "Main Street", storeCode: "MS" }],
        }),
      });
    }) as unknown as typeof fetch;

    const response = await list();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.connected).toBe(true);
    expect(body.locations).toHaveLength(1);
    // Bare "locations/..." names are expanded to the full resource path.
    expect(body.locations[0].name).toBe("accounts/1/locations/9");
    expect(body.locations[0].title).toBe("Main Street");
  });

  // A genuine upstream failure must still surface as an error so the page keeps
  // showing the red ErrorState with a Retry that can actually help.
  it("still returns 500 when the Google accounts call fails", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      text: async () => "upstream down",
    }) as unknown as typeof fetch;

    const response = await list();
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error).toBeTruthy();
  });

  // R25 platform-clients L2: an API 401 flags the row (the token that call
  // sent), so the card shows Reconnect; the owner keeps the in-place sign-in.
  it("a 401 flags the row and reads Reconnect, with the in-place sign-in", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    vi.spyOn(console, "error").mockImplementation(() => {});
    global.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 401 })) as unknown as typeof fetch;

    const body = await (await list()).json();

    expect(body).toEqual({
      error: "Google refused the request. Sign in to Google again with the account that manages this listing.",
      reconnect: true,
      signIn: true,
    });
    expect(flagRejectedTokenMock).toHaveBeenCalledWith(
      { id: "conn-1", accessToken: "token-abc", refreshToken: "refresh-abc" },
      "GOOGLE_API_TOKEN_REJECTED",
    );
  });

  // R25 client-journey L1: the in-place sign-in keeps the row, its numbers and the location.
  it("a 403 offers the in-place sign-in with the account that manages the business", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    vi.spyOn(console, "error").mockImplementation(() => {});
    global.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 403 })) as unknown as typeof fetch;

    expect(await (await list()).json()).toEqual({
      error:
        "Google refused access to this Business Profile account: the connected Google account may no longer manage your business. Sign in to Google again with the account that manages your business.",
      reconnect: true,
      signIn: true,
    });
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  // R12 L1: a member reads who can reconnect, and the page gets no Settings link.
  it("a member: who can reconnect when Google refuses the token", async () => {
    getWorkspaceContextMock.mockResolvedValue({ ...CONTEXT, role: "member" });
    findFirstMock.mockResolvedValue({ ...CONNECTION, metadata: { locationName: "accounts/1/locations/9" } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    global.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 401 })) as unknown as typeof fetch;

    expect(await (await list()).json()).toEqual({
      error: "Google refused the request. The workspace owner can reconnect Google Business Profile.",
    });
  });

  // JJ3 lead review: a 5xx is "try later" on every Google surface.
  it("says to try later when Google is down", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    vi.spyOn(console, "error").mockImplementation(() => {});
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      text: async () => "upstream down",
    }) as unknown as typeof fetch;

    const body = await (await list()).json();

    expect(body).toEqual({ error: "Google Business Profile isn't answering for Vibe Socials right now. Try again later." });
  });
});

// R23 client-journey L1: a Google token in its last 5 minutes is refreshed
// first (googleTokenExpiresSoon), so the account listing never runs past expiry.
describe("GET /api/reviews/locations and a token about to expire", () => {
  const MINUTE = 60 * 1000;
  const noAccounts = () =>
    (global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ accounts: [] }),
    }) as unknown as typeof fetch);
  const expiringIn = (ms: number) =>
    findFirstMock.mockResolvedValue({ ...CONNECTION, expiresAt: new Date(Date.now() + ms) });

  it("refreshes a token with 4 minutes left before asking Google", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expiringIn(4 * MINUTE);
    refreshAccessTokenMock.mockResolvedValue({ ...CONNECTION, accessToken: "fresh", expiresAt: new Date() });
    noAccounts();

    const response = await list();

    expect(response.status).toBe(200);
    expect(refreshAccessTokenMock).toHaveBeenCalledTimes(1);
    const init = vi.mocked(global.fetch).mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fresh");
  });

  it("leaves a token with 10 minutes left alone", async () => {
    expiringIn(10 * MINUTE);
    noAccounts();

    await list();

    expect(refreshAccessTokenMock).not.toHaveBeenCalled();
    const init = vi.mocked(global.fetch).mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer token-abc");
  });

  it("a failed refresh with 4 minutes left serves the request with the stored token", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expiringIn(4 * MINUTE);
    refreshAccessTokenMock.mockRejectedValue(
      Object.assign(new Error("Failed to refresh Google access token (status 503)"), {
        code: "GOOGLE_TOKEN_REFRESH_FAILED",
        status: 503,
      }),
    );
    noAccounts();

    const response = await list();

    expect(response.status).toBe(200);
    const init = vi.mocked(global.fetch).mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer token-abc");
  });

  it("a refresh Google refuses after expiry keeps today's reconnect text", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expiringIn(-MINUTE);
    refreshAccessTokenMock.mockRejectedValue(
      Object.assign(new Error("Failed to refresh Google access token (status 400)"), {
        code: "GOOGLE_TOKEN_REFRESH_FAILED",
        status: 400,
        oauthError: "invalid_grant",
      }),
    );
    noAccounts();

    const response = await list();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Google refused the request. Sign in to Google again with the account that manages this listing.",
      reconnect: true,
      signIn: true,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// Lead review (R23): a connection Google has revoked (flagged needsReconnect)
// gets the reconnect text at once, as the link route does, and Google is not asked.
describe("GET /api/reviews/locations for a connection flagged for reconnect", () => {
  it("answers with the reconnect text and asks Google nothing", async () => {
    global.fetch = vi.fn() as unknown as typeof fetch;
    findFirstMock.mockResolvedValue({ ...CONNECTION, expiresAt: new Date(Date.now() + 4 * 60 * 1000), needsReconnect: true });

    const response = await list();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Google refused the request. Sign in to Google again with the account that manages this listing.",
      reconnect: true,
      signIn: true,
    });
    expect(refreshAccessTokenMock).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

const ACCOUNTS = "https://mybusinessaccountmanagement.googleapis.com/v1/accounts";
const INFO = "https://mybusinessbusinessinformation.googleapis.com/v1";
type Page = { status?: number; body?: Record<string, unknown> };

/** Google, as a map from "<path>|<pageToken or ''>" to the page it answers. */
function google(pages: Record<string, Page>) {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    const page = pages[`${url.origin}${url.pathname}|${url.searchParams.get("pageToken") ?? ""}`];
    if (!page) throw new Error(`unexpected request ${url.toString()}`);
    return Response.json(page.body ?? {}, { status: page.status ?? 200 });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const shop = (id: number) => ({ name: `locations/${id}`, title: `Shop ${id}` });

// R25 client-journey M1: the Reviews list is the same paged listing as the
// Settings picker: every page of accounts and of locations, 100 a page.
describe("GET /api/reviews/locations lists every page", () => {
  function twoPagesEach() {
    return google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }], nextPageToken: "a2" } },
      [`${ACCOUNTS}|a2`]: { body: { accounts: [{ name: "accounts/2" }] } },
      [`${INFO}/accounts/1/locations|`]: { body: { locations: [shop(1)] } },
      [`${INFO}/accounts/2/locations|`]: { body: { locations: [shop(2)], nextPageToken: "l2" } },
      [`${INFO}/accounts/2/locations|l2`]: { body: { locations: [shop(3)] } },
    });
  }

  it("two pages of accounts and two of locations: all listed, 100 locations a page", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    const fetchMock = twoPagesEach();

    const body = await (await list()).json();

    expect(body).toEqual({
      connected: true,
      locations: [
        { name: "accounts/1/locations/1", locationName: "Shop 1", title: "Shop 1" },
        { name: "accounts/2/locations/2", locationName: "Shop 2", title: "Shop 2" },
        { name: "accounts/2/locations/3", locationName: "Shop 3", title: "Shop 3" },
      ],
    });
    const locationCalls = fetchMock.mock.calls
      .map(([u]) => new URL(String(u)))
      .filter((u) => u.pathname.endsWith("/locations"));
    expect(locationCalls.map((u) => u.searchParams.get("pageSize"))).toEqual(["100", "100", "100"]);
    for (const call of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(call[1].signal).toBeInstanceOf(AbortSignal);
    }
  });

  // R25 client-journey L3: a member sees only the workspace's saved location.
  it("a member sees only the saved location, found on the second page", async () => {
    getWorkspaceContextMock.mockResolvedValue({ ...CONTEXT, role: "member" });
    findFirstMock.mockResolvedValue({ ...CONNECTION, metadata: { locationName: "accounts/2/locations/3" } });
    twoPagesEach();

    const body = await (await list()).json();

    expect(body).toEqual({
      connected: true,
      locations: [{ name: "accounts/2/locations/3", locationName: "Shop 3", title: "Shop 3" }],
    });
  });

  it("the owner sees every location, whatever is saved", async () => {
    findFirstMock.mockResolvedValue({ ...CONNECTION, metadata: { locationName: "accounts/2/locations/3" } });
    twoPagesEach();

    expect((await (await list()).json()).locations).toHaveLength(3);
  });

  it("a member with no saved location sees none, and is told who chooses it", async () => {
    getWorkspaceContextMock.mockResolvedValue({ ...CONTEXT, role: "member" });
    findFirstMock.mockResolvedValue(CONNECTION);
    twoPagesEach();

    const body = await (await list()).json();

    expect(body.locations).toEqual([]);
    expect(body.notice).toBe(
      "The workspace owner hasn't chosen this workspace's Google location yet. Its reviews show here once they have.",
    );
  });
});

// R25 platform-clients L1 / new-customer L4: an account whose locations could
// not be read is said, never "doesn't have any locations yet".
describe("GET /api/reviews/locations when accounts could not be read", () => {
  it("one account of two failing: the rest are listed, with the notice", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }, { name: "accounts/2" }] } },
      [`${INFO}/accounts/1/locations|`]: { status: 503 },
      [`${INFO}/accounts/2/locations|`]: { body: { locations: [shop(2)] } },
    });

    const body = await (await list()).json();

    expect(body.locations).toHaveLength(1);
    expect(body.notice).toBe(
      "Google didn't send the locations of some of your Business Profile accounts. Reload this page in a minute to see them all.",
    );
  });

  it("the only account failing: the whole-list error, not an empty list", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }] } },
      [`${INFO}/accounts/1/locations|`]: { status: 503 },
    });

    const response = await list();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "Google Business Profile isn't answering for Vibe Socials right now. Try again later.",
    });
  });

  it("the only account refusing access: the access answer, with the in-place sign-in", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }] } },
      [`${INFO}/accounts/1/locations|`]: { status: 403 },
    });

    const body = await (await list()).json();

    expect(body).toMatchObject({ reconnect: true, signIn: true });
    expect(body.error).toMatch(/^Google refused access to this Business Profile account/);
  });
});

// R25 security-billing L1: Google counts quota per project, so each person is limited.
describe("GET /api/reviews/locations rate limit", () => {
  it("over the limit: 429, and Google is not asked", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 9 });
    global.fetch = vi.fn() as unknown as typeof fetch;

    const response = await list();

    expect(response.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith({ userId: "user-1", route: "reviews/locations", limit: 60, windowMs: 300_000 });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(findFirstMock).not.toHaveBeenCalled();
  });
});

// R25 lead review: a member with no saved location is answered without asking Google.
describe("GET /api/reviews/locations for a member with no saved location", () => {
  it("lists nothing and asks Google nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue({ ...CONTEXT, role: "member" });
    findFirstMock.mockResolvedValue(CONNECTION);
    global.fetch = vi.fn() as unknown as typeof fetch;

    const body = await (await list()).json();

    expect(body).toEqual({
      locations: [],
      connected: true,
      notice: "The workspace owner hasn't chosen this workspace's Google location yet. Its reviews show here once they have.",
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// R26 client-journey L2 / security-billing L2: a member reads who can fix it.
describe("GET /api/reviews/locations for a member whose saved location isn't listed", () => {
  const MEMBER = { ...CONTEXT, role: "member" as const };
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getWorkspaceContextMock.mockResolvedValue(MEMBER);
  });

  it("a complete list without it: the saved-not-listed notice", async () => {
    findFirstMock.mockResolvedValue({ ...CONNECTION, metadata: { locationName: "accounts/9/locations/9" } });
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }] } },
      [`${INFO}/accounts/1/locations|`]: { body: { locations: [shop(1)] } },
    });

    expect(await (await list()).json()).toEqual({
      locations: [],
      connected: true,
      notice:
        "This workspace's saved Google location isn't one the connected Google account manages. The workspace owner can choose the location again.",
    });
  });

  it("an account refusing access, the saved one not found: the member's wording of the notice", async () => {
    findFirstMock.mockResolvedValue({ ...CONNECTION, metadata: { locationName: "accounts/9/locations/9" } });
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }, { name: "accounts/2" }] } },
      [`${INFO}/accounts/1/locations|`]: { status: 403 },
      [`${INFO}/accounts/2/locations|`]: { body: { locations: [shop(2)] } },
    });

    const body = await (await list()).json();

    expect(body.locations).toEqual([]);
    expect(body.notice).toBe(
      "Google refused access to some of the connected Google account's Business Profile accounts, so their locations aren't listed. The workspace owner can check in Google Business Profile that the account still manages them.",
    );
    expect(body.notice).not.toMatch(/Check in Google Business Profile that this Google account/);
  });
});

// R26 client-journey L2: a saved store code two listed locations share names neither.
describe("GET /api/reviews/locations and a saved store code two locations share", () => {
  function sharedCode() {
    findFirstMock.mockResolvedValue({ ...CONNECTION, metadata: { locationName: "001" } });
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }, { name: "accounts/2" }] } },
      [`${INFO}/accounts/1/locations|`]: { body: { locations: [{ ...shop(1), storeCode: "001" }] } },
      [`${INFO}/accounts/2/locations|`]: { body: { locations: [{ ...shop(2), storeCode: "001" }] } },
    });
  }

  it("the owner: every location, and to choose it from the list in Settings", async () => {
    sharedCode();

    const body = await (await list()).json();

    expect(body.locations).toHaveLength(2);
    expect(body.notice).toBe(
      "This workspace's saved store code matches more than one Google location, so its reviews can't be told apart. Choose the location from the list in Settings.",
    );
  });

  it("a member: none, and that the owner can choose it", async () => {
    getWorkspaceContextMock.mockResolvedValue({ ...CONTEXT, role: "member" });
    sharedCode();

    expect(await (await list()).json()).toEqual({
      locations: [],
      connected: true,
      notice:
        "This workspace's saved store code matches more than one Google location, so its reviews can't be told apart. The workspace owner can choose the location from the list.",
    });
  });
});

// R26 client-journey L4: same-named branches are told apart by their address.
describe("GET /api/reviews/locations sends each location's address and store code", () => {
  it("both pass through from the shared listing", async () => {
    findFirstMock.mockResolvedValue(CONNECTION);
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/1" }] } },
      [`${INFO}/accounts/1/locations|`]: {
        body: {
          locations: [
            { name: "locations/1", title: "Joe's Pizza", storeCode: "J1", storefrontAddress: { addressLines: ["1 Main St"], locality: "Dania" } },
            { name: "locations/2", title: "Joe's Pizza", storefrontAddress: { addressLines: ["9 Beach Rd"], locality: "Hollywood" } },
          ],
        },
      },
    });

    expect((await (await list()).json()).locations).toEqual([
      { name: "accounts/1/locations/1", locationName: "Joe's Pizza", title: "Joe's Pizza", storeCode: "J1", address: "1 Main St, Dania" },
      { name: "accounts/1/locations/2", locationName: "Joe's Pizza", title: "Joe's Pizza", address: "9 Beach Rd, Hollywood" },
    ]);
  });
});

// R26 platform-clients L1: the listing ran past the stored token's expiry after
// a failed early refresh; its 401 is refreshed once and listed again.
describe("GET /api/reviews/locations and a 401 on a token that ran out on the way", () => {
  const MINUTE = 60 * 1000;
  afterEach(() => vi.useRealTimers());

  it("refreshes once and lists again with the new token: nothing flagged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    findFirstMock.mockResolvedValue({ ...CONNECTION, expiresAt: new Date(Date.now() + MINUTE) });
    refreshAccessTokenMock
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY" }))
      .mockResolvedValueOnce({ ...CONNECTION, accessToken: "fresh", expiresAt: new Date(Date.now() + 60 * MINUTE) });
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (new Headers(init?.headers).get("Authorization") === "Bearer token-abc") {
        vi.setSystemTime(Date.now() + 2 * MINUTE);
        return new Response("{}", { status: 401 });
      }
      return Response.json({ accounts: [] });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const response = await list();

    expect(response.status).toBe(200);
    expect((await response.json()).connected).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });
});

// R27 lead addition: a tab drawn for one workspace never lists another's
// locations (an agency login lists every client's). A missing id is an old
// page, which keeps working until it reloads.
describe("GET /api/reviews/locations: the page's workspace", () => {
  it("another workspace's id: 409 WORKSPACE_CHANGED, no connection read and nothing asked of Google", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const response = await list("ws-other");

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED", error: expect.any(String) });
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["the active workspace's id", "ws-1"],
    ["no id (an old page)", undefined],
  ])("%s: answers as today", async (_label, workspaceId) => {
    findFirstMock.mockResolvedValue(null);

    const response = await list(workspaceId);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ locations: [], connected: false });
  });
});
