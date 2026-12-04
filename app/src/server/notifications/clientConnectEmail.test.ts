import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { workspaceFindUniqueMock, memberFindManyMock, sendEmailMock, connectionFindUniqueMock } = vi.hoisted(() => ({
  workspaceFindUniqueMock: vi.fn(),
  connectionFindUniqueMock: vi.fn(),
  memberFindManyMock: vi.fn(),
  sendEmailMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    workspace: { findUnique: workspaceFindUniqueMock },
    workspaceMember: { findMany: memberFindManyMock },
    socialConnection: { findUnique: connectionFindUniqueMock },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: sendEmailMock }));
const { loggerErrorMock } = vi.hoisted(() => ({ loggerErrorMock: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: loggerErrorMock } }));

import { STILL_REVIEWING } from "@/lib/platformApproval";

import { buildClientConnectEmail, notifyOwnersOfClientConnect } from "./clientConnectEmail";

const BASE = "https://vibesocials.wtf";

describe("buildClientConnectEmail", () => {
  it("names the platform and the workspace, and links to Settings, Connections through /go", () => {
    const email = buildClientConnectEmail({
      platform: "instagram",
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      appBaseUrl: BASE,
    });

    expect(email.subject).toBe("Surf Co: your client connected Instagram");
    expect(email.html).toContain(
      "<p>Your client connected <strong>Instagram</strong> to <strong>Surf Co</strong> through your connect link. Posts in Surf Co can go to Instagram now.</p>",
    );
    expect(email.html).toContain(`href="${BASE}/go?w=ws_1&amp;to=%2Fsettings%23connections"`);
    expect(email.html).not.toContain("business location");
  });

  it("for Google Business Profile with no location chosen, says to choose the business location first", () => {
    const email = buildClientConnectEmail({
      platform: "google_business_profile",
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      appBaseUrl: BASE,
      locationChosen: false,
    });

    expect(email.subject).toBe("Surf Co: your client connected Google Business Profile");
    expect(email.html).toContain(
      "<p>Before posts can go to Google, choose the business location: open Settings, Connections and pick it under Google Business Profile. Until then, posts to Google fail.</p>",
    );
    expect(email.html).not.toContain("can go to Google Business Profile now");
  });

  // R2-pages L6: a reconnect keeps the chosen location, so nothing is left to do.
  it("for Google Business Profile with a location already chosen, says posts can go out", () => {
    const email = buildClientConnectEmail({
      platform: "google_business_profile",
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      appBaseUrl: BASE,
      locationChosen: true,
    });
    expect(email.html).not.toContain("business location");
    expect(email.html).toContain("Posts in Surf Co can go to Google Business Profile now.");
  });

  // R10-client-journey L2: LinkedIn answered the client's sign-in with the old end date.
  it("for a sign-in that kept its end date, says so instead of that posts can go out", () => {
    const email = buildClientConnectEmail({
      platform: "linkedin",
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      appBaseUrl: BASE,
      keptEndDate: "Friday, November 20, 2026",
    });
    expect(email.html).toContain(
      "<p>Your client connected <strong>LinkedIn</strong> to <strong>Surf Co</strong> through your connect link. LinkedIn kept the end date Friday, November 20, 2026; posts due after it fail until it is reconnected after that date.</p>",
    );
    expect(email.html).not.toContain("can go to LinkedIn now");
  });

  it("has no link without a base URL, and escapes the workspace name", () => {
    const email = buildClientConnectEmail({
      platform: "x",
      workspaceId: "ws_1",
      workspaceName: "<b>Surf</b>",
      appBaseUrl: null,
    });
    expect(email.html).not.toContain("<a ");
    expect(email.html).not.toContain("<b>Surf");
    expect(email.html).toContain("Open Settings, Connections in Vibe Socials to see it.");
  });
});

