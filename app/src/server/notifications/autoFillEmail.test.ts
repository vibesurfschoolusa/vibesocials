import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  runFindUnique: vi.fn(),
  runUpdate: vi.fn(),
  postFindMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
  memberFindMany: vi.fn(),
  connectionFindMany: vi.fn(),
  linkFindFirst: vi.fn(),
  mediaCount: vi.fn(),
  mediaFindMany: vi.fn(),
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
    mediaItem: { count: m.mediaCount, findMany: m.mediaFindMany },
    workspaceUploadLink: { findFirst: m.linkFindFirst },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmailOutcome: m.sendEmailOutcome }));
vi.mock("@/server/jobs/posting", () => ({ createPostJobForExistingMedia: vi.fn(), MediaItemUnavailableError: class extends Error {} }));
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
  leftOutUnreadable: 0,
  unusedGifs: 0,
  leftOut: { videosWithoutStills: 0, needApproval: 0, noPlatform: 0 },
  googleNeedsLocation: false,
  reconnect: [] as ("linkedin" | "x")[],
  noUsablePlatform: false,
  noFreeTimes: false,
  noneReadable: false,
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

  // R17: a finished run that booked nothing says so, and why.
  describe("nothing booked", () => {
    const nothing = { ...base, kind: "nothing_booked" as const, filesConsidered: 4 };

    it("week: its subject, how many files came in and, with no other reason, where to look", () => {
      const e = buildAutoFillEmail(nothing);
      expect(e.subject).toBe("Nothing was booked for next week for Vibe Surf School");
      expect(e.text).toContain("4 new files came in, but nothing was booked.");
      expect(e.text).toContain("Check Settings, Weekly auto-fill, then press Fill the next 7 days now.");
      expect(e.text).not.toContain("No new photos or videos");
    });

    it("Fill now: the next 7 days in the subject; one file is singular", () => {
      const e = buildAutoFillEmail({ ...nothing, runKind: "now", filesConsidered: 1 });
      expect(e.subject).toBe("Nothing was booked for the next 7 days for Vibe Surf School");
      expect(e.text).toContain("1 new file came in, but nothing was booked.");
    });

    it("gives the reasons in order: no usable platform, children, reconnect; then no fallback line", () => {
      const e = buildAutoFillEmail({ ...nothing, noUsablePlatform: true, leftOutForChildren: 2, reconnect: ["linkedin"] });
      const noPlatform =
        "None of the platforms ticked in Settings, Weekly auto-fill is connected. Connect one in Settings, Connections.";
      const children = "2 files were left out because they may show a child.";
      const reconnect = "LinkedIn needs reconnecting, so it was left out. Reconnect it in Settings, Connections.";
      for (const line of [noPlatform, children, reconnect]) expect(e.text).toContain(line);
      expect(e.text.indexOf("4 new files came in")).toBeLessThan(e.text.indexOf(noPlatform));
      expect(e.text.indexOf(noPlatform)).toBeLessThan(e.text.indexOf(children));
      expect(e.text.indexOf(children)).toBeLessThan(e.text.indexOf(reconnect));
      expect(e.text).not.toContain("Check Settings, Weekly auto-fill");
    });

    it("M2: every file left out for children says that, not that nothing came in", () => {
      const e = buildAutoFillEmail({ ...nothing, leftOutForChildren: 4 });
      expect(e.text).toContain("4 new files came in, but nothing was booked.");
      expect(e.text).toContain("4 files were left out because they may show a child.");
      expect(e.text).not.toContain("Check Settings, Weekly auto-fill");
    });

    it("Fill now with no free time: that line instead of the first, and no fallback line", () => {
      const e = buildAutoFillEmail({ ...nothing, runKind: "now", filesConsidered: 0, noFreeTimes: true });
      expect(e.subject).toBe("Nothing was booked for the next 7 days for Vibe Surf School");
      expect(e.text).toContain(
        "There are no free posting times in the next 7 days. Add posting times in Settings, Posting times.",
      );
      expect(e.text).not.toContain("came in");
      expect(e.text).not.toContain("Check Settings, Weekly auto-fill");
    });
  });

  it("could not fill", () => {
    const e = buildAutoFillEmail({ ...base, kind: "could_not_fill" });
    expect(e.subject).toBe("Next week couldn't be filled for Vibe Surf School");
    expect(e.text).toContain(
      "Vibe Socials couldn't fill next week automatically. Try Fill the next 7 days now in Settings, Weekly auto-fill.",
    );
  });

  // Red team follow-up 2026-12-24: Fill now promised an email, and a failed one sent none.
  it("could not fill, Fill now: names the next 7 days, and says what was booked before it stopped", () => {
    const e = buildAutoFillEmail({ ...base, kind: "could_not_fill", runKind: "now" });
    expect(e.subject).toBe("The next 7 days couldn't be filled for Vibe Surf School");
    expect(e.text).toContain(
      "Vibe Socials couldn't fill the next 7 days. Try Fill the next 7 days now again later in Settings, Weekly auto-fill.",
    );
    expect(e.text).not.toContain("next week");
    expect(e.text).not.toContain("before it stopped");
    const some = buildAutoFillEmail({ ...base, kind: "could_not_fill", runKind: "now", posts: threePosts.slice(0, 1) });
    expect(some.text).toContain("1 post was booked before it stopped. You can see it in the Queue.");
  });

  // Review 2026-12-25: "try again" could not help while the only new files were ones the AI refuses.
  it("could not fill because the AI refused the new files: says so and what to do", () => {
    for (const runKind of ["week", "now"] as const) {
      const text = buildAutoFillEmail({ ...base, kind: "could_not_fill", runKind, noneReadable: true }).text;
      expect(text).toContain(
        "The AI refused the new photos and videos, so none could be picked. One or more may be damaged or in a format it can't open.",
      );
      expect(text).toContain("Add new ones, or check the files in Media and delete the ones that don't open.");
      expect(text).toContain("If they all open, press Fill the next 7 days now in Settings, Weekly auto-fill, later.");
      expect(text).not.toContain("couldn't fill");
    }
  });

  // Red team follow-up 2026-12-24: a file the AI refuses was left out unsaid.
  it("says a file that could not be read was left out, in a booked and a nothing-booked email", () => {
    const one = "1 file could not be read, so it was left out of auto-fill. To have it tried again, press Undo on it in Media.";
    expect(buildAutoFillEmail({ ...base, posts: threePosts, leftOutUnreadable: 1 }).text).toContain(one);
    const none = buildAutoFillEmail({ ...base, kind: "nothing_booked", leftOutUnreadable: 2 }).text;
    expect(none).toContain("2 files could not be read, so they were left out of auto-fill. To have them tried again, press Undo on them in Media.");
    // It explains one file, not the whole run, so where to look is still said.
    expect(none).toContain("Check Settings, Weekly auto-fill");
  });

  // Red team follow-up 2026-12-24: "No new photos or videos came in" read as a fault to someone who sent GIFs.
  it("nothing came in but GIFs: says auto-fill doesn't use them", () => {
    const e = buildAutoFillEmail({ ...base, kind: "nothing_came_in", filesConsidered: 0, unusedGifs: 2 });
    expect(e.text).toContain("Auto-fill doesn't use GIFs, so your 2 unused GIFs were left out.");
    expect(e.text).toContain("No new photos or videos came in, so nothing was booked.");
    expect(buildAutoFillEmail({ ...base, kind: "nothing_came_in", unusedGifs: 1 }).text).toContain("so your 1 unused GIF was left out.");
    expect(buildAutoFillEmail({ ...base, kind: "nothing_came_in" }).text).not.toContain("GIF");
  });

  // Review 2026-12-25: these owners were told that no new files came in.
  describe("files that came in but were passed over", () => {
    const leftOut = { videosWithoutStills: 1, needApproval: 2, noPlatform: 5 };

    it("nothing usable: never says none came in, and gives each reason with what to do", () => {
      const { subject, text } = buildAutoFillEmail({ ...base, kind: "nothing_came_in", filesConsidered: 0, leftOut });
      expect(subject).toBe("Nothing was booked for next week for Vibe Surf School");
      expect(text).not.toContain("came in");
      expect(text).toContain("None of the new photos and videos could be used, so nothing was booked.");
      expect(text).toContain("5 files were left out because none of your working auto-fill platforms can take them.");
      expect(text).toContain("2 files were left out because a team member added them and posts need an owner's approval.");
      expect(text).toContain("1 video was left out because auto-fill has no still pictures of it to look at.");
    });

    it("some booked, some times empty: says how many could be used, not how many came in", () => {
      const { text } = buildAutoFillEmail({ ...base, posts: threePosts.slice(0, 1), filesConsidered: 1, emptyTimes: 2, leftOut });
      expect(text).toContain("Only 1 new file could be used, so 2 posting times are empty.");
      expect(text).toContain("5 files were left out");
    });

    it("Google with no business location says so, and never that no platform is connected", () => {
      const { text } = buildAutoFillEmail({ ...base, kind: "nothing_booked", noUsablePlatform: true, googleNeedsLocation: true });
      expect(text).toContain("has no business location chosen, so it was left out. Choose one in Settings, Connections.");
      expect(text).not.toContain("is connected");
    });
  });

  it("says how many photos a post with several has, and nothing for one photo", () => {
    const [first, second] = threePosts;
    const { text } = buildAutoFillEmail({ ...base, posts: [{ ...first, photos: 4 }, second] });
    expect(text.match(/\d+ photos/g)).toEqual(["4 photos"]);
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
    createdAt: new Date("2026-12-17T14:00:00.000Z"),
  };
  const owners = [
    { userId: "u1", user: { email: "a@x.test", timeZone: "America/New_York" } },
    { userId: "u2", user: { email: "b@x.test", timeZone: null } },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    m.runFindUnique.mockResolvedValue(run);
    m.postFindMany.mockResolvedValue(
      threePosts.map((p) => ({ scheduledFor: p.at, baseCaption: p.caption, _count: { media: 0 } })),
    );
    m.workspaceFindUnique.mockResolvedValue({
      name: "Vibe Surf School",
      autoFillTimeZone: "Pacific/Honolulu",
      autoFillPlatforms: ["instagram", "linkedin"],
    });
    m.memberFindMany.mockResolvedValue(owners);
    m.connectionFindMany.mockResolvedValue([]);
    m.linkFindFirst.mockResolvedValue(null);
    m.mediaCount.mockResolvedValue(0);
    m.mediaFindMany.mockResolvedValue([]);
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
    m.postFindMany.mockResolvedValue([{ scheduledFor: threePosts[0].at, baseCaption: "one", _count: { media: 0 } }]);
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("Next week is booked: 1 post for Vibe Surf School");
  });

  it("R7: each owner's zone, falling back to the workspace's auto-fill zone", async () => {
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].text).toContain("10:00 AM EST");
    expect(m.sendEmailOutcome.mock.calls[1][0].text).toContain("5:00 AM HST");
  });

  it("a run whose every post was cancelled before the email sends nothing: the owner has seen them", async () => {
    m.postFindMany.mockResolvedValue([]);
    expect(await sendAutoFillEmails("run1")).toEqual({ sent: 0, failed: 0 });
    expect(m.sendEmailOutcome).not.toHaveBeenCalled();
    expect(m.runUpdate).not.toHaveBeenCalled();
  });

  it("R17: no files considered sends nothing_came_in", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 0, postsBooked: 0, emptyTimes: 2 });
    m.postFindMany.mockResolvedValue([]);
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("No new photos or videos for Vibe Surf School");
  });

  it("R17: files came in but nothing was booked sends nothing_booked, under the booked email's key", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 4, postsBooked: 0, emptyTimes: 2 });
    m.postFindMany.mockResolvedValue([]);
    m.connectionFindMany.mockResolvedValue([{ platform: "instagram", needsReconnect: false }]);
    expect(await sendAutoFillEmails("run1")).toEqual({ sent: 2, failed: 0 });
    const [sent, options] = m.sendEmailOutcome.mock.calls[0];
    expect(sent.subject).toBe("Nothing was booked for next week for Vibe Surf School");
    expect(sent.text).toContain("4 new files came in, but nothing was booked.");
    expect(sent.text).toContain("Check Settings, Weekly auto-fill, then press Fill the next 7 days now.");
    expect(options.idempotencyKey).toBe("auto-fill/run1/u1");
    expect(m.runUpdate).toHaveBeenCalledWith({ where: { id: "run1" }, data: { emailedAt: expect.any(Date) } });
  });

  it("M2: every file left out for children sends nothing_booked with the children line", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 4, postsBooked: 0, emptyTimes: 2, leftOutForChildren: 4 });
    m.postFindMany.mockResolvedValue([]);
    m.connectionFindMany.mockResolvedValue([{ platform: "instagram", needsReconnect: false }]);
    await sendAutoFillEmails("run1");
    const sent = m.sendEmailOutcome.mock.calls[0][0];
    expect(sent.subject).toBe("Nothing was booked for next week for Vibe Surf School");
    expect(sent.text).toContain("4 files were left out because they may show a child.");
    expect(sent.text).not.toContain("No new photos or videos");
  });

  it("R17: with no ticked platform connected and working, says so before the reconnect lines", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 4, postsBooked: 0, emptyTimes: 2 });
    m.postFindMany.mockResolvedValue([]);
    m.connectionFindMany.mockResolvedValue([{ platform: "linkedin", needsReconnect: true }]);
    await sendAutoFillEmails("run1");
    const { text } = m.sendEmailOutcome.mock.calls[0][0];
    const noPlatform = "None of the platforms ticked in Settings, Weekly auto-fill is connected. Connect one in Settings, Connections.";
    expect(text).toContain(noPlatform);
    expect(text.indexOf(noPlatform)).toBeLessThan(text.indexOf("LinkedIn needs reconnecting"));
  });

  it("R17: a Fill now with no free time sends nothing_booked with the no-free-times line", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, kind: "now", filesConsidered: 0, postsBooked: 0, emptyTimes: 0 });
    m.postFindMany.mockResolvedValue([]);
    m.connectionFindMany.mockResolvedValue([{ platform: "instagram", needsReconnect: false }]);
    await sendAutoFillEmails("run1", { noFreeTimes: true });
    const [sent, options] = m.sendEmailOutcome.mock.calls[0];
    expect(sent.subject).toBe("Nothing was booked for the next 7 days for Vibe Surf School");
    expect(sent.text).toContain("There are no free posting times in the next 7 days. Add posting times in Settings, Posting times.");
    expect(options.idempotencyKey).toBe("auto-fill/run1/u1");
  });

  it("R17: no free time with posts an earlier try booked sends the booked email", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 0, postsBooked: 3, emptyTimes: 0 });
    await sendAutoFillEmails("run1", { noFreeTimes: true });
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("Next week is booked: 3 posts for Vibe Surf School");
  });

  it("R17: a week with no free time and no posts stays silent", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 0, postsBooked: 0, emptyTimes: 0 });
    m.postFindMany.mockResolvedValue([]);
    expect(await sendAutoFillEmails("run1", { noFreeTimes: true })).toEqual({ sent: 0, failed: 0 });
    expect(m.sendEmailOutcome).not.toHaveBeenCalled();
  });

  it("R2: couldNotFill sends could_not_fill with its own key", async () => {
    m.postFindMany.mockResolvedValue([]);
    await sendAutoFillEmails("run1", { couldNotFill: true });
    expect(m.sendEmailOutcome.mock.calls[0][0].subject).toBe("Next week couldn't be filled for Vibe Surf School");
    expect(m.sendEmailOutcome.mock.calls[0][1].idempotencyKey).toBe("auto-fill/run1/could-not-fill/u1");
  });

  it("counts the files this run marked, by the run's own time", async () => {
    m.mediaCount.mockResolvedValue(1);
    await sendAutoFillEmails("run1");
    expect(m.mediaCount).toHaveBeenCalledTimes(1);
    expect(m.mediaCount).toHaveBeenCalledWith({
      where: { workspaceId: "ws1", deletedAt: null, autoFillSkippedAt: run.createdAt },
    });
    expect(m.sendEmailOutcome.mock.calls[0][0].text).toContain("1 file could not be read");
  });

  it("with nothing else in, counts the workspace's unused GIFs", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 0, postsBooked: 0, emptyTimes: 2 });
    m.postFindMany.mockResolvedValue([]);
    m.mediaCount.mockImplementation(async ({ where }: { where: { mimeType?: string } }) => (where.mimeType === "image/gif" ? 3 : 0));
    await sendAutoFillEmails("run1");
    expect(m.mediaCount).toHaveBeenCalledWith({
      where: {
        workspaceId: "ws1",
        mimeType: "image/gif",
        deletedAt: null,
        lastUsedAt: null,
        autoFillSkippedAt: null,
        createdAt: { gte: expect.any(Date) },
      },
    });
    expect(m.sendEmailOutcome.mock.calls[0][0].text).toContain("your 3 unused GIFs were left out");
  });

  it("adds the upload link, empty times and reconnect platforms", async () => {
    // M1: the upload link goes with "Only 3 new files came in" (3 files, 5 free times).
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 3, emptyTimes: 2 });
    m.linkFindFirst.mockResolvedValue({ tokenSealed: "sealed" });
    m.connectionFindMany.mockResolvedValue([
      { platform: "instagram", needsReconnect: false },
      { platform: "linkedin", needsReconnect: true },
    ]);
    process.env.NEXTAUTH_URL = "https://app.test";
    await sendAutoFillEmails("run1");
    const text = m.sendEmailOutcome.mock.calls[0][0].text;
    expect(text).toContain("Send your team the upload link: https://app.test/");
    expect(text).toContain("LinkedIn needs reconnecting");
    expect(text).not.toContain("Instagram needs reconnecting");
    // One read of the ticked platforms' connections answers both questions.
    expect(m.connectionFindMany.mock.calls[0][0]).toEqual({
      where: { workspaceId: "ws1", platform: { in: ["instagram", "linkedin"] } },
      select: { platform: true, needsReconnect: true, metadata: true },
    });
  });

  it("M1: the 'Only N came in' count is the run's files considered, not the posts booked", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 2, postsBooked: 1, emptyTimes: 2 });
    m.postFindMany.mockResolvedValue([{ scheduledFor: threePosts[0].at, baseCaption: "one", _count: { media: 0 } }]);
    await sendAutoFillEmails("run1");
    expect(m.sendEmailOutcome.mock.calls[0][0].text).toContain("Only 2 new files came in, so 2 posting times are empty.");
  });

  it("a YouTube-only workspace that got photos is told why they were left out", async () => {
    m.runFindUnique.mockResolvedValue({ ...run, filesConsidered: 0, postsBooked: 0, emptyTimes: 2 });
    m.postFindMany.mockResolvedValue([]);
    m.workspaceFindUnique.mockResolvedValue({ name: "Surf", autoFillTimeZone: "UTC", autoFillPlatforms: ["youtube"] });
    m.connectionFindMany.mockResolvedValue([{ platform: "youtube", needsReconnect: false, metadata: null }]);
    m.mediaFindMany.mockResolvedValue(
      ["a", "b"].map((id) => ({ id, mimeType: "image/jpeg", storageLocation: "x", sizeBytes: 1, createdAt: new Date(), videoFrames: null })),
    );
    await sendAutoFillEmails("run1");
    const { subject, text } = m.sendEmailOutcome.mock.calls[0][0];
    expect(subject).toBe("Nothing was booked for next week for Surf");
    expect(text).toContain("2 files were left out because none of your working auto-fill platforms can take them.");
  });

  it("a week with no empty time reads no left-out counts", async () => {
    await sendAutoFillEmails("run1");
    expect(m.mediaFindMany).not.toHaveBeenCalled();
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
