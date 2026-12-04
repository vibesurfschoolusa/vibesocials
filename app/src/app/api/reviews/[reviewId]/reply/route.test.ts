import { beforeEach, describe, expect, it, vi } from "vitest";

// F7 (R1-security L5): the reply route sent body.reviewName to Google unchecked.
const { getWorkspaceContextMock, findFirstMock, replyToReviewMock, fetchReviewMock, listGbpLocationsMock, checkRateLimitMock, flagRejectedTokenMock } =
  vi.hoisted(() => ({
    fetchReviewMock: vi.fn(),
    getWorkspaceContextMock: vi.fn(),
    findFirstMock: vi.fn(),
    replyToReviewMock: vi.fn(),
    listGbpLocationsMock: vi.fn(),
    checkRateLimitMock: vi.fn(),
    flagRejectedTokenMock: vi.fn(),
  }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: flagRejectedTokenMock,
}));
// The one paged listing the Reviews page and the Settings picker share (R25 M1).
vi.mock("@/app/api/connections/google_business_profile/gbpLocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/connections/google_business_profile/gbpLocations")>()),
  listGbpLocationsWithToken: listGbpLocationsMock,
}));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
const { accessBlockMock } = vi.hoisted(() => ({ accessBlockMock: vi.fn<(context: unknown) => Response | null>(() => null) }));
vi.mock("@/lib/workspaceStatus", () => ({ accessBlockResponse: (context: unknown) => accessBlockMock(context) }));
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findFirst: findFirstMock } } }));
vi.mock("@/server/googleReviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/googleReviews")>()),
  replyToReview: replyToReviewMock,
  fetchReview: fetchReviewMock,
  refreshAccessToken: vi.fn(),
}));

import {
  GOOGLE_REFUSED_MEMBER_MESSAGE,
  GOOGLE_REFUSED_MESSAGE,
  MEMBER_OTHER_LOCATION_MESSAGE,
  refreshAccessToken,
} from "@/server/googleReviews";

import { POST } from "./route";

