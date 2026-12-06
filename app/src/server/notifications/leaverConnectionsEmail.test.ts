import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R118-P item 5: a connection runs on the sign-in of the person who made it
 * (SocialConnection.userId). When that person leaves a workspace, is made a
 * member, is removed or deletes their account, the connections they made
 * with their own sign-in keep posting until their access to the account ends,
 * and nobody was told. The owners who remain now get one email listing them.
 * A connection made through a client's connect link is the client's account,
 * not the person's, so it is never listed.
 */

const m = vi.hoisted(() => ({
  connectionFindMany: vi.fn(),
  memberFindMany: vi.fn(),
  userFindUnique: vi.fn(),
  sendEmail: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { findMany: m.connectionFindMany },
    workspaceMember: { findMany: m.memberFindMany },
    user: { findUnique: m.userFindUnique },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: m.sendEmail }));
vi.mock("@/lib/logger", () => ({ logger: m.logger }));

import { buildLeaverConnectionsEmail, noticeOwnersOfLeaverConnections } from "./leaverConnectionsEmail";

const AT = new Date("2026-12-05T10:00:00.000Z");

const INSTAGRAM = {
  platform: "instagram" as const,
  accountIdentifier: "1789",
  metadata: { username: "sunrise.surf" },
  needsReconnect: false,
};
const FACEBOOK = {
  platform: "facebook_page" as const,
  accountIdentifier: "5550001",
  metadata: { pageName: "Sunrise Surf School" },
  needsReconnect: false,
};
const LINK_MADE = {
  platform: "youtube" as const,
  accountIdentifier: "UC123",
  metadata: { username: "Client Channel", viaConnectLink: true },
  needsReconnect: false,
};

beforeEach(() => {
  for (const fn of [m.connectionFindMany, m.memberFindMany, m.userFindUnique, m.sendEmail]) fn.mockReset();
  for (const fn of Object.values(m.logger)) fn.mockReset();
  m.userFindUnique.mockResolvedValue({ name: "Sam", email: "sam@example.com" });
  m.memberFindMany.mockResolvedValue([
    { user: { id: "owner-1", email: "ana@example.com" } },
    { user: { id: "owner-2", email: "ben@example.com" } },
  ]);
  m.sendEmail.mockResolvedValue(true);
  vi.stubEnv("NEXTAUTH_URL", "https://app.example.com");
});

describe("buildLeaverConnectionsEmail", () => {
  const base = {
    workspaceId: "ws-1",
    workspaceName: "Surf Co",
    leaverName: "Sam",
    connections: [
      { platform: "instagram" as const, name: "sunrise.surf" },
      { platform: "facebook_page" as const, name: "Sunrise Surf School" },
    ],
    appBaseUrl: "https://app.example.com",
  };

  it("lists each connection, says why they will stop and what to do", () => {
    const email = buildLeaverConnectionsEmail({ ...base, how: "left" });

    expect(email.subject).toBe("Reconnect the 2 accounts Sam connected to Surf Co");
    expect(email.text).toBe(
      [
        "Sam left Surf Co.",
        "These accounts were connected with Sam's own sign-in, and they still post for now:",
        "- Instagram: sunrise.surf\n- Facebook Page: Sunrise Surf School",
        "Each one stops working when Sam's access to it ends: for example when Sam removes Vibe Socials in that platform's settings or loses their role on that page or account. Its posts then fail.",
        "To keep posting without depending on Sam, open Settings, Connections, press Switch account on each one and sign in with your own login for the same account.",
        "Open Settings, Connections: https://app.example.com/go?w=ws-1&to=%2Fsettings%23connections",
      ].join("\n\n") + "\n",
    );
    expect(email.html).toContain("<li>Instagram: sunrise.surf</li><li>Facebook Page: Sunrise Surf School</li>");
    expect(email.html).toContain('<a href="https://app.example.com/go?w=ws-1&amp;to=%2Fsettings%23connections">Open Settings, Connections</a>');
  });

  it.each([
    ["demoted", "Sam is no longer an owner of Surf Co."],
    ["removed", "Sam was removed from Surf Co."],
    ["deletedAccount", "Sam deleted their Vibe Socials account, so Sam is no longer in Surf Co."],
  ] as const)("says what happened: %s", (how, first) => {
    expect(buildLeaverConnectionsEmail({ ...base, how }).text.split("\n\n")[0]).toBe(first);
  });

  it("one connection reads in the singular", () => {
    const email = buildLeaverConnectionsEmail({ ...base, how: "left", connections: [base.connections[0]] });
    expect(email.subject).toBe("Reconnect the account Sam connected to Surf Co");
    expect(email.text).toContain("This account was connected with Sam's own sign-in, and it still posts for now:");
    expect(email.text).toContain("press Switch account on it and sign in");
  });

  it("escapes what the customer typed", () => {
    const email = buildLeaverConnectionsEmail({
      ...base,
      how: "left",
      leaverName: "<b>Sam</b>",
      workspaceName: "Surf & Co",
      connections: [{ platform: "x", name: "<script>" }],
    });
    expect(email.html).not.toContain("<b>Sam</b>");
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("Surf &amp; Co");
  });
});

