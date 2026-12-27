import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  linkFindUniqueMock,
  postFindManyMock,
  postFindFirstMock,
  photoRowsMock,
  connectionFindManyMock,
  memberFindManyMock,
  sendEmailMock,
  workspaceFindUniqueMock,
  rateLimitRows,
  createHook,
} = vi.hoisted(() => ({
  // R124-F: the owners' email window (consumeFixedWindow) and each owner's
  // "named up to" mark run for real on this store.
  rateLimitRows: new Map<string, { count: number; expiresAt?: Date }>(),
  /** R124-F review: runs before a create, to stage another send's write in between. */
  createHook: { fn: undefined as ((key: string) => void) | undefined },
  workspaceFindUniqueMock: vi.fn(),
  linkFindUniqueMock: vi.fn(),
  postFindManyMock: vi.fn(),
  postFindFirstMock: vi.fn(),
  photoRowsMock: vi.fn(),
  connectionFindManyMock: vi.fn(),
  memberFindManyMock: vi.fn(),
  sendEmailMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceReviewLink: { findUnique: linkFindUniqueMock },
    postJob: { findMany: postFindManyMock, findFirst: postFindFirstMock },
    postJobMedia: { findMany: photoRowsMock },
    socialConnection: { findMany: connectionFindManyMock },
    workspaceMember: { findMany: memberFindManyMock },
    workspace: { findUnique: workspaceFindUniqueMock },
    rateLimitEntry: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { key: string };
        create: { count: number; expiresAt?: Date };
        update: { count?: { increment: number }; expiresAt?: Date };
      }) => {
        const row = rateLimitRows.get(where.key);
        if (!row) {
          rateLimitRows.set(where.key, { count: create.count, expiresAt: create.expiresAt });
        } else {
          if (update.count) row.count += update.count.increment;
          if (update.expiresAt) row.expiresAt = update.expiresAt;
        }
        return { key: where.key, ...rateLimitRows.get(where.key)! };
      },
      findUnique: async ({ where }: { where: { key: string } }) => {
        const row = rateLimitRows.get(where.key);
        return row ? { key: where.key, ...row } : null;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { key: string; expiresAt?: { lt: Date } };
        data: { expiresAt: Date };
      }) => {
        const row = rateLimitRows.get(where.key);
        if (!row) return { count: 0 };
        if (where.expiresAt && !(row.expiresAt && row.expiresAt.getTime() < where.expiresAt.lt.getTime())) return { count: 0 };
        row.expiresAt = data.expiresAt;
        return { count: 1 };
      },
      create: async ({ data }: { data: { key: string; count: number; expiresAt: Date } }) => {
        createHook.fn?.(data.key);
        if (rateLimitRows.has(data.key)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        rateLimitRows.set(data.key, { count: data.count, expiresAt: data.expiresAt });
        return data;
      },
      deleteMany: async ({ where }: { where: { key?: string } }) => ({
        count: where.key !== undefined && rateLimitRows.delete(where.key) ? 1 : 0,
      }),
    },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: sendEmailMock }));

import { generateInviteToken, hashInviteToken } from "@/lib/inviteToken";

import { findActiveReviewLink, listReviewPosts, notifyOwnersOfClientChange, storyPairWhere } from "./reviewLink";

const NOW = new Date("2026-11-10T12:00:00Z");
/** The cards listReviewPosts answers (R7: with `more` beside them). */
const cards = async () => (await listReviewPosts("ws-1", NOW)).posts;
const DAY = 24 * 60 * 60 * 1000;

function linkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    workspaceId: "ws-1",
    revokedAt: null,
    workspace: { name: "Surf Co" },
    ...overrides,
  };
}

/** A post row as the list query selects it, plus fields it must never pass on. */
function postRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "post-1",
    status: "scheduled",
    updatedAt: new Date("2026-11-10T09:30:00.250Z"),
    scheduledFor: new Date("2026-11-12T15:00:00Z"),
    baseCaption: "Dawn patrol tomorrow",
    perPlatformOverrides: null,
    publishMetadata: { targetPlatforms: ["instagram", "facebook_page"], tiktok: { privacyLevel: "SELF_ONLY" } },
    clientApprovedAt: null,
    clientChangeRequestedAt: null,
    clientNote: null,
    mediaItem: {
      baseCaption: "media caption",
      perPlatformOverrides: null,
      storageLocation: "https://store.public.blob.vercel-storage.com/a.jpg",
      mimeType: "image/jpeg",
    },
    // Never selected by the real query; here to prove the mapper drops them.
    userId: "user-1",
    workspaceId: "ws-1",
    ...overrides,
  };
}

beforeEach(() => {
  for (const mock of [
    linkFindUniqueMock,
    postFindManyMock,
    postFindFirstMock,
    photoRowsMock,
    connectionFindManyMock,
    memberFindManyMock,
    sendEmailMock,
    workspaceFindUniqueMock,
  ]) {
    mock.mockReset();
  }
  rateLimitRows.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});

  postFindManyMock.mockResolvedValue([]);
  photoRowsMock.mockResolvedValue([]);
  connectionFindManyMock.mockResolvedValue([]);
  workspaceFindUniqueMock.mockResolvedValue({ companyWebsite: null, defaultHashtags: null });
  memberFindManyMock.mockResolvedValue([
    { user: { id: "owner-1", email: "a@example.com" } },
    { user: { id: "owner-2", email: "b@example.com" } },
  ]);
  sendEmailMock.mockResolvedValue(undefined);
  process.env.NEXTAUTH_URL = "https://app.example";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.NEXTAUTH_URL;
});