function post(body: Record<string, unknown>): Promise<Response> {
  return POST(
    new Request("http://localhost/api/reviews/r1/reply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // R27 security-billing L1: the page sends the workspace it was rendered for.
      body: JSON.stringify({ workspaceId: "ws-1", ...body }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  getWorkspaceContextMock.mockResolvedValue({ user: { id: "u1" }, workspace: { id: "ws-1" }, role: "member" });
  findFirstMock.mockResolvedValue({
    id: "c1",
    accessToken: "tok",
    refreshToken: "ref",
    expiresAt: null,
    metadata: { locationName: "accounts/1/locations/2" },
  });
  replyToReviewMock.mockResolvedValue({ comment: "Thanks", updateTime: "2026-11-14T00:00:00Z" });
  listGbpLocationsMock.mockResolvedValue(listing([listed("accounts/1/locations/2", "FTL-01"), listed("accounts/1/locations/5")]));
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  flagRejectedTokenMock.mockResolvedValue("flagged");
  accessBlockMock.mockImplementation(() => null);
});

const OWNER = { user: { id: "u1" }, workspace: { id: "ws-1" }, role: "owner" };

function listed(resourceName: string, storeCode: string | null = null) {
  return { resourceName, title: "Shop", storeCode, address: null, accountName: "A" };
}

function listing(locations: ReturnType<typeof listed>[], complete = true) {
  return {
    ok: true,
    locations,
    complete,
    unread: { access: false, failed: !complete },
    refusedOnly: false,
  };
}

describe("POST /api/reviews/[reviewId]/reply", () => {
  it("posts a reply to a review's resource name", async () => {
    const response = await post({ comment: " Thanks ", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledWith("tok", "accounts/1/locations/2/reviews/r1", "Thanks");
  });

  // R27 security-billing L1: a tab rendered for another workspace never posts
  // through the cookie's connection.
  it("refuses a workspaceId that is not the active workspace: 409, no connection read, nothing sent to Google", async () => {
    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1", workspaceId: "ws-other" });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED", error: expect.any(String) });
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(listGbpLocationsMock).not.toHaveBeenCalled();
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  // R28 client-journey L6: a tab drawn for another workspace gets the Reload
  // notice, not the cookie's workspace's pause.
  it("checks the page's workspace before the pause: 409 for another workspace's tab, the pause for its own", async () => {
    const paused = () => Response.json({ error: "This workspace is paused.", code: "WORKSPACE_PAUSED" }, { status: 403 });
    accessBlockMock.mockImplementation(paused);

    const other = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1", workspaceId: "ws-other" });
    expect(other.status).toBe(409);
    await expect(other.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });

    const own = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });
    expect(own.status).toBe(403);
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  // R28 client-journey L3: removed while Reviews is open; the step, by role.
  it.each([
    [
      "member",
      "Google Business Profile was disconnected from this workspace. Copy your reply. The workspace owner can connect Google Business Profile again; then reload this page.",
    ],
    ["owner", "Google Business Profile was disconnected, maybe in another tab. Copy your reply, then reload this page and connect it again."],
  ] as const)("no connection any more (%s): 404, copy the typed reply before the reload", async (role, sentence) => {
    getWorkspaceContextMock.mockResolvedValue({ ...OWNER, role });
    findFirstMock.mockResolvedValue(null);

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: sentence });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  // A page open from before the release sends no id: it replies as today until reloaded.
  it("without the page's workspaceId (an old page): replies as today", async () => {
    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1", workspaceId: undefined });

    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledWith("tok", "accounts/1/locations/2/reviews/r1", "Thanks");
  });

  it.each([
    "accounts/1/locations/2/reviews/r1/../../../../v1/other",
    "accounts/1/locations/2",
    "https://example.test/x",
  ])("answers 404 and sends nothing for %j", async (reviewName) => {
    const response = await post({ comment: "Thanks", reviewName });

    expect(response.status).toBe(404);
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  // R25 platform-clients L2: an API 401 flags the row, so the card shows Reconnect.
  it("a 401 on the reply flags the row and reads Reconnect, with the in-place sign-in", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);
    replyToReviewMock.mockRejectedValue(Object.assign(new Error("Failed (status 401)"), { status: 401 }));

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    await expect(response.json()).resolves.toEqual({ error: GOOGLE_REFUSED_MESSAGE, reconnect: true, signIn: true, code: "RECONNECT_REQUIRED" });
    expect(flagRejectedTokenMock).toHaveBeenCalledWith(
      { id: "c1", accessToken: "tok", refreshToken: "ref" },
      "GOOGLE_API_TOKEN_REJECTED",
    );
  });

  // R25 pages L5: a review deleted on Google never takes a reply.
  it("a 404 on the reply says the review is gone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    replyToReviewMock.mockRejectedValue(
      Object.assign(new Error("Failed (status 404)"), { status: 404, code: "GBP_REVIEWS_REPLY_FAILED" }),
    );

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    await expect(response.json()).resolves.toEqual({ error: "This review is no longer on Google. Reload the page.", code: "GBP_REVIEW_GONE" });
  });

  // R80: the page now sends what the card showed, so the review is read before
  // the reply; a review deleted since answers that READ with a 404.
  it("a 404 on the read before the reply says the review is gone, and nothing is sent", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchReviewMock.mockRejectedValue(
      Object.assign(new Error("Failed (status 404)"), { status: 404, code: "GBP_REVIEW_FETCH_FAILED" }),
    );

    const response = await post({
      comment: "Thanks",
      reviewName: "accounts/1/locations/2/reviews/r1",
      shownReply: null,
      shownUpdateTime: "2026-12-01T10:00:00Z",
    });

    await expect(response.json()).resolves.toEqual({ error: "This review is no longer on Google. Reload the page.", code: "GBP_REVIEW_GONE" });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  // R25 lead review: an access refusal and a stale store code can't work on a
  // retry either; their status and text stay, with the kind's code.
  it("an access refusal and a stale store code carry their codes, with status and text as before", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    replyToReviewMock.mockRejectedValue(Object.assign(new Error("Failed (status 403)"), { status: 403, googleReasons: [] }));
    let response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });
    expect(response.status).toBe(500);
    expect((await response.json()).code).toBe("GBP_ACCESS_REFUSED");

    listGbpLocationsMock.mockResolvedValue({ ok: false, kind: "chooseAgain" });
    response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });
    expect(response.status).toBe(500);
    expect((await response.json()).code).toBe("GBP_CHOOSE_LOCATION_AGAIN");
  });

  // R25 security-billing L1: replies are limited per person, 20 every 5 minutes.
  it("over the limit: 429, and Google is not asked", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 5 });

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith({ userId: "u1", route: "reviews/reply", limit: 20, windowMs: 300_000 });
    expect(listGbpLocationsMock).not.toHaveBeenCalled();
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  // R25 client-journey M1: the check uses the one paged listing, with the token as sent.
  it("checks the location against the shared paged listing", async () => {
    await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(listGbpLocationsMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "c1", accessToken: "tok", refreshToken: "ref" }),
      "POST /api/reviews/[reviewId]/reply",
    );
  });

  it("gives a plain sentence for any other failure", async () => {
    replyToReviewMock.mockRejectedValue(new SyntaxError("Unexpected token < in JSON"));

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    await expect(response.json()).resolves.toEqual({ error: "Couldn't post your reply. Try again in a minute." });
  });

  // JJ3 lead review: no answer from Google is "try later" on every Google surface.
  it("no answer from Google says to try later", async () => {
    replyToReviewMock.mockRejectedValue(new TypeError("fetch failed"));

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    await expect(response.json()).resolves.toEqual({ error: "Google Business Profile isn't answering for Vibe Socials right now. Try again later." });
  });

  // R48 platform: the PUT was sent and its answer was lost, so the reply may be
  // live. The sentence says so and that posting again replaces it; no final
  // code, so the dialog stays open for Post reply.
  it("a reply whose answer was lost says it may have been posted, and posting again replaces it", async () => {
    const { GBP_REPLY_UNCONFIRMED_CODE, REPLY_MAY_BE_POSTED_MESSAGE } = await import("@/server/googleReviews");
    replyToReviewMock.mockRejectedValue(
      Object.assign(new Error(REPLY_MAY_BE_POSTED_MESSAGE), { code: GBP_REPLY_UNCONFIRMED_CODE }),
    );

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: REPLY_MAY_BE_POSTED_MESSAGE });
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  // Coordinator (b): the review's location must be one this connection's Google account lists.
  it("an owner replies on any location the account lists, not only the one saved in Settings", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/5/reviews/r9" });

    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledWith("tok", "accounts/1/locations/5/reviews/r9", "Thanks");
  });

  // R25 client-journey L3: a member answers only the workspace's own saved location.
  it("a member replying on another listed location is refused, and nothing is sent", async () => {
    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/5/reviews/r9" });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: MEMBER_OTHER_LOCATION_MESSAGE });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("the saved location on Google's second page is found and answered", async () => {
    listGbpLocationsMock.mockResolvedValue(
      listing([...Array.from({ length: 100 }, (_, i) => listed(`accounts/1/locations/${100 + i}`)), listed("accounts/1/locations/2")]),
    );

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(200);
  });

  it("works when Settings saved a store code instead of a resource name", async () => {
    findFirstMock.mockResolvedValue({ id: "c1", accessToken: "tok", expiresAt: null, metadata: { locationName: "FTL-01" } });

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledTimes(1);
  });

  // R32 client-journey L6: the review exists; the connected Google account (maybe
  // signed in again in another tab) no longer manages its location. Not "Review
  // not found": what happened, and the step by role (an owner's in-place sign-in).
  it.each([
    [
      "owner",
      {
        error:
          "The connected Google account no longer manages this location, so your reply wasn't posted. Sign in to Google again with the account that manages it, then post your reply again.",
        reconnect: true,
        signIn: true,
        code: "GBP_ACCESS_REFUSED",
      },
    ],
    [
      "member",
      {
        error:
          "The connected Google account no longer manages this location, so your reply wasn't posted. Copy your reply. The workspace owner can sign in to Google again with the account that manages it.",
        code: "GBP_ACCESS_REFUSED",
      },
    ],
  ] as const)("a location the complete listing leaves out (%s): 403 with the sign-in step, and no reply sent", async (role, body) => {
    getWorkspaceContextMock.mockResolvedValue({ ...OWNER, role });
    const response = await post({ comment: "Thanks", reviewName: "accounts/7/locations/99/reviews/r1" });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual(body);
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("does not list locations for a malformed name", async () => {
    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2" });

    expect(response.status).toBe(404);
    expect(listGbpLocationsMock).not.toHaveBeenCalled();
  });

  it("gives a plain error and sends no reply when the listing fails", async () => {
    listGbpLocationsMock.mockResolvedValue({ ok: false, kind: "tryLater" });

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Google Business Profile isn't answering for Vibe Socials right now. Try again later." });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("gives a plain error, not a 404, when an account's locations could not be read", async () => {
    listGbpLocationsMock.mockResolvedValue(listing([listed("accounts/1/locations/5")], false));

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Couldn't post your reply. Try again in a minute." });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("says Reconnect when Google refused the token while listing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);
    listGbpLocationsMock.mockResolvedValue({ ok: false, kind: "reconnect" });

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    await expect(response.json()).resolves.toEqual({ error: GOOGLE_REFUSED_MESSAGE, reconnect: true, signIn: true, code: "RECONNECT_REQUIRED" });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });
});

