import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vitest hoists vi.mock above imports. The DB and the transport are mocked;
// the email BUILDER stays real so the assertions see the actual subject/body.
const { memberFindManyMock, sendEmailMock, rateLimitUpsertMock, rateLimitDeleteManyMock } = vi.hoisted(() => ({
  rateLimitDeleteManyMock: vi.fn(),
  memberFindManyMock: vi.fn(),
  sendEmailMock: vi.fn(),
  rateLimitUpsertMock: vi.fn(),
}));

// The real limiter (lib/rateLimit.ts) runs on this in-memory store of its rows.
vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceMember: { findMany: memberFindManyMock },
    rateLimitEntry: { upsert: rateLimitUpsertMock, deleteMany: rateLimitDeleteManyMock },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: sendEmailMock }));

import { notifyOwnersOfApprovalRequest } from "./approvalRequested";

const PARAMS = {
  workspaceId: "ws-1",
  workspaceName: "Acme",
  submitter: { id: "member-1", name: "Sam", email: "sam@example.com" },
  caption: "Sunset session this Friday",
  platformCaptions: null,
};

const ORIGINAL_NEXTAUTH_URL = process.env.NEXTAUTH_URL;

const rateLimitRows = new Map<string, number>();

beforeEach(() => {
  rateLimitRows.clear();
  rateLimitUpsertMock.mockReset();
  rateLimitUpsertMock.mockImplementation(async ({ where }: { where: { key: string } }) => {
    const count = (rateLimitRows.get(where.key) ?? 0) + 1;
    rateLimitRows.set(where.key, count);
    return { key: where.key, count };
  });
  rateLimitDeleteManyMock.mockReset();
  rateLimitDeleteManyMock.mockImplementation(async ({ where }: { where: { key?: string } }) => ({
    count: where.key !== undefined && rateLimitRows.delete(where.key) ? 1 : 0,
  }));
  memberFindManyMock.mockReset();
  sendEmailMock.mockReset();
  memberFindManyMock.mockResolvedValue([
    { user: { id: "owner-1", email: "owner1@example.com" } },
    { user: { id: "owner-2", email: "owner2@example.com" } },
  ]);
  sendEmailMock.mockResolvedValue(true);
  process.env.NEXTAUTH_URL = "https://vibesocials.wtf";
});

afterEach(() => {
  if (ORIGINAL_NEXTAUTH_URL === undefined) delete process.env.NEXTAUTH_URL;
  else process.env.NEXTAUTH_URL = ORIGINAL_NEXTAUTH_URL;
});

describe("notifyOwnersOfApprovalRequest", () => {
  it("looks up the workspace's OWNERS only, never the submitter", async () => {
    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(memberFindManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", role: "owner", userId: { not: "member-1" } },
      select: { user: { select: { id: true, email: true, timeZone: true } } },
    });
  });

  it("emails every owner the approval-requested email", async () => {
    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual([
      "owner1@example.com",
      "owner2@example.com",
    ]);
    const sent = sendEmailMock.mock.calls[0][0];
    expect(sent.subject).toBe("A post needs your approval in Acme");
    expect(sent.html).toContain("Sam");
    expect(sent.html).toContain("Sunset session this Friday");
    expect(sent.html).toContain("https://vibesocials.wtf/go?w=ws-1&amp;to=%2Fqueue");
  });

  it("puts the per-platform captions in the email body, HTML-escaped (2026-11-01 audit, M1)", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      platformCaptions: { linkedin: "Hidden <b>text</b>" },
    });

    const sent = sendEmailMock.mock.calls[0][0];
    expect(sent.html).toContain("Platform-specific captions");
    expect(sent.html).toContain("LinkedIn");
    expect(sent.html).toContain("Hidden &lt;b&gt;text&lt;/b&gt;");
    expect(sent.html).not.toContain("<b>text</b>");
  });

  it("adds no per-platform section when the post has none", async () => {
    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock.mock.calls[0][0].html).not.toContain("Platform-specific captions");
  });

  // R15-new-customer L3: the readers are owners, so the one person label
  // (personLabel) gives them the full address, as the Team card shows it.
  it("names a nameless submitter by their full address, as owners see them on the Team card", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      submitter: { id: "member-1", name: null, email: "sam.lee@example.com" },
    });

    const sent = sendEmailMock.mock.calls[0][0];
    expect(sent.html).toContain("sam.lee@example.com");
  });

  it("treats a blank name as no name", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      submitter: { id: "member-1", name: "  ", email: "info@agency.example" },
    });

    expect(sendEmailMock.mock.calls[0][0].html).toContain("info@agency.example");
  });

  it("renders without a link when NEXTAUTH_URL isn't configured", async () => {
    delete process.env.NEXTAUTH_URL;

    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock.mock.calls[0][0].html).not.toContain("<a ");
  });

  it("sends nothing when the workspace has no other owner", async () => {
    memberFindManyMock.mockResolvedValue([]);

    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("never throws — a lookup failure must not fail the submitter's request", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    memberFindManyMock.mockRejectedValue(new Error("db down"));

    await expect(notifyOwnersOfApprovalRequest(PARAMS)).resolves.toBeUndefined();

    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});

describe("notifyOwnersOfApprovalRequest - a series", () => {
  it("passes the series to the email: one email that says the post repeats", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      series: {
        count: 3,
        first: new Date("2026-11-12T09:00:00.000Z"),
        last: new Date("2026-11-26T09:00:00.000Z"),
      },
    });

    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls[0][0].html).toContain("This post repeats: 3 posts from");
  });

  it("writes each owner's days in that owner's own time zone (F4)", async () => {
    memberFindManyMock.mockResolvedValue([
      { user: { id: "owner-1", email: "owner1@example.com", timeZone: "Europe/Berlin" } },
      { user: { id: "owner-2", email: "owner2@example.com", timeZone: null } },
    ]);
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      series: {
        count: 2,
        first: new Date("2026-11-12T23:30:00.000Z"),
        last: new Date("2026-11-19T23:30:00.000Z"),
      },
    });

    const [berlin, unknown] = sendEmailMock.mock.calls.map((call) => call[0].html as string);
    expect(berlin).toContain("from Friday, November 13, 2026 to Friday, November 20, 2026.");
    expect(unknown).toContain("from Thursday, November 12, 2026 (UTC) to Thursday, November 19, 2026 (UTC).");
  });
});