describe("findActiveReviewLink", () => {
  it("finds a made token by the SHA-256 hash of it", async () => {
    const { raw, hash } = generateInviteToken();
    expect(hash).toBe(hashInviteToken(raw));
    linkFindUniqueMock.mockResolvedValue(linkRow());

    expect(await findActiveReviewLink(raw)).toEqual({
      id: "link-1",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
    });
    expect(linkFindUniqueMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: hash } }),
    );
  });

  it("gives null while the workspace is paused, and the link again after a resume", async () => {
    const { raw } = generateInviteToken();
    linkFindUniqueMock.mockResolvedValue(
      linkRow({ workspace: { name: "Surf Co", pausedAt: new Date("2026-11-10T08:00:00Z"), pausedReason: "Unpaid." } }),
    );
    expect(await findActiveReviewLink(raw)).toBeNull();

    linkFindUniqueMock.mockResolvedValue(linkRow({ workspace: { name: "Surf Co", pausedAt: null, pausedReason: null } }));
    expect(await findActiveReviewLink(raw)).toMatchObject({ id: "link-1", workspaceId: "ws-1", workspaceName: "Surf Co" });
  });

  it("reads the pause fields with the link, in the same query", async () => {
    const { raw } = generateInviteToken();
    linkFindUniqueMock.mockResolvedValue(linkRow());
    await findActiveReviewLink(raw);
    expect(linkFindUniqueMock.mock.calls[0][0].select.workspace).toEqual({
      select: { name: true, pausedAt: true, pausedReason: true },
    });
  });

  it("gives null for an unknown token and for a revoked one alike", async () => {
    const { raw } = generateInviteToken();
    linkFindUniqueMock.mockResolvedValue(null);
    expect(await findActiveReviewLink(raw)).toBeNull();

    linkFindUniqueMock.mockResolvedValue(linkRow({ revokedAt: new Date() }));
    expect(await findActiveReviewLink(raw)).toBeNull();
  });

  it("does not look up a value that cannot be a token", async () => {
    expect(await findActiveReviewLink("short")).toBeNull();
    expect(await findActiveReviewLink(`${"A".repeat(42)}%`)).toBeNull();
    expect(linkFindUniqueMock).not.toHaveBeenCalled();
  });
});