// R12 L1: a member may reply, but only an owner can reconnect.
describe("POST /api/reviews/[reviewId]/reply for a member", () => {
  it("Google refuses the token: who can reconnect, no Settings link", async () => {
    replyToReviewMock.mockRejectedValue(Object.assign(new Error("Failed (status 401)"), { status: 401 }));

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    await expect(response.json()).resolves.toEqual({ error: GOOGLE_REFUSED_MEMBER_MESSAGE, code: "RECONNECT_REQUIRED" });
  });
});

// R17-client-journey addendum L1: Google's ReviewReply.comment "The maximum
// length is 4096 bytes." (lead checked Google's docs, 2026-11-15).
describe("POST /api/reviews/[reviewId]/reply and Google's length limit", () => {
  const reviewName = "accounts/1/locations/2/reviews/r1";
  const TOO_LONG =
    "Your reply is too long for Google. Google allows 4,096 bytes, about 4,000 characters (emoji and accented letters count more). Shorten it and try again.";

  it("sends a reply of exactly 4096 bytes", async () => {
    const comment = "a".repeat(4096);
    const response = await post({ comment, reviewName });

    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledWith("tok", reviewName, comment);
  });

  it("refuses 4097 bytes with a plain 400 and sends nothing to Google", async () => {
    const response = await post({ comment: "a".repeat(4097), reviewName });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: TOO_LONG });
    expect(replyToReviewMock).not.toHaveBeenCalled();
    expect(listGbpLocationsMock).not.toHaveBeenCalled();
  });

  it("refuses a reply under 4096 characters but over 4096 bytes", async () => {
    const comment = `${"é".repeat(2000)} ${"😀".repeat(30)}`;
    expect(Array.from(comment).length).toBeLessThan(4096);

    const response = await post({ comment, reviewName });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: TOO_LONG });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("counts the trimmed reply, as sent", async () => {
    const response = await post({ comment: `  ${"a".repeat(4096)}  `, reviewName });

    expect(response.status).toBe(200);
  });

  it("still refuses an empty reply as before", async () => {
    const response = await post({ comment: "   ", reviewName });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Reply comment is required" });
  });

  it("keeps today's message when Google answers 400 for another reason", async () => {
    replyToReviewMock.mockRejectedValue(Object.assign(new Error("Failed (status 400)"), { status: 400 }));

    const response = await post({ comment: "Thanks", reviewName });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Couldn't post your reply. Try again in a minute." });
  });
});