describe("notifyOwnersOfApprovalRequest - Feed and Story (Q1)", () => {
  it("passes the Story platforms to the email", async () => {
    await notifyOwnersOfApprovalRequest({ ...PARAMS, alsoAsStory: ["instagram"] });
    expect(sendEmailMock.mock.calls[0][0].html).toContain("This post also goes out as a Story on Instagram.");
  });
});

// R73: a member's Add many under "Require approval" sends one request per row,
// so 20 rows were 20 emails to each owner. At most one per owner, per
// submitter, per workspace, per 10 minutes; the Queue shows the rest.
describe("notifyOwnersOfApprovalRequest - at most one email per 10 minutes", () => {
  const OWNER = { user: { id: "owner-1", email: "owner1@example.com", timeZone: null } };
  const at = (iso: string) => vi.setSystemTime(Date.parse(iso));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    memberFindManyMock.mockResolvedValue([OWNER]);
  });
  afterEach(() => vi.useRealTimers());

  it("the first request sends", async () => {
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("a second request within the window sends nothing, and is no error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:09:00Z");
    await expect(notifyOwnersOfApprovalRequest(PARAMS)).resolves.toBeUndefined();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("another submitter, or another workspace, still sends", async () => {
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    await notifyOwnersOfApprovalRequest({ ...PARAMS, submitter: { id: "member-2", name: "Kai", email: "kai@example.com" } });
    await notifyOwnersOfApprovalRequest({ ...PARAMS, workspaceId: "ws-2", workspaceName: "Other" });
    expect(sendEmailMock).toHaveBeenCalledTimes(3);
  });

  it("each owner is counted on their own", async () => {
    memberFindManyMock.mockResolvedValue([OWNER, { user: { id: "owner-2", email: "owner2@example.com", timeZone: null } }]);
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(["owner1@example.com", "owner2@example.com"]);
  });

  it("after the window it sends again", async () => {
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:10:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("a limiter that fails still sends (fail open)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    rateLimitUpsertMock.mockRejectedValue(new Error("store down"));
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });
});

// R73 review: the slot is spent only by an email that went. sendEmail answers
// false (it doesn't throw) when Resend refuses or fails, and a failed first
// email must not silence that member's next posts for 10 minutes.
describe("notifyOwnersOfApprovalRequest - only a sent email uses the 10 minutes", () => {
  const OWNER = { user: { id: "owner-1", email: "owner1@example.com", timeZone: null } };
  const at = (iso: string) => vi.setSystemTime(Date.parse(iso));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-12-03T10:00:00Z");
    memberFindManyMock.mockResolvedValue([OWNER]);
  });
  afterEach(() => vi.useRealTimers());

  it("a first send that answered false: the next post within the window sends", async () => {
    sendEmailMock.mockResolvedValueOnce(false).mockResolvedValue(true);
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("a first send that threw: the next post within the window sends", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    sendEmailMock.mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValue(true);
    await expect(notifyOwnersOfApprovalRequest(PARAMS)).resolves.toBeUndefined();
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });

  it("a first send that went: the next post within the window is skipped", async () => {
    sendEmailMock.mockResolvedValue(true);
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("a limiter that can't be read still sends", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    rateLimitUpsertMock.mockRejectedValue(new Error("store down"));
    sendEmailMock.mockResolvedValue(true);
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("two owners, one failing: only the failing owner's slot is free again", async () => {
    memberFindManyMock.mockResolvedValue([OWNER, { user: { id: "owner-2", email: "owner2@example.com", timeZone: null } }]);
    sendEmailMock.mockImplementation(async (email: { to: string }) => email.to !== "owner2@example.com");
    await notifyOwnersOfApprovalRequest(PARAMS);
    sendEmailMock.mockClear();
    sendEmailMock.mockResolvedValue(true);
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(["owner2@example.com"]);
  });
});