describe("listReviewPosts", () => {
  it("asks only for the workspace's scheduled posts in the next 60 days, earliest first, at most 100", async () => {
    await cards();

    const scheduledQuery = postFindManyMock.mock.calls[0][0];
    expect(scheduledQuery.where).toEqual({
      workspaceId: "ws-1",
      status: "scheduled",
      scheduledFor: { gte: NOW, lte: new Date(NOW.getTime() + 60 * DAY) },
    });
    expect(scheduledQuery.orderBy).toEqual([{ scheduledFor: "asc" }, { id: "asc" }]);
    // R7-client-journey L5: the 100 counts cards, and a feed card may fold its
    // Story in, so up to two rows a card plus one to tell there are more.
    expect(scheduledQuery.take).toBe(201);
  });

  it("asks for the drafts the client asked to change in the last 30 days, and nothing else", async () => {
    await cards();

    const changedQuery = postFindManyMock.mock.calls[1][0];
    expect(changedQuery.where).toEqual({
      workspaceId: "ws-1",
      status: "draft",
      clientChangeRequestedAt: { gte: new Date(NOW.getTime() - 30 * DAY) },
    });
    expect(changedQuery.take).toBe(201);
    // Neither query can return a published, failed or cancelled post, or another workspace's.
    for (const [query] of postFindManyMock.mock.calls) {
      expect(query.where.workspaceId).toBe("ws-1");
      expect(["scheduled", "draft"]).toContain(query.where.status);
    }
  });

  it("selects no user, email, token or settings", async () => {
    await cards();
    for (const [query] of postFindManyMock.mock.calls) {
      const selected = JSON.stringify(query.select);
      expect(selected).not.toContain("user");
      expect(selected).not.toContain("email");
      expect(selected).not.toContain("workspaceId");
    }
  });

  it("passes on only the documented fields of a scheduled post", async () => {
    postFindManyMock.mockResolvedValueOnce([postRow()]).mockResolvedValueOnce([]);

    const posts = await cards();

    expect(posts).toEqual([
      {
        id: "post-1",
        scheduledFor: "2026-11-12T15:00:00.000Z",
        platforms: ["Instagram", "Facebook Page"],
        caption: "Dawn patrol tomorrow",
        platformCaptions: [],
        media: { url: "https://store.public.blob.vercel-storage.com/a.jpg", mimeType: "image/jpeg" },
        mediaCount: 1,
        state: "none",
        note: null,
        version: "2026-11-10T09:30:00.250Z",
      },
    ]);
    const text = JSON.stringify(posts);
    for (const secret of ["user-1", "ws-1", "SELF_ONLY", "media caption"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("lists each platform's own caption under the main one, by platform name", async () => {
    postFindManyMock
      .mockResolvedValueOnce([
        postRow({
          perPlatformOverrides: { instagram: "IG text", x: "not a target", junk: "no" },
        }),
      ])
      .mockResolvedValueOnce([]);

    const [post] = await cards();

    expect(post.platformCaptions).toEqual([{ label: "Instagram", text: "IG text" }]);
  });

  it("names the connected platforms when the post has no chosen ones", async () => {
    postFindManyMock.mockResolvedValueOnce([postRow({ publishMetadata: null })]).mockResolvedValueOnce([]);
    connectionFindManyMock.mockResolvedValue([{ platform: "youtube" }, { platform: "tiktok" }]);

    const [post] = await cards();

    expect(connectionFindManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1" },
      select: { platform: true },
    });
    expect(post.platforms).toEqual(["TikTok", "YouTube"]);
  });

  it("shows every photo in order and the client's approval", async () => {
    postFindManyMock
      .mockResolvedValueOnce([postRow({ clientApprovedAt: new Date("2026-11-10T08:00:00Z") })])
      .mockResolvedValueOnce([]);
    const photos = [1, 2, 3].map((n) => `https://b/${n}.jpg`);
    photoRowsMock.mockResolvedValue(photos.map((storageLocation) => ({ postJobId: "post-1", mediaItem: { storageLocation } })));

    const [post] = await cards();

    expect(photoRowsMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { postJobId: { in: ["post-1"] } }, orderBy: { position: "asc" } }),
    );
    expect(post.mediaCount).toBe(3);
    expect(post.photos).toEqual(photos);
    expect(post.state).toBe("approved");
  });

  it("shows a recent change request with the client's note, in time order with the rest", async () => {
    postFindManyMock
      .mockResolvedValueOnce([
        postRow({ id: "later", scheduledFor: new Date("2026-11-20T10:00:00Z") }),
      ])
      .mockResolvedValueOnce([
        postRow({
          id: "changed",
          status: "draft",
          scheduledFor: new Date("2026-11-15T10:00:00Z"),
          clientChangeRequestedAt: new Date("2026-11-09T10:00:00Z"),
          clientNote: "Use the <b>other</b> photo",
        }),
      ]);

    const posts = await cards();

    expect(posts.map((post) => post.id)).toEqual(["changed", "later"]);
    expect(posts[0]).toMatchObject({ state: "change_requested", note: "Use the <b>other</b> photo" });
    expect(posts[1]).toMatchObject({ state: "none", note: null });
  });

  it("selects the status and the version", async () => {
    await cards();
    for (const [query] of postFindManyMock.mock.calls) {
      expect(query.select.status).toBe(true);
      expect(query.select.updatedAt).toBe(true);
    }
  });

  it("says Change requested only for a draft: a scheduled post keeps its buttons whatever its columns say", async () => {
    postFindManyMock
      .mockResolvedValueOnce([
        postRow({
          clientChangeRequestedAt: new Date("2026-11-09T10:00:00Z"),
          clientNote: "old note",
          clientApprovedAt: null,
        }),
      ])
      .mockResolvedValueOnce([]);

    const [post] = await cards();

    expect(post.state).toBe("none");
    expect(post.note).toBeNull();
  });

  it("does not ask for counts or connections when there is nothing to show", async () => {
    expect(await cards()).toEqual([]);
    expect(photoRowsMock).not.toHaveBeenCalled();
    expect(connectionFindManyMock).not.toHaveBeenCalled();
  });
});

describe("listReviewPosts - the text that will be published", () => {
  const FOOTER = "\n\nFor more info visit surfco.example\n\n#surf #florida";

  beforeEach(() => {
    workspaceFindUniqueMock.mockResolvedValue({
      companyWebsite: "surfco.example",
      defaultHashtags: "#surf #florida",
    });
  });

  it("reads only the footer fields of the link's workspace", async () => {
    postFindManyMock.mockResolvedValueOnce([postRow()]).mockResolvedValueOnce([]);
    await cards();
    expect(workspaceFindUniqueMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      select: { companyWebsite: true, defaultHashtags: true, trackWebsiteLinks: true, websiteLine: true },
    });
  });

  it("adds the workspace footer to the main caption and to each platform's own caption", async () => {
    postFindManyMock
      .mockResolvedValueOnce([postRow({ perPlatformOverrides: { instagram: "IG text" } })])
      .mockResolvedValueOnce([]);

    const [post] = await cards();

    expect(post.caption).toBe(`Dawn patrol tomorrow${FOOTER}`);
    expect(post.platformCaptions).toEqual([{ label: "Instagram", text: `IG text${FOOTER}` }]);
  });

  it("shows an X caption without @-mentions, as X publishes it", async () => {
    postFindManyMock
      .mockResolvedValueOnce([
        postRow({
          publishMetadata: { targetPlatforms: ["x"] },
          perPlatformOverrides: { x: "Thanks @ana_surf for the lesson" },
        }),
      ])
      .mockResolvedValueOnce([]);

    const [post] = await cards();

    // R59 new-customer-2 L2: in running text only the "@" goes.
    expect(post.platformCaptions).toEqual([{ label: "X", text: `Thanks ana_surf for the lesson${FOOTER}` }]);
  });

  it("removes a mention on its own line whole from the X caption", async () => {
    postFindManyMock
      .mockResolvedValueOnce([
        postRow({
          publishMetadata: { targetPlatforms: ["x"] },
          perPlatformOverrides: { x: "Thanks for the lesson\n\n@ana_surf" },
        }),
      ])
      .mockResolvedValueOnce([]);

    const [post] = await cards();

    expect(post.platformCaptions).toEqual([{ label: "X", text: `Thanks for the lesson${FOOTER}` }]);
  });

  // 20: with tracking tags on, each platform's text shows the tagged link the
  // publish function sends; the general caption has no platform, so it stays plain.
  it("shows each platform's tagged link when the workspace has tracking tags on", async () => {
    workspaceFindUniqueMock.mockResolvedValue({
      companyWebsite: "surfco.example",
      defaultHashtags: "#surf #florida",
      trackWebsiteLinks: true,
    });
    postFindManyMock
      .mockResolvedValueOnce([
        postRow({
          publishMetadata: { targetPlatforms: ["x", "linkedin"] },
          perPlatformOverrides: { x: "X text", linkedin: "LinkedIn text" },
        }),
      ])
      .mockResolvedValueOnce([]);

    const [post] = await cards();
    const tagged = (source: string) =>
      `\n\nFor more info visit surfco.example/?utm_source=${source}&utm_medium=social&utm_campaign=vibesocials\n\n#surf #florida`;

    expect(post.caption).toBe(`Dawn patrol tomorrow${FOOTER}`);
    expect(post.platformCaptions).toEqual(
      expect.arrayContaining([
        { label: "X", text: `X text${tagged("x")}` },
        { label: "LinkedIn", text: `LinkedIn text${tagged("linkedin")}` },
      ]),
    );
  });

  // R96-L: the client sees the workspace's own Website line, as the post will carry it.
  it("shows the workspace's Website line, and the website alone when it is empty", async () => {
    workspaceFindUniqueMock.mockResolvedValue({
      companyWebsite: "surfco.example",
      defaultHashtags: "#surf #florida",
      websiteLine: "Más información en",
    });
    postFindManyMock
      .mockResolvedValueOnce([postRow({ perPlatformOverrides: { instagram: "IG text" } })])
      .mockResolvedValueOnce([]);
    const [post] = await cards();
    const spanish = "\n\nMás información en surfco.example\n\n#surf #florida";
    expect(post.caption).toBe(`Dawn patrol tomorrow${spanish}`);
    expect(post.platformCaptions).toEqual([{ label: "Instagram", text: `IG text${spanish}` }]);

    workspaceFindUniqueMock.mockResolvedValue({
      companyWebsite: "surfco.example",
      defaultHashtags: "#surf #florida",
      websiteLine: "",
    });
    postFindManyMock.mockResolvedValueOnce([postRow()]).mockResolvedValueOnce([]);
    const [alone] = await cards();
    expect(alone.caption).toBe("Dawn patrol tomorrow\n\nsurfco.example\n\n#surf #florida");
  });

  it("shows the caption as is when the workspace has no footer", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ companyWebsite: null, defaultHashtags: "  " });
    postFindManyMock.mockResolvedValueOnce([postRow()]).mockResolvedValueOnce([]);
    const [post] = await cards();
    expect(post.caption).toBe("Dawn patrol tomorrow");
  });

  it("puts no other workspace field into the answer", async () => {
    workspaceFindUniqueMock.mockResolvedValue({
      companyWebsite: "surfco.example",
      defaultHashtags: null,
      // Not selected by the real query; here to prove nothing else is copied.
      name: "Secret Name",
      googleButtonUrl: "https://private.example",
    });
    postFindManyMock.mockResolvedValueOnce([postRow()]).mockResolvedValueOnce([]);
    const text = JSON.stringify(await cards());
    expect(text).not.toContain("Secret Name");
    expect(text).not.toContain("private.example");
  });
});