// R23 client-journey L1: a Google token in its last 5 minutes is refreshed
// first (googleTokenExpiresSoon), so a long listing never runs past expiry.
describe("POST /api/reviews/[reviewId]/reply and a token about to expire", () => {
  const MINUTE = 60 * 1000;
  const expiringIn = (ms: number) =>
    findFirstMock.mockResolvedValue({
      id: "c1",
      accessToken: "tok",
      expiresAt: new Date(Date.now() + ms),
      metadata: { locationName: "accounts/1/locations/2" },
    });

  it("refreshes a token with 4 minutes left before asking Google", async () => {
    expiringIn(4 * MINUTE);
    vi.mocked(refreshAccessToken).mockResolvedValue({ accessToken: "fresh" } as never);

    await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(listGbpLocationsMock.mock.calls[0][0].accessToken).toBe("fresh");
  });

  it("leaves a token with 10 minutes left alone", async () => {
    expiringIn(10 * MINUTE);

    await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(listGbpLocationsMock.mock.calls[0][0].accessToken).toBe("tok");
  });

  it("a failed refresh with 4 minutes left serves the request with the stored token", async () => {
    expiringIn(4 * MINUTE);
    vi.mocked(refreshAccessToken).mockRejectedValue(
      Object.assign(new Error("Failed to refresh Google access token (status 503)"), {
        code: "GOOGLE_TOKEN_REFRESH_FAILED",
        status: 503,
      }),
    );

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(200);
    expect(listGbpLocationsMock.mock.calls[0][0].accessToken).toBe("tok");
  });

  it("a refresh Google refuses after expiry keeps today's reconnect text", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);
    expiringIn(-MINUTE);
    vi.mocked(refreshAccessToken).mockRejectedValue(
      Object.assign(new Error("Failed to refresh Google access token (status 400)"), {
        code: "GOOGLE_TOKEN_REFRESH_FAILED",
        status: 400,
        oauthError: "invalid_grant",
      }),
    );

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: GOOGLE_REFUSED_MESSAGE, reconnect: true, signIn: true, code: "RECONNECT_REQUIRED" });
    expect(listGbpLocationsMock).not.toHaveBeenCalled();
  });
});