describe("notifyOwnersOfClientConnect", () => {
  beforeEach(() => {
    workspaceFindUniqueMock.mockReset();
    memberFindManyMock.mockReset();
    sendEmailMock.mockReset();
    workspaceFindUniqueMock.mockResolvedValue({ name: "Surf Co" });
    memberFindManyMock.mockResolvedValue([
      { user: { id: "owner-1", email: "a@example.com" } },
      { user: { id: "owner-2", email: "b@example.com" } },
    ]);
    sendEmailMock.mockResolvedValue(undefined);
    connectionFindUniqueMock.mockReset();
    connectionFindUniqueMock.mockResolvedValue(null);
    vi.stubEnv("NEXTAUTH_URL", BASE);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("emails every owner of the workspace once", async () => {
    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "tiktok" });

    expect(workspaceFindUniqueMock).toHaveBeenCalledWith({ where: { id: "ws-1" }, select: { name: true } });
    expect(memberFindManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", role: "owner" },
      select: { user: { select: { id: true, email: true, timeZone: true } } },
    });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(["a@example.com", "b@example.com"]);
    expect(sendEmailMock.mock.calls[0][0].subject).toBe("Surf Co: your client connected TikTok");
  });

  it("never throws when a lookup or a send fails", async () => {
    sendEmailMock.mockRejectedValue(new Error("resend down"));
    await expect(notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "tiktok" })).resolves.toBeUndefined();

    workspaceFindUniqueMock.mockRejectedValue(new Error("db down"));
    await expect(notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "tiktok" })).resolves.toBeUndefined();
  });

  it("reads the Google connection's chosen location: none -> the email asks for one", async () => {
    connectionFindUniqueMock.mockResolvedValue({ metadata: { locationName: null } });
    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "google_business_profile" });
    expect(connectionFindUniqueMock).toHaveBeenCalledWith({
      where: { workspaceId_platform: { workspaceId: "ws-1", platform: "google_business_profile" } },
      select: { metadata: true },
    });
    expect(sendEmailMock.mock.calls[0][0].html).toContain("choose the business location");
  });

  it("reads the Google connection's chosen location: kept on a reconnect -> no ask", async () => {
    connectionFindUniqueMock.mockResolvedValue({ metadata: { locationName: "locations/123" } });
    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "google_business_profile" });
    expect(sendEmailMock.mock.calls[0][0].html).not.toContain("business location");
  });

  it("does not read the connection for other platforms", async () => {
    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "tiktok" });
    expect(connectionFindUniqueMock).not.toHaveBeenCalled();
  });

  it("same end: reads the connection's end date and writes it in each owner's zone", async () => {
    memberFindManyMock.mockResolvedValue([
      { user: { id: "owner-1", email: "a@example.com", timeZone: "America/New_York" } },
      { user: { id: "owner-2", email: "b@example.com", timeZone: null } },
    ]);
    connectionFindUniqueMock.mockResolvedValue({ expiresAt: new Date("2026-11-20T03:00:00.000Z") });

    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "linkedin", sameEnd: true });

    expect(connectionFindUniqueMock).toHaveBeenCalledWith({
      where: { workspaceId_platform: { workspaceId: "ws-1", platform: "linkedin" } },
      select: { expiresAt: true },
    });
    expect(sendEmailMock.mock.calls[0][0].html).toContain(
      "LinkedIn kept the end date Thursday, November 19, 2026; posts due after it fail until it is reconnected after that date.",
    );
    expect(sendEmailMock.mock.calls[1][0].html).toContain("LinkedIn kept the end date Friday, November 20, 2026 (UTC);");
  });

  it("same end without a stored end date: the usual email", async () => {
    connectionFindUniqueMock.mockResolvedValue({ expiresAt: null });
    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "linkedin", sameEnd: true });
    expect(sendEmailMock.mock.calls[0][0].html).toContain("Posts in Surf Co can go to LinkedIn now.");
  });

  // R72 client-journey-2: the same 5-second cap as the upload and review emails.
  it(
    "stops waiting after 5 seconds when a send stalls, and says so in the log",
    async () => {
      vi.useFakeTimers();
      try {
        sendEmailMock.mockReturnValue(new Promise(() => {}));
        let settled = false;
        const done = notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "tiktok" }).then(() => {
          settled = true;
        });

        await vi.advanceTimersByTimeAsync(4_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await done;

        expect(settled).toBe(true);
        expect(sendEmailMock).toHaveBeenCalledTimes(1);
        expect(loggerErrorMock).toHaveBeenCalledWith(
          "[connect-link] Emailing the owners about a client connect took too long; carrying on",
          { workspaceId: "ws-1", platform: "tiktok", timeoutMs: 5_000 },
        );
      } finally {
        vi.useRealTimers();
      }
    },
    5_000,
  );

  it("sends nothing for a workspace that is gone", async () => {
    workspaceFindUniqueMock.mockResolvedValue(null);
    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "tiktok" });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