describe("notifyOwnersOfClientChange", () => {
  // R124-F: change requests are grouped as approval requests are: at most one
  // email per owner, per link, per 10 minutes; the email names every post
  // still waiting on a change, so the ones asked while the window was used
  // fold into the next one.
  const T0 = new Date("2026-11-10T17:41:00Z");
  /** The rows still held as drafts for a change request (what the query reads). */
  let pending: Array<Record<string, unknown>>;

  const pendingRow = (id: string, at: Date, overrides: Record<string, unknown> = {}) => ({
    id,
    storyOfPostJobId: null,
    scheduledFor: new Date("2026-11-12T15:00:00Z"),
    baseCaption: `Caption of ${id}`,
    clientNote: `Note on ${id}`,
    clientChangeRequestedAt: at,
    mediaItem: { baseCaption: "media caption" },
    ...overrides,
  });

  /** One change request at `at`: its row is now pending, then the owners are told. */
  async function request(id: string, at: Date, extra: Record<string, unknown> = {}) {
    vi.setSystemTime(at);
    pending.unshift(pendingRow(id, at));
    await notifyOwnersOfClientChange({
      postJobId: id,
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      linkId: "link-1",
      note: `Note on ${id}`,
      requestedAt: at,
      ...extra,
    });
  }

  const sentTo = (address: string) =>
    sendEmailMock.mock.calls.filter((call) => call[0].to === address).map((call) => call[0] as { subject: string; html: string });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    pending = [];
    postFindManyMock.mockImplementation(async () => pending);
    sendEmailMock.mockResolvedValue(true);
  });

  it("one request: emails every owner at once, keyed on the post and the request time", async () => {
    await request("post-1", T0);

    expect(postFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: "ws-1",
          status: "draft",
          clientChangeRequestedAt: { gte: new Date(T0.getTime() - 30 * DAY) },
        },
      }),
    );
    expect(memberFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-1", role: "owner" } }),
    );
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: "a@example.com", subject: "Surf Co: your client asked for a change" }),
      { idempotencyKey: "client-change/post-1/2026-11-10T17:41:00.000Z/owner-1" },
    );
    const [params, options] = sendEmailMock.mock.calls[1];
    expect(params.html).toContain("Note on post-1");
    expect(params.html).toContain("Caption of post-1");
    expect(params.html).toContain('href="https://app.example/go?w=ws-1&amp;to=%2Fqueue"');
    // Only new requests: no line for earlier ones.
    expect(params.html).not.toContain("earlier request");
    // Best-effort: never the retrying mode.
    expect(options).not.toHaveProperty("throwOnRetryable");
  });

  it("25 requests in a minute: one email per owner, the first one", async () => {
    for (let i = 1; i <= 25; i += 1) {
      await request(`post-${i}`, new Date(T0.getTime() + i * 2_000));
    }
    expect(sentTo("a@example.com")).toHaveLength(1);
    expect(sentTo("b@example.com")).toHaveLength(1);
    expect(sentTo("a@example.com")[0].subject).toBe("Surf Co: your client asked for a change");
  });

  it("requests across two windows: the held ones count as new in the next email; the one already named is 'earlier'", async () => {
    for (let i = 1; i <= 25; i += 1) {
      await request(`post-${i}`, new Date(T0.getTime() + i * 2_000));
    }
    await request("post-26", new Date("2026-11-10T17:55:00Z"));

    const owner = sentTo("a@example.com");
    expect(owner).toHaveLength(2);
    expect(owner[1].subject).toBe("Surf Co: your client asked for changes to 25 posts");
    expect(owner[1].html).toContain("Caption of post-26");
    expect(owner[1].html).toContain("Caption of post-17<");
    expect(owner[1].html).not.toContain("Caption of post-1<");
    expect(owner[1].html).toContain("And 15 more: open the Queue to see them.");
    expect(owner[1].html).toContain("1 earlier request is still waiting in the Queue.");
    expect(sentTo("b@example.com")).toHaveLength(2);
  });

  it("one new request and 3 earlier ones still waiting: the email is about the new one", async () => {
    await request("post-1", T0);
    await request("post-2", new Date("2026-11-10T17:55:00Z"));
    await request("post-3", new Date("2026-11-10T18:05:00Z"));
    await request("post-4", new Date("2026-11-10T18:15:00Z"));

    const owner = sentTo("a@example.com");
    expect(owner).toHaveLength(4);
    expect(owner[3].subject).toBe("Surf Co: your client asked for a change");
    expect(owner[3].html).toContain("Caption of post-4");
    expect(owner[3].html).not.toContain("Caption of post-1");
    expect(owner[3].html).toContain("3 earlier requests are still waiting in the Queue.");
  });

  it("nothing new for the owner (the new post was dealt with at once, only earlier ones wait): no email", async () => {
    await request("post-1", T0);
    vi.setSystemTime(new Date("2026-11-10T17:55:00Z"));
    await notifyOwnersOfClientChange({
      postJobId: "post-2",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      linkId: "link-1",
      note: "x",
      requestedAt: new Date("2026-11-10T17:55:00Z"),
    });
    expect(sentTo("a@example.com")).toHaveLength(1);
  });

  // R124-F review 2, item 1: the cut-off is per owner and workspace, as the list is.
  it("a request through a new link (the old one replaced) names only the new post", async () => {
    await request("post-1", T0);
    await request("post-2", new Date("2026-11-10T17:55:00Z"), { linkId: "link-2" });
    const last = sentTo("a@example.com").at(-1)!;
    expect(last.subject).toBe("Surf Co: your client asked for a change");
    expect(last.html).toContain("Caption of post-2");
    expect(last.html).toContain("1 earlier request is still waiting in the Queue.");
  });

  /** The stored cut-off of owner-1, from its row. */
  const cutOff = () => {
    const row = rateLimitRows.get("owner-1:client-change-email-named/ws-1");
    return row?.expiresAt ? new Date(row.expiresAt.getTime() - 30 * DAY) : null;
  };

  // Item 3: the cut-off is the newest request the email named, not the read's time.
  it("the cut-off is the newest request named, so one stamped before the read but committed after is named next", async () => {
    pending.unshift(pendingRow("post-1", T0));
    vi.setSystemTime(new Date(T0.getTime() + 3_000));
    await notifyOwnersOfClientChange({
      postJobId: "post-1",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      linkId: "link-1",
      note: "x",
      requestedAt: T0,
    });
    expect(cutOff()).toEqual(T0);

    // Stamped at T0 + 1 s, committed after that read: the next email names it.
    pending.unshift(pendingRow("post-late", new Date(T0.getTime() + 1_000)));
    await request("post-3", new Date("2026-11-10T17:55:00Z"));
    const last = sentTo("a@example.com").at(-1)!;
    expect(last.subject).toBe("Surf Co: your client asked for changes to 2 posts");
    expect(last.html).toContain("Caption of post-late");
  });

  // Item 2: overlapping sends never move the cut-off backwards.
  it("a newer cut-off written by an overlapping send is kept", async () => {
    const newer = new Date("2026-11-10T18:30:00Z");
    sendEmailMock.mockImplementation(async (params: { to: string }) => {
      if (params.to === "a@example.com") {
        rateLimitRows.set(`owner-1:client-change-email-named/ws-1`, { count: 1, expiresAt: new Date(newer.getTime() + 30 * DAY) });
      }
      return true;
    });
    await request("post-1", T0);
    expect(cutOff()).toEqual(newer);
  });

  it("a create that loses the race to another send's older cut-off moves it forward", async () => {
    const older = new Date(T0.getTime() - 60_000);
    createHook.fn = (key) => {
      if (!rateLimitRows.has(key)) rateLimitRows.set(key, { count: 1, expiresAt: new Date(older.getTime() + 30 * DAY) });
    };
    try {
      await request("post-1", T0);
    } finally {
      createHook.fn = undefined;
    }
    expect(cutOff()).toEqual(T0);
  });

  it("when the owner's previous email can't be read, every waiting request counts as new", async () => {
    await request("post-1", T0);
    for (const [key, row] of rateLimitRows) if (key.includes("client-change-email-named")) row.expiresAt = undefined;
    await request("post-2", new Date("2026-11-10T17:55:00Z"));
    expect(sentTo("a@example.com")[1].subject).toBe("Surf Co: your client asked for changes to 2 posts");
  });

  it("two owners keep their own windows: a new owner's first request is not held by the other's", async () => {
    memberFindManyMock.mockResolvedValue([{ user: { id: "owner-1", email: "a@example.com" } }]);
    await request("post-1", T0);
    memberFindManyMock.mockResolvedValue([
      { user: { id: "owner-1", email: "a@example.com" } },
      { user: { id: "owner-2", email: "b@example.com" } },
    ]);
    await request("post-2", new Date(T0.getTime() + 60_000));

    expect(sentTo("a@example.com")).toHaveLength(1);
    expect(sentTo("b@example.com")).toHaveLength(1);
    expect(sentTo("b@example.com")[0].subject).toBe("Surf Co: your client asked for changes to 2 posts");
  });

  it("each link keeps its own window", async () => {
    await request("post-1", T0);
    await request("post-2", new Date(T0.getTime() + 60_000), { linkId: "link-2" });
    expect(sentTo("a@example.com")).toHaveLength(2);
  });

  it("a post approved or deleted before the window's email is not named in it", async () => {
    await request("post-1", T0);
    await request("post-2", new Date(T0.getTime() + 60_000));
    // post-2 is scheduled again (or deleted) before the next window's request.
    pending = pending.filter((row) => row.id !== "post-2");
    await request("post-3", new Date("2026-11-10T17:55:00Z"));

    const last = sentTo("a@example.com").at(-1)!;
    expect(last.subject).toBe("Surf Co: your client asked for a change");
    expect(last.html).toContain("Caption of post-3");
    expect(last.html).not.toContain("Caption of post-2");
    // post-1, named in the first email and still waiting, is counted, not listed.
    expect(last.html).not.toContain("Caption of post-1");
    expect(last.html).toContain("1 earlier request is still waiting in the Queue.");
  });

  it("sends nothing when the post is no longer waiting and nothing else is", async () => {
    postFindManyMock.mockResolvedValue([]);
    await notifyOwnersOfClientChange({
      postJobId: "post-1",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      linkId: "link-1",
      note: "x",
      requestedAt: T0,
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("a used window whose posts were all dealt with does not hold back the next request (as R74)", async () => {
    await request("post-1", T0);
    pending = [];
    await request("post-2", new Date(T0.getTime() + 60_000));
    expect(sentTo("a@example.com")).toHaveLength(2);
    expect(sentTo("a@example.com")[1].subject).toBe("Surf Co: your client asked for a change");
  });

  it("a window's email that did not go (held at the day's allowance) leaves the window open for the next request", async () => {
    sendEmailMock.mockResolvedValue(false);
    await request("post-1", T0);
    sendEmailMock.mockResolvedValue(true);
    await request("post-2", new Date(T0.getTime() + 60_000));

    const sent = sendEmailMock.mock.calls.filter((call) => call[0].to === "a@example.com");
    expect(sent).toHaveLength(2);
    // Nothing was lost: the email that went names both posts.
    expect(sent[1][0].subject).toBe("Surf Co: your client asked for changes to 2 posts");
  });

  it("a post and its Story pulled back together are one post, said to take its Story", async () => {
    pending = [pendingRow("story-1", T0, { storyOfPostJobId: "post-1" })];
    await request("post-1", T0, { withStory: true });
    const [email] = sentTo("a@example.com");
    expect(email.subject).toBe("Surf Co: your client asked for a change");
    expect(email.html).toContain("a change to a post and its Story");
  });

  it("the Story of the post just asked about does not count as another post waiting", async () => {
    await request("post-1", T0);
    // post-1 is dealt with; then post-2 and its Story are asked about in the same window.
    pending = [];
    pending.unshift(pendingRow("story-2", new Date(T0.getTime() + 60_000), { storyOfPostJobId: "post-2" }));
    await request("post-2", new Date(T0.getTime() + 60_000), { withStory: true });

    const sent = sentTo("a@example.com");
    expect(sent).toHaveLength(2);
    expect(sent[1].subject).toBe("Surf Co: your client asked for a change");
    expect(sent[1].html).toContain("a change to a post and its Story");
  });

  it("shows the post's time in each owner's own zone, UTC when unknown (F4)", async () => {
    memberFindManyMock.mockResolvedValue([
      { user: { id: "owner-1", email: "a@example.com", timeZone: "America/New_York" } },
      { user: { id: "owner-2", email: "b@example.com", timeZone: null } },
    ]);

    await request("post-1", T0);

    expect(memberFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ select: { user: { select: { id: true, email: true, timeZone: true } } } }),
    );
    const [newYork, unknown] = sendEmailMock.mock.calls.map((call) => call[0].html as string);
    expect(newYork).toContain("Thu, Nov 12, 2026, 10:00 AM EST");
    expect(unknown).toContain("Thu, Nov 12, 2026, 3:00 PM UTC");
  });

  it("never throws when the lookup or the send fails", async () => {
    sendEmailMock.mockRejectedValue(new Error("resend down"));
    await expect(request("post-1", T0)).resolves.toBeUndefined();

    postFindManyMock.mockRejectedValue(new Error("db down"));
    await expect(request("post-2", T0)).resolves.toBeUndefined();
  });

  it("gives up waiting after 5 seconds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    sendEmailMock.mockReturnValue(new Promise(() => {}));

    let settled = false;
    const done = request("post-1", T0).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(settled).toBe(true);
  });
});