// Lead review (R23): a connection Google has revoked (flagged needsReconnect)
// gets the reconnect text at once, as the link route does, and Google is not asked.
describe("POST /api/reviews/[reviewId]/reply for a connection flagged for reconnect", () => {
  it("answers with the reconnect text and asks Google nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);
    findFirstMock.mockResolvedValue({
      id: "c1",
      accessToken: "tok",
      expiresAt: new Date(Date.now() + 4 * 60 * 1000),
      needsReconnect: true,
      metadata: { locationName: "accounts/1/locations/2" },
    });

    const response = await post({ comment: "Thanks", reviewName: "accounts/1/locations/2/reviews/r1" });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: GOOGLE_REFUSED_MESSAGE, reconnect: true, signIn: true, code: "RECONNECT_REQUIRED" });
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(listGbpLocationsMock).not.toHaveBeenCalled();
  });
});

// R26 platform-clients L1: a 401 on a token that ran out on the way (the early
// refresh had failed) is refreshed once and the reply sent once more.
describe("POST /api/reviews/[reviewId]/reply and a 401 on a token that ran out on the way", () => {
  it("refreshes once and replies with the new token: nothing flagged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      findFirstMock.mockResolvedValue({
        id: "c1",
        accessToken: "tok",
        refreshToken: "ref",
        expiresAt: new Date(Date.now() + 60 * 1000),
        metadata: { locationName: "accounts/1/locations/2" },
      });
      vi.mocked(refreshAccessToken)
        .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "CONNECTION_REFRESH_BUSY" }))
        .mockResolvedValueOnce({ id: "c1", accessToken: "fresh", refreshToken: "ref", expiresAt: new Date(Date.now() + 3_600_000) } as never);
      replyToReviewMock.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 2 * 60 * 1000);
        throw Object.assign(new Error("401"), { status: 401, code: "GBP_REVIEWS_REPLY_FAILED" });
      });

      const response = await post({ comment: "Thanks!", reviewName: "accounts/1/locations/2/reviews/r1" });

      expect(response.status).toBe(200);
      expect(replyToReviewMock.mock.calls.map(([token]) => token)).toEqual(["tok", "fresh"]);
      expect(flagRejectedTokenMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// R79-O: a reply is a PUT that replaces any reply, and the Reviews page never
// reloads, so posting from a card loaded in the morning overwrote a reply a
// teammate (or someone in Google) posted at 10:00. The card sends what it
// showed; the route reads the review once and refuses if it has moved on.
describe("POST /api/reviews/[reviewId]/reply: pinned to what the card showed", () => {
  const NAME = "accounts/1/locations/2/reviews/r1";
  const SHOWN_TIME = "2026-12-01T08:00:00Z";
  const REPLIED =
    "This review already has a reply, posted since this page loaded, so yours wasn't sent. That reply now shows on the review; your text stays in its box for you to copy.";
  const EDITED =
    "This review changed since this page loaded, so your reply wasn't sent. Read it again below, then post.";

  beforeEach(() => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);
    fetchReviewMock.mockResolvedValue({ updateTime: SHOWN_TIME, comment: "Slow service", starRating: "TWO" });
  });

  it("no reply shown and none since: the review is read once, then the reply posted", async () => {
    const response = await post({ comment: "Sorry!", reviewName: NAME, shownReply: null, shownUpdateTime: SHOWN_TIME });
    expect(response.status).toBe(200);
    expect(fetchReviewMock).toHaveBeenCalledTimes(1);
    expect(fetchReviewMock).toHaveBeenCalledWith("tok", NAME);
    expect(replyToReviewMock).toHaveBeenCalledWith("tok", NAME, "Sorry!");
  });

  it("a teammate replied since: 409 with their reply, and nothing is sent to Google", async () => {
    fetchReviewMock.mockResolvedValue({
      updateTime: SHOWN_TIME,
      reviewReply: { comment: "We fixed it, thanks!", updateTime: "2026-12-01T10:00:00Z" },
    });
    const response = await post({ comment: "Sorry!", reviewName: NAME, shownReply: null, shownUpdateTime: SHOWN_TIME });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: REPLIED,
      code: "REVIEW_REPLIED",
      review: { updateTime: SHOWN_TIME, reviewReply: { comment: "We fixed it, thanks!", updateTime: "2026-12-01T10:00:00Z" } },
    });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("a card that showed a reply, which was changed since: 409, the newer reply stays", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: SHOWN_TIME, reviewReply: { comment: "We fixed it, thanks!", updateTime: "2026-12-01T10:00:00Z" } });
    const response = await post({ comment: "Edited", reviewName: NAME, shownReply: "Thanks", shownUpdateTime: SHOWN_TIME });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("REVIEW_REPLIED");
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("a card that showed a reply, unchanged since: posted", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: SHOWN_TIME, reviewReply: { comment: "Thanks", updateTime: "2026-12-01T09:00:00Z" } });
    const response = await post({ comment: "Thanks a lot", reviewName: NAME, shownReply: "Thanks", shownUpdateTime: SHOWN_TIME });
    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledWith("tok", NAME, "Thanks a lot");
  });

  it("posting again after a lost answer (the reply is already this one): posted", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: "2026-12-01T12:00:00Z", reviewReply: { comment: "Sorry!", updateTime: "2026-12-01T12:00:00Z" } });
    const response = await post({ comment: " Sorry! ", reviewName: NAME, shownReply: null, shownUpdateTime: SHOWN_TIME });
    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledTimes(1);
  });

  it("the reviewer edited the review since: 409, nothing sent", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: "2026-12-01T12:00:00Z", comment: "Now it's worse", starRating: "ONE" });
    const response = await post({ comment: "Sorry!", reviewName: NAME, shownReply: null, shownUpdateTime: SHOWN_TIME });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: EDITED,
      code: "REVIEW_CHANGED",
      review: { updateTime: "2026-12-01T12:00:00Z", comment: "Now it's worse", starRating: "ONE" },
    });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("the read fails: refused with the existing wording, nothing posted blind", async () => {
    fetchReviewMock.mockRejectedValue(new TypeError("fetch failed"));
    const response = await post({ comment: "Sorry!", reviewName: NAME, shownReply: null, shownUpdateTime: SHOWN_TIME });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Google Business Profile isn't answering for Vibe Socials right now. Try again later." });
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("without what the card showed (a page open across the release): no read, posted as before", async () => {
    const response = await post({ comment: "Sorry!", reviewName: NAME });
    expect(response.status).toBe(200);
    expect(fetchReviewMock).not.toHaveBeenCalled();
  });

  it("a shown reply that is not a string or null is refused before Google is asked", async () => {
    const response = await post({ comment: "Sorry!", reviewName: NAME, shownReply: 5 });
    expect(response.status).toBe(400);
    expect(fetchReviewMock).not.toHaveBeenCalled();
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });
});

