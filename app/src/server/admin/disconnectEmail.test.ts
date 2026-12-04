import { beforeEach, describe, expect, it, vi } from "vitest";

const { memberFindManyMock, sendEmailMock } = vi.hoisted(() => ({
  memberFindManyMock: vi.fn(),
  sendEmailMock: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: { workspaceMember: { findMany: memberFindManyMock } } }));
vi.mock("@/server/notifications/email", () => ({ sendEmail: sendEmailMock }));

import { SUPPORT_EMAIL } from "@/lib/siteInfo";

import { buildOperatorDisconnectEmail, notifyOwnersOfOperatorDisconnect } from "./disconnectEmail";

// R85-S item 4: the owners hear that the operator disconnected a platform, and why.

beforeEach(() => {
  memberFindManyMock.mockReset();
  sendEmailMock.mockReset();
  sendEmailMock.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("buildOperatorDisconnectEmail", () => {
  it("says which platform was disconnected, why, what was deleted and how to connect again", () => {
    const email = buildOperatorDisconnectEmail({ workspaceName: "Surf Co", platform: "instagram" });
    expect(email.subject).toBe("Instagram was disconnected from Surf Co on Vibe Socials");
    expect(email.html).toContain(
      "Vibe Socials disconnected Instagram from <strong>Surf Co</strong> at the request of the person who connected that account.",
    );
    expect(email.html).toContain("Its access tokens and the numbers read from it are deleted.");
    expect(email.html).toContain("To post to Instagram again, an owner can connect it in Settings.");
    expect(email.html).toContain(SUPPORT_EMAIL);
  });

  it("escapes the workspace name", () => {
    const email = buildOperatorDisconnectEmail({ workspaceName: "<b>x</b>", platform: "x" });
    expect(email.html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(email.html).not.toContain("<b>x</b>");
  });
});

describe("notifyOwnersOfOperatorDisconnect", () => {
  it("emails every owner once, keyed by the recorded action", async () => {
    memberFindManyMock.mockResolvedValue([
      { user: { id: "u-1", email: "a@example.com" } },
      { user: { id: "u-2", email: "b@example.com" } },
    ]);
    await notifyOwnersOfOperatorDisconnect({
      actionId: "act-1",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      platform: "instagram",
    });
    expect(memberFindManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", role: "owner" },
      select: { user: { select: { id: true, email: true } } },
    });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls[0][0].to).toBe("a@example.com");
    expect(sendEmailMock.mock.calls[0][1]).toEqual({ idempotencyKey: "workspace-disconnect/act-1/u-1" });
    expect(sendEmailMock.mock.calls[1][1]).toEqual({ idempotencyKey: "workspace-disconnect/act-1/u-2" });
  });

  it("never throws: the disconnect is already done", async () => {
    memberFindManyMock.mockRejectedValue(new Error("db down"));
    await expect(
      notifyOwnersOfOperatorDisconnect({ actionId: "act-1", workspaceId: "ws-1", workspaceName: "Surf Co", platform: "x" }),
    ).resolves.toBeUndefined();
  });
});