describe("listReviewPosts with Stories", () => {
  const story = (placement: "story" | "feed") => ({ placement });

  it("marks the Story platform, gives it no caption, and keeps the footer on the feed one", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ companyWebsite: null, defaultHashtags: "#surf" });
    postFindManyMock.mockResolvedValueOnce([
      postRow({
        perPlatformOverrides: { instagram: "IG own text", facebook_page: "FB own text" },
        publishMetadata: {
          targetPlatforms: ["instagram", "facebook_page"],
          instagram: story("story"),
          facebook: story("feed"),
        },
      }),
    ]);
    const [post] = await cards();
    expect(post.platforms).toEqual(["Instagram (Story)", "Facebook Page"]);
    expect(post.platformCaptions).toEqual([
      { label: "Instagram", text: "Story, no caption" },
      { label: "Facebook Page", text: expect.stringContaining("FB own text") },
    ]);
    expect(post.platformCaptions[1].text).toContain("#surf");
    expect(post.caption).toContain("Dawn patrol tomorrow");
  });

  it("replaces the caption with one line when every platform is a Story", async () => {
    postFindManyMock.mockResolvedValueOnce([
      postRow({
        publishMetadata: { targetPlatforms: ["instagram"], instagram: story("story") },
      }),
    ]);
    const [post] = await cards();
    expect(post.platforms).toEqual(["Instagram (Story)"]);
    expect(post.caption).toBe("This goes out as a Story, with no caption.");
    expect(post.platformCaptions).toEqual([{ label: "Instagram", text: "Story, no caption" }]);
  });

  it("lists a post from before Stories as it did", async () => {
    postFindManyMock.mockResolvedValueOnce([postRow()]);
    const [post] = await cards();
    expect(post.platforms).toEqual(["Instagram", "Facebook Page"]);
    expect(post.caption).toContain("Dawn patrol tomorrow");
    expect(post.platformCaptions).toEqual([]);
  });

  it("adds the Story entry only for a platform the post goes to", async () => {
    postFindManyMock.mockResolvedValueOnce([
      postRow({
        perPlatformOverrides: { instagram: "IG own text" },
        publishMetadata: { targetPlatforms: ["facebook_page"], instagram: story("story") },
      }),
    ]);
    const [post] = await cards();
    expect(post.platforms).toEqual(["Facebook Page"]);
    expect(post.platformCaptions.map((e) => e.label)).not.toContain("Instagram");
  });

  it("with no chosen platforms, uses the connected ones for the Story entry", async () => {
    connectionFindManyMock.mockResolvedValue([{ platform: "instagram" }]);
    postFindManyMock.mockResolvedValueOnce([
      postRow({ publishMetadata: { instagram: story("story") } }),
    ]);
    const [post] = await cards();
    expect(post.platforms).toEqual(["Instagram (Story)"]);
    expect(post.caption).toBe("This goes out as a Story, with no caption.");
  });
});