// R75: the email must not promise more than the platform allows today. In
// Pinterest test mode Pins go to the test area (photos only); TikTok refuses
// public accounts until its review ends. /c, Settings and /help say so already.
describe("buildClientConnectEmail - a platform whose review is still open", () => {
  const base = { workspaceId: "ws-1", workspaceName: "Surf Co", appBaseUrl: "https://app.example" };

  it("Pinterest in test mode: says where Pins go, not that posts can go to Pinterest now", () => {
    const email = buildClientConnectEmail({ ...base, platform: "pinterest", pinterestTestMode: true });
    expect(email.html).toContain("Your client connected <strong>Pinterest</strong> to <strong>Surf Co</strong> through your connect link.</p>");
    expect(email.html).toContain("Pins go to Pinterest&#39;s test area, where only the connected account sees them, and only photos can be pinned.");
    expect(email.html).not.toContain("can go to Pinterest now");
  });

  it("Pinterest in live mode: the plain sentence", () => {
    const email = buildClientConnectEmail({ ...base, platform: "pinterest", pinterestTestMode: false });
    expect(email.html).toContain("Posts in Surf Co can go to Pinterest now.");
    expect(email.html).not.toContain("test area");
  });

  // R90-F: follows lib/platformApproval.ts, so approval day changes no test here.
  it("TikTok: private accounts only while STILL_REVIEWING lists it, the plain sentence once it approves", () => {
    const email = buildClientConnectEmail({ ...base, platform: "tiktok", pinterestTestMode: true });
    if (STILL_REVIEWING.includes("tiktok")) {
      expect(email.html).toContain("posts can only go to TikTok accounts that are set to private");
      expect(email.html).not.toContain("can go to TikTok now");
    } else {
      expect(email.html).toContain("Posts in Surf Co can go to TikTok now.");
      expect(email.html).not.toContain("private");
    }
  });

  it("LinkedIn, connected: its connect-time note is not repeated; Instagram is unchanged by test mode", () => {
    const linkedin = buildClientConnectEmail({ ...base, platform: "linkedin", pinterestTestMode: true });
    expect(linkedin.html).toContain("Posts in Surf Co can go to LinkedIn now.");
    expect(linkedin.html).not.toContain("reviewing");
    const instagram = buildClientConnectEmail({ ...base, platform: "instagram", pinterestTestMode: true });
    expect(instagram.html).toContain("Posts in Surf Co can go to Instagram now.");
  });

  it("a kept end date still shows its own sentence, with the note after it", () => {
    const email = buildClientConnectEmail({ ...base, platform: "pinterest", pinterestTestMode: true, keptEndDate: "Dec 20, 2026" });
    expect(email.html).toContain("kept the end date Dec 20, 2026");
    expect(email.html).toContain("test area");
  });
});

describe("notifyOwnersOfClientConnect - Pinterest test mode", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads the mode on the server and passes it to the email", async () => {
    vi.stubEnv("PINTEREST_API_ENV", "sandbox");
    workspaceFindUniqueMock.mockResolvedValue({ name: "Surf Co" });
    memberFindManyMock.mockResolvedValue([{ user: { id: "o1", email: "owner@example.com", timeZone: null } }]);
    await notifyOwnersOfClientConnect({ workspaceId: "ws-1", platform: "pinterest" });
    expect(sendEmailMock.mock.calls.at(-1)?.[0].html).toContain("test area");
  });
});