// R79-O fix round 1: a person's own reply whose answer was lost is never
// taken for someone else's. The card sends the texts it sent whose answer it
// never got (`sentBefore`); only an exact match of Google's current reply
// lets the write through.
describe("POST /api/reviews/[reviewId]/reply: the person's own lost replies", () => {
  const NAME = "accounts/1/locations/2/reviews/r1";
  const SHOWN_TIME = "2026-12-01T08:00:00Z";
  const pinned = (comment: string, sentBefore?: unknown) =>
    post({ comment, reviewName: NAME, shownReply: null, shownUpdateTime: SHOWN_TIME, ...(sentBefore === undefined ? {} : { sentBefore }) });

  beforeEach(() => {
    getWorkspaceContextMock.mockResolvedValue(OWNER);
  });

  it("post, lost answer, edit the text, post again: accepted and replaces", async () => {
    // Google saved the first text, and its save moved the review's time.
    fetchReviewMock.mockResolvedValue({ updateTime: "2026-12-01T12:00:00Z", reviewReply: { comment: "Thanks for teh visit", updateTime: "2026-12-01T12:00:00Z" } });
    const response = await pinned("Thanks for the visit", ["Thanks for teh visit"]);
    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledWith("tok", NAME, "Thanks for the visit");
  });

  it("post, lost answer, someone else replies: refused", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: SHOWN_TIME, reviewReply: { comment: "A teammate's reply", updateTime: "2026-12-01T12:00:00Z" } });
    const response = await pinned("Thanks for the visit", ["Thanks for teh visit"]);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("REVIEW_REPLIED");
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("sentBefore lets through only an exact match of the current reply, never an arbitrary one", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: SHOWN_TIME, reviewReply: { comment: "A teammate's reply", updateTime: "2026-12-01T12:00:00Z" } });
    for (const sentBefore of [["A teammate"], ["a teammate's reply"], ["*"], ["A teammate's reply!"]]) {
      const response = await pinned("Mine", sentBefore);
      expect(response.status).toBe(409);
    }
    expect(replyToReviewMock).not.toHaveBeenCalled();
  });

  it("the same text pressed again after a lost answer: accepted, one reply (a PUT replaces it)", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: "2026-12-01T12:00:00Z", reviewReply: { comment: "Thanks", updateTime: "2026-12-01T12:00:00Z" } });
    const response = await pinned("Thanks", ["Thanks"]);
    expect(response.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledTimes(1);
  });

  it("reviewer edited: REVIEW_CHANGED once; with the new time the next press is accepted", async () => {
    fetchReviewMock.mockResolvedValue({ updateTime: "2026-12-01T12:00:00Z", comment: "Worse", starRating: "ONE" });
    expect((await pinned("Sorry")).status).toBe(409);
    const again = await post({ comment: "Sorry", reviewName: NAME, shownReply: null, shownUpdateTime: "2026-12-01T12:00:00Z" });
    expect(again.status).toBe(200);
    expect(replyToReviewMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["not a list", "Thanks"],
    ["a list with a number", ["Thanks", 5]],
    ["a list with an empty text", [""]],
    ["more than five", ["1", "2", "3", "4", "5", "6"]],
  ])("a sentBefore that is %s is refused before Google is asked", async (_n, sentBefore) => {
    const response = await pinned("Thanks", sentBefore);
    expect(response.status).toBe(400);
    expect(fetchReviewMock).not.toHaveBeenCalled();
  });
});