describe("listReviewPosts - a post without a file", () => {
  it("lists a text post with its text and no picture, naming only platforms that take text alone", async () => {
    postFindManyMock
      .mockResolvedValueOnce([postRow({ mediaItemId: null, mediaItem: null, publishMetadata: null })])
      .mockResolvedValueOnce([]);
    connectionFindManyMock.mockResolvedValue([{ platform: "instagram" }, { platform: "x" }, { platform: "linkedin" }]);

    const [post] = await cards();

    expect(postFindManyMock.mock.calls[0][0].select).toHaveProperty("mediaItemId", true);
    expect(post).toMatchObject({
      caption: "Dawn patrol tomorrow",
      media: null,
      mediaCount: 0,
      platforms: ["X", "LinkedIn"],
    });
  });
});

// F6: a Feed and Story post is two jobs; the client sees and decides on one card.
describe("listReviewPosts - a Feed and Story pair", () => {
  const feed = (overrides: Record<string, unknown> = {}) =>
    postRow({ id: "feed-1", storyOfPostJobId: null, ...overrides });
  const storyJob = (overrides: Record<string, unknown> = {}) =>
    postRow({
      id: "story-1",
      storyOfPostJobId: "feed-1",
      publishMetadata: {
        targetPlatforms: ["instagram", "facebook_page"],
        instagram: { placement: "story" },
        facebook: { placement: "story" },
      },
      ...overrides,
    });

  it("selects the pair's link", async () => {
    await cards();
    for (const [query] of postFindManyMock.mock.calls) {
      expect(query.select).toHaveProperty("storyOfPostJobId", true);
    }
  });

  it("shows the feed card with one line for its Story and no Story card", async () => {
    postFindManyMock.mockResolvedValueOnce([feed(), storyJob()]).mockResolvedValueOnce([]);

    const posts = await cards();

    expect(posts.map((p) => p.id)).toEqual(["feed-1"]);
    expect(posts[0]).toMatchObject({
      platforms: ["Instagram", "Facebook Page"],
      caption: "Dawn patrol tomorrow",
      alsoStory: "Also as a Story on Instagram and Facebook Page",
    });
  });

  it("names only the Story's own platforms", async () => {
    postFindManyMock
      .mockResolvedValueOnce([
        feed(),
        storyJob({ publishMetadata: { targetPlatforms: ["instagram"], instagram: { placement: "story" } } }),
      ])
      .mockResolvedValueOnce([]);
    const [post] = await cards();
    expect(post.alsoStory).toBe("Also as a Story on Instagram");
  });

  it("shows the pair as approved only when both halves are", async () => {
    const approved = new Date("2026-11-10T10:00:00Z");
    postFindManyMock
      .mockResolvedValueOnce([feed({ clientApprovedAt: approved }), storyJob()])
      .mockResolvedValueOnce([]);
    expect((await cards())[0].state).toBe("none");

    postFindManyMock
      .mockResolvedValueOnce([feed({ clientApprovedAt: approved }), storyJob({ clientApprovedAt: approved })])
      .mockResolvedValueOnce([]);
    expect((await cards())[0].state).toBe("approved");
  });

  it("shows a pair the client asked to change as one card with the note", async () => {
    const asked = new Date("2026-11-10T08:00:00Z");
    const changed = { status: "draft", clientChangeRequestedAt: asked, clientNote: "Other photo" };
    postFindManyMock.mockResolvedValueOnce([]).mockResolvedValueOnce([feed(changed), storyJob(changed)]);

    const posts = await cards();

    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ id: "feed-1", state: "change_requested", note: "Other photo" });
    expect(posts[0].alsoStory).toBe("Also as a Story on Instagram and Facebook Page");
  });

  it("shows the Story on its own when its feed post is not listed (cancelled, published or deleted)", async () => {
    postFindManyMock.mockResolvedValueOnce([storyJob()]).mockResolvedValueOnce([]);

    const posts = await cards();

    expect(posts.map((p) => p.id)).toEqual(["story-1"]);
    expect(posts[0].caption).toBe("This goes out as a Story, with no caption.");
    expect(posts[0]).not.toHaveProperty("alsoStory");
  });

  it("keeps two cards when the owner moved one half to another time", async () => {
    postFindManyMock
      .mockResolvedValueOnce([feed(), storyJob({ scheduledFor: new Date("2026-11-13T15:00:00Z") })])
      .mockResolvedValueOnce([]);

    const posts = await cards();

    expect(posts.map((p) => p.id)).toEqual(["feed-1", "story-1"]);
    expect(posts[0]).not.toHaveProperty("alsoStory");
  });

  it("keeps two cards when only one half was pulled back by a change request", async () => {
    postFindManyMock
      .mockResolvedValueOnce([feed()])
      .mockResolvedValueOnce([
        storyJob({ status: "draft", clientChangeRequestedAt: new Date("2026-11-10T08:00:00Z"), clientNote: "x" }),
      ]);

    const posts = await cards();

    expect(posts.map((p) => p.id).sort()).toEqual(["feed-1", "story-1"]);
    expect(posts.find((p) => p.id === "feed-1")).not.toHaveProperty("alsoStory");
  });
});