describe("noticeOwnersOfLeaverConnections", () => {
  it("a co-owner leaving with two own connections: one email to each remaining owner, listing both", async () => {
    m.connectionFindMany.mockResolvedValue([INSTAGRAM, FACEBOOK]);

    await noticeOwnersOfLeaverConnections({
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      leaverId: "sam-1",
      how: "left",
      at: AT,
    });

    expect(m.connectionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1", userId: "sam-1" } }),
    );
    // The leaver is never a recipient.
    expect(m.memberFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1", role: "owner", userId: { not: "sam-1" } } }),
    );
    expect(m.sendEmail).toHaveBeenCalledTimes(2);
    const [first, firstOptions] = m.sendEmail.mock.calls[0];
    expect(first.to).toBe("ana@example.com");
    expect(first.subject).toBe("Reconnect the 2 accounts Sam connected to Surf Co");
    expect(first.text).toContain("- Instagram: sunrise.surf\n- Facebook Page: Sunrise Surf School");
    expect(firstOptions).toEqual({
      idempotencyKey: "leaver-connections/ws-1/sam-1/2026-12-05T10:00:00.000Z/owner-1",
    });
    expect(m.sendEmail.mock.calls[1][0].to).toBe("ben@example.com");
  });

  it("only connections made through a client's connect link: no email", async () => {
    m.connectionFindMany.mockResolvedValue([LINK_MADE]);

    await noticeOwnersOfLeaverConnections({ workspaceId: "ws-1", workspaceName: "Surf Co", leaverId: "sam-1", how: "left", at: AT });

    expect(m.sendEmail).not.toHaveBeenCalled();
    expect(m.memberFindMany).not.toHaveBeenCalled();
  });

  it("lists the own connections and leaves the link-made one out", async () => {
    m.connectionFindMany.mockResolvedValue([INSTAGRAM, LINK_MADE]);

    await noticeOwnersOfLeaverConnections({ workspaceId: "ws-1", workspaceName: "Surf Co", leaverId: "sam-1", how: "demoted", at: AT });

    const text = m.sendEmail.mock.calls[0][0].text as string;
    expect(text).toContain("- Instagram: sunrise.surf");
    expect(text).not.toContain("Client Channel");
  });

  it("no connections: no email", async () => {
    m.connectionFindMany.mockResolvedValue([]);

    await noticeOwnersOfLeaverConnections({ workspaceId: "ws-1", workspaceName: "Surf Co", leaverId: "sam-1", how: "removed", at: AT });

    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it("an account deletion passes the rows read before the handover, and the name", async () => {
    await noticeOwnersOfLeaverConnections({
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      leaverId: "sam-1",
      leaverName: "Sam Smith",
      how: "deletedAccount",
      at: AT,
      connections: [FACEBOOK, LINK_MADE],
    });

    expect(m.connectionFindMany).not.toHaveBeenCalled();
    expect(m.userFindUnique).not.toHaveBeenCalled();
    expect(m.sendEmail).toHaveBeenCalledTimes(2);
    const text = m.sendEmail.mock.calls[0][0].text as string;
    expect(text.startsWith("Sam Smith deleted their Vibe Socials account")).toBe(true);
    expect(text).toContain("- Facebook Page: Sunrise Surf School");
    expect(text).not.toContain("Client Channel");
  });

  it("names the person by the owners' label: their email when they gave no name", async () => {
    m.connectionFindMany.mockResolvedValue([INSTAGRAM]);
    m.userFindUnique.mockResolvedValue({ name: null, email: "sam@example.com" });

    await noticeOwnersOfLeaverConnections({ workspaceId: "ws-1", workspaceName: "Surf Co", leaverId: "sam-1", how: "left", at: AT });

    expect(m.sendEmail.mock.calls[0][0].text).toContain("sam@example.com left Surf Co.");
  });

  it("never throws: a failed read is logged, nothing is sent", async () => {
    m.connectionFindMany.mockRejectedValue(new Error("db down"));

    await expect(
      noticeOwnersOfLeaverConnections({ workspaceId: "ws-1", workspaceName: "Surf Co", leaverId: "sam-1", how: "left", at: AT }),
    ).resolves.toBeUndefined();
    expect(m.sendEmail).not.toHaveBeenCalled();
    expect(m.logger.error).toHaveBeenCalledTimes(1);
  });

  it("one owner's failed send does not stop the next", async () => {
    m.connectionFindMany.mockResolvedValue([INSTAGRAM]);
    m.sendEmail.mockRejectedValueOnce(new Error("resend down")).mockResolvedValueOnce(true);

    await noticeOwnersOfLeaverConnections({ workspaceId: "ws-1", workspaceName: "Surf Co", leaverId: "sam-1", how: "left", at: AT });

    expect(m.sendEmail).toHaveBeenCalledTimes(2);
  });
});
