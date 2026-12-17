import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  runFindUnique: vi.fn(),
  runUpdate: vi.fn(),
  postFindMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
  memberFindMany: vi.fn(),
  connectionFindMany: vi.fn(),
  linkFindFirst: vi.fn(),
  sendEmailOutcome: vi.fn(),
  openSecret: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    autoFillRun: { findUnique: m.runFindUnique, update: m.runUpdate },
    postJob: { findMany: m.postFindMany },
    workspace: { findUnique: m.workspaceFindUnique },
    workspaceMember: { findMany: m.memberFindMany },
    socialConnection: { findMany: m.connectionFindMany },
    workspaceUploadLink: { findFirst: m.linkFindFirst },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmailOutcome: m.sendEmailOutcome }));
vi.mock("@/lib/tokenCrypto", () => ({ openSecret: m.openSecret }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { buildAutoFillEmail, sendAutoFillEmails } from "./autoFillEmail";

const base = {
  kind: "booked" as const,
  runKind: "week" as const,
  workspaceName: "Vibe Surf School",
  workspaceId: "ws1",
  posts: [] as { at: Date; caption: string }[],
  emptyTimes: 0,
  filesConsidered: 3,
  leftOutForChildren: 0,
  reconnect: [] as ("linkedin" | "x")[],
  uploadLink: null as string | null,
  timeZone: "America/New_York",
};

const threePosts = [
  { at: new Date("2026-12-21T15:00:00Z"), caption: "Sunrise paddle\nsecond line" },
  { at: new Date("2026-12-22T15:00:00Z"), caption: "Lessons open all week" },
  { at: new Date("2026-12-23T15:00:00Z"), caption: "x".repeat(80) },
];

describe("buildAutoFillEmail", () => {
  it("booked, week, 3 posts", () => {
    const e = buildAutoFillEmail({ ...base, posts: threePosts });
    expect(e.subject).toBe("Next week is booked: 3 posts for Vibe Surf School");
    expect(e.text).toContain("Vibe Socials scheduled these from the photos and videos your team sent.");
    expect(e.text).toContain('Mon, Dec 21, 2026, 10:00 AM EST  "Sunrise paddle"');
    expect(e.text).toContain(`"${"x".repeat(60)}…"`);
    expect(e.text).toContain("They post by themselves. To change or remove one, open the Queue.");
    expect(e.html).toContain(">Open the Queue</a>");
    expect(e.html).toContain("to=%2Fqueue");
  });

  it("booked, now, 1 post", () => {
    const e = buildAutoFillEmail({ ...base, runKind: "now", posts: threePosts.slice(0, 1) });
    expect(e.subject).toBe("The next 7 days are booked: 1 post for Vibe Surf School");
  });

  it("empty times with an upload link", () => {
    const e = buildAutoFillEmail({ ...base, posts: threePosts, emptyTimes: 2, filesConsidered: 3, uploadLink: "https://x.test/u/abc" });
    expect(e.text).toContain("Only 3 new files came in, so 2 posting times are empty.");
    expect(e.text).toContain("Send your team the upload link: https://x.test/u/abc");
  });

  it("empty time singular, no upload link", () => {
    const e = buildAutoFillEmail({ ...base, posts: threePosts.slice(0, 1), emptyTimes: 1, filesConsidered: 1 });
    expect(e.text).toContain("Only 1 new file came in, so 1 posting time is empty.");
    expect(e.text).toContain("Make an upload link for your team in Settings.");
  });

  // M1: "Only N came in" is the reason only when fewer files came in than there
  // were free times; otherwise the lines after it (children, reconnect) say why.
  it("enough files came in: says how many times are empty, without 'Only' or the upload link", () => {
    const e = buildAutoFillEmail({
      ...base,
      posts: threePosts.slice(0, 2),
      emptyTimes: 1,
      filesConsidered: 5,
      leftOutForChildren: 2,
      uploadLink: "https://x.test/u/abc",
    });
    expect(e.text).toContain("1 posting time is empty.");
    expect(e.text).not.toContain("Only");
    expect(e.text).not.toContain("upload link");
    expect(e.text).toContain("2 files were left out because they may show a child.");
    expect(e.text.indexOf("1 posting time is empty.")).toBeLessThan(e.text.indexOf("2 files were left out"));
  });

  it("files that matched the free times exactly are enough too", () => {
    const e = buildAutoFillEmail({ ...base, posts: threePosts.slice(0, 1), emptyTimes: 2, filesConsidered: 3 });
    expect(e.text).toContain("2 posting times are empty.");
    expect(e.text).not.toContain("Only");
  });

  it("children line, singular and plural", () => {
    expect(buildAutoFillEmail({ ...base, posts: threePosts, leftOutForChildren: 1 }).text).toContain(
      "1 file was left out because it may show a child. You can change this in Settings, Weekly auto-fill.",
    );
    expect(buildAutoFillEmail({ ...base, posts: threePosts, leftOutForChildren: 2 }).text).toContain(
      "2 files were left out because they may show a child.",
    );
  });

  it("reconnect line", () => {
    const e = buildAutoFillEmail({ ...base, posts: threePosts, reconnect: ["linkedin"] });
    expect(e.text).toContain("LinkedIn needs reconnecting, so it was left out. Reconnect it in Settings, Connections.");
  });

  it("nothing came in", () => {
    const e = buildAutoFillEmail({ ...base, kind: "nothing_came_in", filesConsidered: 0, uploadLink: "https://x.test/u/abc" });
    expect(e.subject).toBe("No new photos or videos for Vibe Surf School");
    expect(e.text).toContain("No new photos or videos came in, so nothing was booked.");
    expect(e.text).toContain("Send your team the upload link: https://x.test/u/abc");
    expect(buildAutoFillEmail({ ...base, kind: "nothing_came_in" }).text).toContain(
      "Make an upload link for your team in Settings.",
    );
  });

  it("could not fill", () => {
    const e = buildAutoFillEmail({ ...base, kind: "could_not_fill" });
    expect(e.subject).toBe("Next week couldn't be filled for Vibe Surf School");
    expect(e.text).toContain(
      "Vibe Socials couldn't fill next week automatically. Try Fill the next 7 days now in Settings, Weekly auto-fill.",
    );
  });

  it("escapes captions in the HTML", () => {
    const e = buildAutoFillEmail({
      ...base,
      
      posts: [{ at: threePosts[0].at, caption: "<script>" }],
    });
    expect(e.html).not.toContain("<script>");
  });
});

describe("sendAutoFillEmails", () => {
  const run = {
    id: "run1",
    workspaceId: "ws1",
    kind: "week",
    filesConsidered: 5,
    postsBooked: 3,
    emptyTimes: 0,
    leftOutForChildren: 0,
  };
  const owners = [
    { userId: "u1", user: { email: "a@x.test", timeZone: "America/New_York" } },
    { userId: "u2", user: { email: "b@x.test", timeZone: null } },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    m.runFindUnique.mockResolvedValue(run);
    m.postFindMany.mockResolvedValue(
      threePosts.map((p) => ({ scheduledFor: p.at, baseCaption: p.caption })),
    );
    m.workspaceFindUnique.mockResolvedValue({
      name: "Vibe Surf School",
      autoFillTimeZone: "Pacific/Honolulu",
      autoFillPlatforms: ["instagram", "linkedin"],
    });
    m.memberFindMany.mockResolvedValue(owners);
    m.connectionFindMany.mockResolvedValue([]);
    m.linkFindFirst.mockResolvedValue(null);
    m.sendEmailOutcome.mockResolvedValue({ sent: true });
    m.runUpdate.mockResolvedValue({});
    m.openSecret.mockReturnValue("tok");
  });

  it("sends one email per owner with the idempotency key and sets emailedAt (R8: posts from run rows, not cancelled)", async () => {
    const result = await sendAutoFillEmails("run1");
    expect(result).toEqual({ sent: 2, failed: 0 });
    expect(m.sendEmailOutcome).toHaveBeenCalledTimes(2);
    expect(m.sendEmailOutcome.mock.calls[0][0].to).toBe("a@x.test");
    expect(m.sendEmailOutcome.mock.calls[0][1]).toMatchObject({
      label: "auto-fill",
      idempotencyKey: "auto-fill/run1/u1",
      throwOnRetryable: true,
    });
    expect(m.sendEmailOutcome.mock.calls[1][1].idempotencyKey).toBe("auto-fill/run1/u2");
    const where = m.postFindMany.mock.calls[0][0];
    expect(where.where).toMatchObject({ autoFillRunId: "run1", status: { not: "cancelled" } });
    expect(where.orderBy).toEqual({ scheduledFor: "asc" });
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("Next week is booked: 3 posts for Vibe Surf School");
    expect(m.runUpdate).toHaveBeenCalledWith({ where: { id: "run1" }, data: { emailedAt: expect.any(Date) } });
  });

  it("R8: the count is the surviving rows, not postsBooked", async () => {
    m.postFindMany.mockResolvedValue([{ scheduledFor: threePosts[0].at, baseCaption: "one" }]);
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("Next week is booked: 1 post for Vibe Surf School");
  });

  it("R7: each owner's zone, falling back to the workspace's auto-fill zone", async () => {
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].text).toContain("10:00 AM EST");
    expect(m.sendEmailOutcome.mock.calls[1][0].text).toContain("5:00 AM HST");
  });

  it("a booked run with no posts and no children sends nothing", async () => {
    m.postFindMany.mockResolvedValue([]);
    expect(await sendAutoFillEmails("run1")).toEqual({ sent: 0, failed: 0 });
    expect(m.sendEmailOutcome).not.toHaveBeenCalled();
    expect(m.runUpdate).not.toHaveBeenCalled();
  });

  it("R3: no files considered sends nothing_came_in", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 0, postsBooked: 0 });
    m.postFindMany.mockResolvedValue([]);
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("No new photos or videos for Vibe Surf School");
  });

  it("R3: no posts but files left out for children sends nothing_came_in with the children line", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 4, postsBooked: 0, leftOutForChildren: 4 });
    m.postFindMany.mockResolvedValue([]);
    await sendAutoFillEmails("run1");
    const sent = m.sendEmailOutcome.mock.calls[0][0];
    expect(sent.subject).toBe("No new photos or videos for Vibe Surf School");
    expect(sent.text).toContain("4 files were left out because they may show a child.");
  });

  it("R2: couldNotFill sends could_not_fill with its own key", async () => {
    m.postFindMany.mockResolvedValue([]);
    await sendAutoFillEmails("run1", { couldNotFill: true });
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("Next week couldn't be filled for Vibe Surf School");
    expect(m.sendEmailOutcome.mock.calls[0][1].idempotencyKey).toBe("auto-fill/run1/could-not-fill/u1");
  });

  it("adds the upload link, empty times and reconnect platforms", async () => {
    // M1: the upload link goes with "Only 3 new files came in" (3 files, 5 free times).
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 3, emptyTimes: 2 });
    m.linkFindFirst.mockResolvedValue({ tokenSealed: "sealed" });
    m.connectionFindMany.mockResolvedValue([{ platform: "linkedin" }]);
    process.env.NEXTAUTH_URL = "https://app.test";
    await sendAutoFillEmails("run1");
    const text = m.sendEmailOutcome.mock.calls[0][0].text;
    expect(text).toContain("Send your team the upload link: https://app.test/");
    expect(text).toContain("LinkedIn needs reconnecting");
    expect(m.connectionFindMany.mock.calls[0][0].where).toMatchObject({
      workspaceId: "ws1",
      needsReconnect: true,
      platform: { in: ["instagram", "linkedin"] },
    });
  });

  it("M1: the 'Only N came in' count is the run's files considered, not the posts booked", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 2, postsBooked: 1, emptyTimes: 2 });
    m.postFindMany.mockResolvedValue([{ scheduledFor: threePosts[0].at, baseCaption: "one" }]);
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].text).toContain("Only 2 new files came in, so 2 posting times are empty.");
  });

  it("a link key that will not open counts as no link", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 3, emptyTimes: 1 });
    m.linkFindFirst.mockResolvedValue({ tokenSealed: "sealed" });
    m.openSecret.mockImplementation(() => {
      throw new Error("bad key");
    });
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].text).toContain("Make an upload link for your team in Settings.");
  });

  it("counts a refused or held send as failed and still sends to the others", async () => {
    m.sendEmailOutcome.mockResolvedValueOnce({ sent: false, reason: "refused" }).mockResolvedValueOnce({ sent: true });
    expect(await sendAutoFillEmails("run1")).toEqual({ sent: 1, failed: 1 });
    expect(m.runUpdate).toHaveBeenCalled();
  });

  it("lets a transient send error out so the step retries", async () => {
    m.sendEmailOutcome.mockRejectedValueOnce(new Error("429"));
    await expect(sendAutoFillEmails("run1")).rejects.toThrow("429");
  });
});