// R7-client-journey L5: the cap counts cards after pairs are folded, so a
// pair is never parted at the cut, and `more` says whether cards were left
// out (the page then says so, review-link-view.tsx).
describe("listReviewPosts - the 100 cards", () => {
  const at = (i: number) => new Date(NOW.getTime() + (i + 1) * 60 * 60 * 1000);
  const id = (i: number) => String(i).padStart(3, "0");
  const single = (i: number) => postRow({ id: `feed-${id(i)}`, storyOfPostJobId: null, scheduledFor: at(i) });
  const pair = (i: number) => [
    single(i),
    postRow({
      id: `story-${id(i)}`,
      storyOfPostJobId: `feed-${id(i)}`,
      scheduledFor: at(i),
      publishMetadata: { targetPlatforms: ["instagram"], instagram: { placement: "story" } },
    }),
  ];

  it("exactly 100 cards (200 rows of pairs): all of them, and no more", async () => {
    postFindManyMock.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => pair(i)).flat()).mockResolvedValueOnce([]);
    const { posts, more } = await listReviewPosts("ws-1", NOW);
    expect(posts).toHaveLength(100);
    expect(posts.every((post) => post.id.startsWith("feed-") && post.alsoStory)).toBe(true);
    expect(more).toBe(false);
  });

  it("101 cards or more: the first 100, earliest first, and more", async () => {
    postFindManyMock.mockResolvedValueOnce(Array.from({ length: 120 }, (_, i) => pair(i)).flat()).mockResolvedValueOnce([]);
    const { posts, more } = await listReviewPosts("ws-1", NOW);
    expect(posts).toHaveLength(100);
    expect(posts[0].id).toBe("feed-000");
    expect(posts[99].id).toBe("feed-099");
    expect(more).toBe(true);
    // Only the shown cards' photos are counted.
    expect(photoRowsMock.mock.calls[0][0].where.postJobId.in).toHaveLength(100);
  });

  it("a pair at the cut stays whole: its feed card is the 100th with its Story line, and the Story is no card of its own", async () => {
    const rows = [...Array.from({ length: 99 }, (_, i) => single(i)), ...pair(99), single(100), single(101)];
    postFindManyMock.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    const { posts, more } = await listReviewPosts("ws-1", NOW);
    expect(posts).toHaveLength(100);
    expect(posts[99]).toMatchObject({ id: "feed-099", alsoStory: "Also as a Story on Instagram" });
    expect(posts.some((post) => post.id.startsWith("story-"))).toBe(false);
    expect(more).toBe(true);
  });

  // Review of the round: the 100 is for scheduled cards only; a draft the
  // client asked to change is always shown and never counted.
  const draft = (overrides: Record<string, unknown> = {}) =>
    postRow({
      id: "draft-1",
      status: "draft",
      storyOfPostJobId: null,
      scheduledFor: new Date(NOW.getTime() + 50 * DAY),
      clientChangeRequestedAt: new Date(NOW.getTime() - DAY),
      clientNote: "Other photo, please",
      ...overrides,
    });

  it("100+ scheduled cards and a change-requested draft at day 50: the draft shows beside the first 100", async () => {
    postFindManyMock
      .mockResolvedValueOnce(Array.from({ length: 120 }, (_, i) => pair(i)).flat())
      .mockResolvedValueOnce([draft()]);
    const { posts, more } = await listReviewPosts("ws-1", NOW);
    expect(posts).toHaveLength(101);
    expect(posts.filter((post) => post.id.startsWith("feed-"))).toHaveLength(100);
    expect(posts.find((post) => post.id === "draft-1")).toMatchObject({ state: "change_requested" });
    expect(more).toBe(true);
  });

  it("change-requested drafts don't count toward the 100: 100 scheduled cards and 3 drafts, all shown, no more", async () => {
    postFindManyMock
      .mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => pair(i)).flat())
      .mockResolvedValueOnce([draft({ id: "draft-1" }), draft({ id: "draft-2" }), draft({ id: "draft-3", scheduledFor: null })]);
    const { posts, more } = await listReviewPosts("ws-1", NOW);
    expect(posts).toHaveLength(103);
    expect(more).toBe(false);
  });

  it("nothing listed: no posts and no more", async () => {
    await expect(listReviewPosts("ws-1", NOW)).resolves.toEqual({ posts: [], more: false });
  });
});

describe("storyPairWhere", () => {
  const scheduledFor = new Date("2026-11-12T15:00:00Z");

  it("finds the Story of a feed post: same workspace, still scheduled, same time", () => {
    expect(storyPairWhere("ws-1", { id: "feed-1", storyOfPostJobId: null, scheduledFor })).toEqual({
      workspaceId: "ws-1",
      status: "scheduled",
      scheduledFor,
      id: { not: "feed-1" },
      OR: [{ storyOfPostJobId: "feed-1" }],
    });
  });

  it("finds the feed post of a Story too", () => {
    expect(storyPairWhere("ws-1", { id: "story-1", storyOfPostJobId: "feed-1", scheduledFor }).OR).toEqual([
      { storyOfPostJobId: "story-1" },
      { id: "feed-1" },
    ]);
  });
});

describe("notifyOwnersOfClientChange - a Feed and Story pair", () => {
  it("speaks of the post and its Story in one email per owner", async () => {
    // R124-F: the email reads the posts still waiting; the Story half is folded into its post.
    const at = new Date("2026-11-10T17:42:00Z");
    const row = { scheduledFor: new Date("2026-11-12T15:00:00Z"), baseCaption: "Dawn patrol tomorrow", clientNote: "Other photo", clientChangeRequestedAt: at, mediaItem: null };
    postFindManyMock.mockResolvedValue([
      { id: "feed-1", storyOfPostJobId: null, ...row },
      { id: "story-1", storyOfPostJobId: "feed-1", ...row },
    ]);

    await notifyOwnersOfClientChange({
      postJobId: "feed-1",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      linkId: "link-1",
      note: "Other photo",
      requestedAt: new Date("2026-11-10T17:42:00Z"),
      withStory: true,
    });

    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    const html = sendEmailMock.mock.calls[0][0].html as string;
    expect(html).toContain("a post and its Story");
    expect(html).toContain("Both are out of the schedule");
  });
});
