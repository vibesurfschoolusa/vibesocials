import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// workspaces/switch/route.test.ts). route.ts imports `@/lib/db` (a real
// `new PrismaClient()` requiring DATABASE_URL) and `@/lib/workspace` (the
// shared workspace-context resolver) at module scope, so both must be
// mocked before route.ts is imported below — otherwise importing the route
// module would try to construct a real Prisma client and throw.
const { workspaceUpdateMock, workspaceUpdateManyMock, workspaceFindUniqueMock, userUpdateMock, getWorkspaceContextMock } = vi.hoisted(() => ({
  workspaceUpdateMock: vi.fn(),
  workspaceUpdateManyMock: vi.fn(),
  workspaceFindUniqueMock: vi.fn(),
  userUpdateMock: vi.fn(),
  getWorkspaceContextMock: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  // R111-A: the workspace write runs in a transaction (with the approval hold
  // and the client-approval withdrawal); it replays on this same object.
  const prisma: Record<string, unknown> = {
    workspace: { update: workspaceUpdateMock, updateMany: workspaceUpdateManyMock, findUnique: workspaceFindUniqueMock },
    user: { update: userUpdateMock },
    workspaceMember: { findMany: async () => [] },
    postJob: { updateMany: async () => ({ count: 0 }), findMany: async () => [] },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

vi.mock("@/lib/workspace", () => ({
  getWorkspaceContext: getWorkspaceContextMock,
}));

import {
  COMPANY_WEBSITE_MAX_LENGTH,
  DEFAULT_HASHTAGS_MAX_LENGTH,
  NOTIFY_ON_POST_COMPLETE_DEFAULT,
  OWNER_ONLY_FOOTER_ERROR,
  parseSettingsInput,
  POST,
  touchesOwnerOnlyWorkspaceFields,
  touchesWorkspaceFooter,
} from "./route";

const OWNER_CONTEXT = {
  user: { id: "user-owner", email: "owner@example.com", name: "Owner" },
  workspace: { id: "ws-1", name: "Acme", companyWebsite: null, defaultHashtags: null },
  role: "owner" as const,
  memberCount: 2,
};

const MEMBER_CONTEXT = {
  user: { id: "user-member", email: "member@example.com", name: "Member" },
  workspace: { id: "ws-1", name: "Acme", companyWebsite: null, defaultHashtags: null },
  role: "member" as const,
  memberCount: 2,
};

/** The settings forms send the workspace their page was rendered for (F3). */
function jsonRequest(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: "ws-1", ...body }),
  });
}

function rawRequest(rawBody: string): Request {
  return new Request("http://localhost/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: rawBody,
  });
}

beforeEach(() => {
  workspaceUpdateMock.mockReset();
  workspaceUpdateManyMock.mockReset();
  workspaceFindUniqueMock.mockReset();
  userUpdateMock.mockReset();
  getWorkspaceContextMock.mockReset();
});

describe("parseSettingsInput", () => {
  // Team Workspaces (Task 6, design §4): the footer fields and
  // notifyOnPostComplete now write to different rows (workspace vs. user)
  // with different role gates, so the parser switched from
  // full-replace-with-defaults to presence-based partial update — a key
  // absent from the body is OMITTED from `data` entirely (not normalized to
  // null/a default), so the caller can tell "not touching this field" apart
  // from "clearing it to null".
  it("returns an empty data object when the body has no recognized keys", () => {
    expect(parseSettingsInput({})).toEqual({ ok: true, data: {} });
  });

  it("includes only the keys present in the body", () => {
    expect(parseSettingsInput({ companyWebsite: "example.com" })).toEqual({
      ok: true,
      data: { companyWebsite: "example.com" },
    });
    expect(parseSettingsInput({ notifyOnPostComplete: false })).toEqual({
      ok: true,
      data: { notifyOnPostComplete: false },
    });
  });

  it("accepts all three fields together as valid values", () => {
    expect(
      parseSettingsInput({
        companyWebsite: "example.com",
        defaultHashtags: "#tag1 #tag2",
        notifyOnPostComplete: false,
      }),
    ).toEqual({
      ok: true,
      data: {
        companyWebsite: "example.com",
        defaultHashtags: "#tag1 #tag2",
        notifyOnPostComplete: false,
      },
    });
  });

  it("trims whitespace from valid string fields", () => {
    expect(
      parseSettingsInput({ companyWebsite: "  example.com  ", defaultHashtags: "  #tag  " }),
    ).toEqual({
      ok: true,
      data: { companyWebsite: "example.com", defaultHashtags: "#tag" },
    });
  });

  it("normalizes an explicit null to null (present, cleared) rather than omitting the key", () => {
    expect(parseSettingsInput({ companyWebsite: null, defaultHashtags: null })).toEqual({
      ok: true,
      data: { companyWebsite: null, defaultHashtags: null },
    });
  });

  it("normalizes empty and whitespace-only strings to null", () => {
    expect(parseSettingsInput({ companyWebsite: "", defaultHashtags: "   " })).toEqual({
      ok: true,
      data: { companyWebsite: null, defaultHashtags: null },
    });
  });

  it("ignores unknown top-level fields", () => {
    expect(
      parseSettingsInput({ companyWebsite: "example.com", admin: true, extra: "field" }),
    ).toEqual({
      ok: true,
      data: { companyWebsite: "example.com" },
    });
  });

  it("rejects a body that is not a JSON object", () => {
    const expected = { ok: false, error: "Couldn't read your settings. Reload the page and save again." };
    expect(parseSettingsInput("hello")).toEqual(expected);
    expect(parseSettingsInput(42)).toEqual(expected);
    expect(parseSettingsInput(true)).toEqual(expected);
    expect(parseSettingsInput(null)).toEqual(expected);
    expect(parseSettingsInput(["a", "b"])).toEqual(expected);
  });

  it("rejects a non-string companyWebsite", () => {
    expect(parseSettingsInput({ companyWebsite: 12345 })).toEqual({
      ok: false,
      error: "Couldn't read Company website. Reload the page and save again.",
    });
  });

  it("rejects a non-string defaultHashtags", () => {
    expect(parseSettingsInput({ defaultHashtags: { nested: true } })).toEqual({
      ok: false,
      error: "Couldn't read Default hashtags. Reload the page and save again.",
    });
  });

  it("rejects an array value for a field", () => {
    expect(parseSettingsInput({ companyWebsite: ["example.com"] })).toEqual({
      ok: false,
      error: "Couldn't read Company website. Reload the page and save again.",
    });
  });

  it(`rejects companyWebsite longer than ${COMPANY_WEBSITE_MAX_LENGTH} characters`, () => {
    expect(
      parseSettingsInput({ companyWebsite: "a".repeat(COMPANY_WEBSITE_MAX_LENGTH + 1) }),
    ).toEqual({
      ok: false,
      error: "Company website can be up to 2,048 characters.",
    });
  });

  it("accepts companyWebsite at exactly the max length", () => {
    const value = "a".repeat(COMPANY_WEBSITE_MAX_LENGTH);
    expect(parseSettingsInput({ companyWebsite: value })).toEqual({
      ok: true,
      data: { companyWebsite: value },
    });
  });

  it(`rejects defaultHashtags longer than ${DEFAULT_HASHTAGS_MAX_LENGTH} characters`, () => {
    expect(
      parseSettingsInput({ defaultHashtags: "#".repeat(DEFAULT_HASHTAGS_MAX_LENGTH + 1) }),
    ).toEqual({
      ok: false,
      error: "Default hashtags can be up to 1,024 characters.",
    });
  });

  it("accepts defaultHashtags at exactly the max length", () => {
    const value = "#".repeat(DEFAULT_HASHTAGS_MAX_LENGTH);
    expect(parseSettingsInput({ defaultHashtags: value })).toEqual({
      ok: true,
      data: { defaultHashtags: value },
    });
  });

  it("enforces the length limit after trimming, not before", () => {
    const padded = `  ${"a".repeat(COMPANY_WEBSITE_MAX_LENGTH)}  `;
    expect(parseSettingsInput({ companyWebsite: padded })).toEqual({
      ok: true,
      data: { companyWebsite: "a".repeat(COMPANY_WEBSITE_MAX_LENGTH) },
    });
  });

  describe("notifyOnPostComplete (Roadmap Phase 6)", () => {
    it("accepts an explicit true", () => {
      expect(parseSettingsInput({ notifyOnPostComplete: true })).toEqual({
        ok: true,
        data: { notifyOnPostComplete: true },
      });
    });

    it("accepts an explicit false", () => {
      expect(parseSettingsInput({ notifyOnPostComplete: false })).toEqual({
        ok: true,
        data: { notifyOnPostComplete: false },
      });
    });

    it("normalizes an explicit null (present) to the default (true)", () => {
      expect(parseSettingsInput({ notifyOnPostComplete: null })).toEqual({
        ok: true,
        data: { notifyOnPostComplete: true },
      });
    });

    it("rejects a non-boolean value", () => {
      expect(parseSettingsInput({ notifyOnPostComplete: "yes" })).toEqual({
        ok: false,
        error: "Couldn't read \"Email me when a post finishes\". Reload the page and save again.",
      });
      expect(parseSettingsInput({ notifyOnPostComplete: 1 })).toEqual({
        ok: false,
        error: "Couldn't read \"Email me when a post finishes\". Reload the page and save again.",
      });
    });
  });
});

describe("requireApproval (approval workflow)", () => {
  it("accepts a boolean and normalizes null to off", () => {
    expect(parseSettingsInput({ requireApproval: true })).toEqual({
      ok: true,
      data: { requireApproval: true },
    });
    expect(parseSettingsInput({ requireApproval: null })).toEqual({
      ok: true,
      data: { requireApproval: false },
    });
  });

  it("rejects a non-boolean", () => {
    expect(parseSettingsInput({ requireApproval: "yes" })).toEqual({
      ok: false,
      error: "Couldn't read \"Require my approval for members' posts\". Reload the page and save again.",
    });
  });

  it("403s a member trying to turn it on, without writing anything", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);

    const response = await POST(jsonRequest({ requireApproval: true }));

    expect(response.status).toBe(403);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("lets an owner turn it on", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ requireApproval: true }));

    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { requireApproval: true },
    });
  });
});

// 2026-11-10: the button every Google post gets (lib/googlePostOptions.ts).
describe("googleButtonType / googleButtonUrl (the default Google button)", () => {
  it("parses a button, trimming the link", () => {
    expect(
      parseSettingsInput({ googleButtonType: "BOOK", googleButtonUrl: " https://example.com/book " }),
    ).toEqual({ ok: true, data: { googleButtonType: "BOOK", googleButtonUrl: "https://example.com/book" } });
  });

  it("stores no link for CALL", () => {
    expect(parseSettingsInput({ googleButtonType: "CALL", googleButtonUrl: "https://example.com" })).toEqual({
      ok: true,
      data: { googleButtonType: "CALL", googleButtonUrl: null },
    });
  });

  it("clears both for no button (null or empty type)", () => {
    for (const type of [null, ""]) {
      expect(parseSettingsInput({ googleButtonType: type, googleButtonUrl: "https://example.com" })).toEqual({
        ok: true,
        data: { googleButtonType: null, googleButtonUrl: null },
      });
    }
  });

  it("validates with the same rules as a post's button", () => {
    const noLink = parseSettingsInput({ googleButtonType: "BOOK", googleButtonUrl: "" });
    expect(noLink.ok).toBe(false);
    expect(!noLink.ok && noLink.error).toMatch(/button link/i);
    const http = parseSettingsInput({ googleButtonType: "BOOK", googleButtonUrl: "http://example.com" });
    expect(!http.ok && http.error).toMatch(/https:\/\//);
    const unknown = parseSettingsInput({ googleButtonType: "GET_OFFER", googleButtonUrl: "https://e.com" });
    expect(!unknown.ok && unknown.error).toMatch(/button type/i);
  });

  it("returns 400 for a bad button and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ googleButtonType: "BOOK", googleButtonUrl: "not a link" }));

    expect(response.status).toBe(400);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("is saved by an owner on the workspace row", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(
      jsonRequest({ googleButtonType: "LEARN_MORE", googleButtonUrl: "https://example.com" }),
    );

    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { googleButtonType: "LEARN_MORE", googleButtonUrl: "https://example.com" },
    });
  });

  it("is refused for a member (403), writing nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);

    const response = await POST(
      jsonRequest({ googleButtonType: "BOOK", googleButtonUrl: "https://example.com", notifyOnPostComplete: true }),
    );

    expect(response.status).toBe(403);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });
});

describe("notifyDailyDigest (daily problems email)", () => {
  it("parses a boolean and normalizes null to on", () => {
    expect(parseSettingsInput({ notifyDailyDigest: false })).toEqual({
      ok: true,
      data: { notifyDailyDigest: false },
    });
    expect(parseSettingsInput({ notifyDailyDigest: null })).toEqual({
      ok: true,
      data: { notifyDailyDigest: true },
    });
  });

  it("rejects a non-boolean with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ notifyDailyDigest: "no" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't read \"Email me a daily summary\". Reload the page and save again.",
    });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("saves to the calling user's own row", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ notifyDailyDigest: false }));

    expect(response.status).toBe(200);
    expect(userUpdateMock).toHaveBeenCalledWith({
      where: { id: "user-owner" },
      data: { notifyDailyDigest: false },
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("is not owner-only: a member saves it", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ notifyDailyDigest: false }));

    expect(response.status).toBe(200);
    expect(userUpdateMock).toHaveBeenCalledWith({
      where: { id: "user-member" },
      data: { notifyDailyDigest: false },
    });
  });

  it("saves both email preferences in one write", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    const response = await POST(
      jsonRequest({ notifyOnPostComplete: true, notifyDailyDigest: false }),
    );

    expect(response.status).toBe(200);
    expect(userUpdateMock).toHaveBeenCalledTimes(1);
    expect(userUpdateMock).toHaveBeenCalledWith({
      where: { id: "user-member" },
      data: { notifyOnPostComplete: true, notifyDailyDigest: false },
    });
  });
});

describe("notifyNewReviews (new Google review email)", () => {
  it("parses a boolean and normalizes null to on", () => {
    expect(parseSettingsInput({ notifyNewReviews: false })).toEqual({
      ok: true,
      data: { notifyNewReviews: false },
    });
    expect(parseSettingsInput({ notifyNewReviews: null })).toEqual({
      ok: true,
      data: { notifyNewReviews: true },
    });
  });

  it("rejects a non-boolean with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ notifyNewReviews: "yes" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't read \"Email me when a new Google review arrives\". Reload the page and save again.",
    });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("is not owner-only: a member saves it to their own row", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ notifyNewReviews: false }));

    expect(response.status).toBe(200);
    expect(userUpdateMock).toHaveBeenCalledWith({
      where: { id: "user-member" },
      data: { notifyNewReviews: false },
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("saves with the other email preferences in one write", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    await POST(jsonRequest({ notifyOnPostComplete: true, notifyDailyDigest: true, notifyNewReviews: false }));

    expect(userUpdateMock).toHaveBeenCalledTimes(1);
    expect(userUpdateMock).toHaveBeenCalledWith({
      where: { id: "user-owner" },
      data: { notifyOnPostComplete: true, notifyDailyDigest: true, notifyNewReviews: false },
    });
  });
});

describe("notifyMonthlyReport (monthly report email)", () => {
  it("parses a boolean and normalizes null to on", () => {
    expect(parseSettingsInput({ notifyMonthlyReport: false })).toEqual({
      ok: true,
      data: { notifyMonthlyReport: false },
    });
    expect(parseSettingsInput({ notifyMonthlyReport: null })).toEqual({
      ok: true,
      data: { notifyMonthlyReport: true },
    });
  });

  it("rejects a non-boolean with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ notifyMonthlyReport: "no" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't read \"Email me the monthly report\". Reload the page and save again.",
    });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("is not owner-only: a member saves it to their own row", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ notifyMonthlyReport: false }));

    expect(response.status).toBe(200);
    expect(userUpdateMock).toHaveBeenCalledWith({
      where: { id: "user-member" },
      data: { notifyMonthlyReport: false },
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("saves with the other email preferences in one write", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    await POST(
      jsonRequest({ notifyOnPostComplete: true, notifyDailyDigest: true, notifyNewReviews: true, notifyMonthlyReport: false }),
    );

    expect(userUpdateMock).toHaveBeenCalledTimes(1);
    expect(userUpdateMock).toHaveBeenCalledWith({
      where: { id: "user-owner" },
      data: { notifyOnPostComplete: true, notifyDailyDigest: true, notifyNewReviews: true, notifyMonthlyReport: false },
    });
  });
});

describe("notifyMondayEmail (Monday email)", () => {
  it("parses a boolean, normalizes null to on, and leaves it out when it wasn't sent", () => {
    expect(parseSettingsInput({ notifyMondayEmail: false })).toEqual({ ok: true, data: { notifyMondayEmail: false } });
    expect(parseSettingsInput({ notifyMondayEmail: null })).toEqual({ ok: true, data: { notifyMondayEmail: true } });
    // A page opened before the release: the stored value stays.
    expect(parseSettingsInput({ notifyMonthlyReport: false })).toEqual({ ok: true, data: { notifyMonthlyReport: false } });
  });

  it("rejects a non-boolean with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ notifyMondayEmail: "no" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't read \"Email me on Mondays what last week brought\". Reload the page and save again.",
    });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });
});

describe("touchesWorkspaceFooter", () => {
  it("is false when neither footer key is present", () => {
    expect(touchesWorkspaceFooter({})).toBe(false);
    expect(touchesWorkspaceFooter({ notifyOnPostComplete: true })).toBe(false);
  });

  it("is true when companyWebsite is present, even if null", () => {
    expect(touchesWorkspaceFooter({ companyWebsite: "a.com" })).toBe(true);
    expect(touchesWorkspaceFooter({ companyWebsite: null })).toBe(true);
  });

  it("is true when defaultHashtags is present, even if null", () => {
    expect(touchesWorkspaceFooter({ defaultHashtags: "#a" })).toBe(true);
    expect(touchesWorkspaceFooter({ defaultHashtags: null })).toBe(true);
  });
});

describe("POST /api/settings", () => {
  it("returns 401 and never touches the database when unauthenticated", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);

    const response = await POST(
      jsonRequest({ companyWebsite: "example.com", notifyOnPostComplete: false }),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "You were signed out. Sign in again." });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("returns 400 for a malformed JSON body instead of a 500", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(rawRequest("{not valid json"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body" });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("returns 400 and never touches the database for an invalid field type", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ companyWebsite: 42 }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't read Company website. Reload the page and save again.",
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("returns 400 and never touches the database for an oversized field", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(
      jsonRequest({ defaultHashtags: "#".repeat(DEFAULT_HASHTAGS_MAX_LENGTH + 1) }),
    );

    expect(response.status).toBe(400);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("returns 400 and never touches the database for a non-boolean notifyOnPostComplete", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ notifyOnPostComplete: "sure" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't read \"Email me when a post finishes\". Reload the page and save again.",
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  // F3 (R1 security H1): the active workspace is one cookie for every tab, so
  // a form left open on workspace A must not save into workspace B.
  describe("the workspace the page was rendered for", () => {
    it.each([
      ["owner", OWNER_CONTEXT, { brandVoice: "Friendly", postingSlots: [{ day: 1, time: "09:00" }] }],
      ["member", MEMBER_CONTEXT, { notifyOnPostComplete: false }],
    ])("409s another workspace's id from an %s, and writes nothing", async (_role, context, body) => {
      getWorkspaceContextMock.mockResolvedValue(context);

      const response = await POST(jsonRequest({ ...body, workspaceId: "ws-2" }));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(userUpdateMock).not.toHaveBeenCalled();
    });

    it("400s a request without the id, and writes nothing", async () => {
      getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

      const response = await POST(rawRequest(JSON.stringify({ postingSlots: [{ day: 1, time: "09:00" }] })));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: "MISSING_WORKSPACE_ID" });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(userUpdateMock).not.toHaveBeenCalled();
    });
  });

  describe("owner", () => {
    beforeEach(() => {
      getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
      workspaceUpdateMock.mockResolvedValue({});
      userUpdateMock.mockResolvedValue({});
    });

    it("persists trimmed footer fields to the workspace row, keyed by the active workspace id", async () => {
      const response = await POST(
        jsonRequest({ companyWebsite: "  example.com  ", defaultHashtags: "  #tag  " }),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(workspaceUpdateMock).toHaveBeenCalledWith({
        where: { id: "ws-1" },
        data: { companyWebsite: "example.com", defaultHashtags: "#tag" },
      });
      expect(userUpdateMock).not.toHaveBeenCalled();
    });

    it("persists null for empty footer fields, matching prior `field || null` behavior", async () => {
      const response = await POST(jsonRequest({ companyWebsite: "", defaultHashtags: "" }));

      expect(response.status).toBe(200);
      expect(workspaceUpdateMock).toHaveBeenCalledWith({
        where: { id: "ws-1" },
        data: { companyWebsite: null, defaultHashtags: null },
      });
    });

    it("sending only notifyOnPostComplete writes only the user row, not the workspace", async () => {
      const response = await POST(jsonRequest({ notifyOnPostComplete: false }));

      expect(response.status).toBe(200);
      expect(userUpdateMock).toHaveBeenCalledWith({
        where: { id: "user-owner" },
        data: { notifyOnPostComplete: false },
      });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
    });

    it("sending footer fields + notifyOnPostComplete together writes both rows", async () => {
      const response = await POST(
        jsonRequest({
          companyWebsite: "example.com",
          defaultHashtags: "#tag",
          notifyOnPostComplete: false,
        }),
      );

      expect(response.status).toBe(200);
      expect(workspaceUpdateMock).toHaveBeenCalledWith({
        where: { id: "ws-1" },
        data: { companyWebsite: "example.com", defaultHashtags: "#tag" },
      });
      expect(userUpdateMock).toHaveBeenCalledWith({
        where: { id: "user-owner" },
        data: { notifyOnPostComplete: false },
      });
    });

    it("sending only companyWebsite (not defaultHashtags) writes only that key", async () => {
      const response = await POST(jsonRequest({ companyWebsite: "example.com" }));

      expect(response.status).toBe(200);
      expect(workspaceUpdateMock).toHaveBeenCalledWith({
        where: { id: "ws-1" },
        data: { companyWebsite: "example.com" },
      });
    });

    it("returns 200 with no writes for an empty body", async () => {
      const response = await POST(jsonRequest({}));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(userUpdateMock).not.toHaveBeenCalled();
    });

    it("returns 500 when the workspace update fails", async () => {
      workspaceUpdateMock.mockRejectedValue(new Error("db down"));
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await POST(jsonRequest({ companyWebsite: "example.com" }));

      expect(response.status).toBe(500);
      // R42 pages-a L5: the one update failed, so nothing changed.
      await expect(response.json()).resolves.toEqual({
        error: "Couldn't save your settings. Nothing changed. Try again in a moment.",
      });

      consoleSpy.mockRestore();
    });

    it("returns 500 when the user update fails", async () => {
      userUpdateMock.mockRejectedValue(new Error("db down"));
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await POST(jsonRequest({ notifyOnPostComplete: false }));

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: "Couldn't save your settings. Nothing changed. Try again in a moment.",
      });

      consoleSpy.mockRestore();
    });

    // R42 pages-a L5: the two writes are separate, so "nothing changed" is only said when it is true.
    it("says the workspace part was saved when only the email choices failed after it", async () => {
      userUpdateMock.mockRejectedValue(new Error("db down"));
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await POST(jsonRequest({ companyWebsite: "example.com", notifyOnPostComplete: false }));

      expect(response.status).toBe(500);
      expect(workspaceUpdateMock).toHaveBeenCalled();
      await expect(response.json()).resolves.toEqual({
        error: "Your workspace settings were saved, but your email choices weren't. Save again in a moment.",
      });

      consoleSpy.mockRestore();
    });
  });

  describe("member", () => {
    beforeEach(() => {
      getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);
      workspaceUpdateMock.mockResolvedValue({});
      userUpdateMock.mockResolvedValue({});
    });

    it("sending only notifyOnPostComplete succeeds and writes the calling user's own row", async () => {
      const response = await POST(jsonRequest({ notifyOnPostComplete: false }));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(userUpdateMock).toHaveBeenCalledWith({
        where: { id: "user-member" },
        data: { notifyOnPostComplete: false },
      });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
    });

    it("sending a footer field returns 403 and writes nothing", async () => {
      const response = await POST(jsonRequest({ companyWebsite: "evil.com" }));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: OWNER_ONLY_FOOTER_ERROR });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(userUpdateMock).not.toHaveBeenCalled();
    });

    it("sending an explicit-null footer field still 403s (presence, not truthiness, gates it)", async () => {
      const response = await POST(jsonRequest({ companyWebsite: null }));

      expect(response.status).toBe(403);
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
    });

    it("sending footer fields + notifyOnPostComplete together 403s wholesale (no partial apply)", async () => {
      const response = await POST(
        jsonRequest({ companyWebsite: "evil.com", notifyOnPostComplete: false }),
      );

      expect(response.status).toBe(403);
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(userUpdateMock).not.toHaveBeenCalled();
    });

    it("returns 200 with no writes for an empty body", async () => {
      const response = await POST(jsonRequest({}));

      expect(response.status).toBe(200);
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(userUpdateMock).not.toHaveBeenCalled();
    });
  });
});

// Coverage for the exported constants staying wired to the schema default
// (Roadmap Phase 6) — kept from the pre-Task-6 suite.
describe("NOTIFY_ON_POST_COMPLETE_DEFAULT", () => {
  it("is true, matching the Prisma schema's @default(true)", () => {
    expect(NOTIFY_ON_POST_COMPLETE_DEFAULT).toBe(true);
  });
});

// 2026-12-27: "About your business", the facts the AI draws on (lib/businessFacts.ts).
describe("businessFacts (About your business)", () => {
  it("cleans the text, keeps its lines, and clears with null or blank text", () => {
    expect(parseSettingsInput({ businessFacts: "  We fix leaks.\r\n\n  Open\tSaturdays. " })).toEqual({
      ok: true,
      data: { businessFacts: "We fix leaks.\nOpen Saturdays." },
    });
    for (const businessFacts of [null, " \n "]) {
      expect(parseSettingsInput({ businessFacts })).toEqual({ ok: true, data: { businessFacts: null } });
    }
  });

  it("refuses over 1,000 characters instead of cutting facts off", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ businessFacts: "x".repeat(1_001) }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "About your business can be up to 1,000 characters." });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("rejects a non-string with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ businessFacts: { a: 1 } }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't read About your business. Reload the page and save again.",
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("is saved by an owner on the workspace row, and the answer carries what was stored", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ businessFacts: " We fix leaks.\n\nOpen Saturdays. " }));

    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { businessFacts: "We fix leaks.\nOpen Saturdays." },
    });
    await expect(response.json()).resolves.toEqual({ success: true, businessFacts: "We fix leaks.\nOpen Saturdays." });
  });

  // Two owners, or two tabs: the second save would replace the first one's text
  // without a word. The form sends the text it loaded (`baseBusinessFacts`).
  describe("a stale page never overwrites newer text", () => {
    // True after the owner's own save whose answer was lost, too: it blames nobody.
    const CHANGED =
      "Nothing was saved: About your business has changed since this page loaded it. Copy your text, reload this page to see the new one, then make your change again.";

    beforeEach(() => {
      getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
      workspaceUpdateManyMock.mockResolvedValue({ count: 1 });
    });

    it.each([
      ["the text the page loaded is still there", "We fix leaks.", "We fix leaks."],
      ["none was saved yet", null, ""],
    ])("%s: written over exactly that text", async (_label, stored, base) => {
      workspaceFindUniqueMock.mockResolvedValue({ postingSlots: null, businessFacts: stored });
      const response = await POST(
        jsonRequest({ businessFacts: "We fix drains.", baseBusinessFacts: base, defaultHashtags: "#pipes" }),
      );
      expect(response.status).toBe(200);
      expect(workspaceUpdateManyMock).toHaveBeenCalledExactlyOnceWith({
        where: { id: "ws-1", businessFacts: stored },
        data: { businessFacts: "We fix drains.", defaultHashtags: "#pipes" },
      });
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
    });

    it("changed somewhere else since: 409, nothing written, not even the email choice sent with it", async () => {
      workspaceFindUniqueMock.mockResolvedValue({ postingSlots: null, businessFacts: "Another owner's text." });
      const response = await POST(
        jsonRequest({ businessFacts: "We fix drains.", baseBusinessFacts: "", notifyOnPostComplete: false }),
      );
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: CHANGED });
      expect(workspaceUpdateManyMock).not.toHaveBeenCalled();
      expect(workspaceUpdateMock).not.toHaveBeenCalled();
      expect(userUpdateMock).not.toHaveBeenCalled();
    });

    // The same save can switch approval on (which holds posts) and change the
    // footer (which takes back client approvals).
    it("and nothing else of that save runs: no scheduled post is looked at", async () => {
      const { prisma } = await import("@/lib/db");
      const scheduledPosts = vi.spyOn(prisma.postJob, "findMany");
      const save = () =>
        POST(
          jsonRequest({
            businessFacts: "We fix drains.",
            baseBusinessFacts: "",
            requireApproval: true,
            defaultHashtags: "#pipes",
          }),
        );
      try {
        workspaceFindUniqueMock.mockResolvedValue({ postingSlots: null, businessFacts: "Another owner's text." });
        expect((await save()).status).toBe(409);
        expect(scheduledPosts).not.toHaveBeenCalled();

        // The same save over the loaded text does look at them.
        workspaceFindUniqueMock.mockResolvedValue({ postingSlots: null, businessFacts: null });
        expect((await save()).status).toBe(200);
        expect(scheduledPosts).toHaveBeenCalled();
      } finally {
        scheduledPosts.mockRestore();
      }
    });

    it("changed between the read and the write: the guarded write misses, 409", async () => {
      workspaceFindUniqueMock.mockResolvedValue({ postingSlots: null, businessFacts: null });
      workspaceUpdateManyMock.mockResolvedValue({ count: 0 });
      const response = await POST(jsonRequest({ businessFacts: "We fix drains.", baseBusinessFacts: "" }));
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: CHANGED });
    });

    // A save whose answer was lost on the way: the page still holds the old base.
    it("the same text again is no conflict: it replaces nothing", async () => {
      workspaceFindUniqueMock.mockResolvedValue({ postingSlots: null, businessFacts: "We fix drains." });
      const response = await POST(jsonRequest({ businessFacts: "We fix drains. ", baseBusinessFacts: "" }));
      expect(response.status).toBe(200);
    });

    it("another field alone is saved whatever the text is now", async () => {
      workspaceUpdateMock.mockResolvedValue({});
      const response = await POST(jsonRequest({ defaultHashtags: "#pipes" }));
      expect(response.status).toBe(200);
      expect(workspaceFindUniqueMock).not.toHaveBeenCalled();
    });

    it("without the loaded text (an older open page): saved as before", async () => {
      workspaceUpdateMock.mockResolvedValue({});
      const response = await POST(jsonRequest({ businessFacts: "We fix drains." }));
      expect(response.status).toBe(200);
      expect(workspaceFindUniqueMock).not.toHaveBeenCalled();
      expect(workspaceUpdateMock).toHaveBeenCalledOnce();
    });
  });

  it("refuses a member's save (403), writing nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);

    const response = await POST(jsonRequest({ businessFacts: "We fix leaks.", notifyOnPostComplete: false }));

    expect(touchesOwnerOnlyWorkspaceFields({ businessFacts: null })).toBe(true);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: OWNER_ONLY_FOOTER_ERROR });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });
});

// 15: the workspace's brand voice, saved by the owner (lib/brandVoice.ts).
describe("brandVoice / brandVoiceExamples (brand voice)", () => {
  it("parses and cleans both fields", () => {
    expect(
      parseSettingsInput({
        brandVoice: "  Friendly\nand short.\u0000 ",
        brandVoiceExamples: "One\n\n  Two \n",
      }),
    ).toEqual({
      ok: true,
      data: { brandVoice: "Friendly and short.", brandVoiceExamples: "One\nTwo" },
    });
  });

  it("caps the description and keeps at most five examples", () => {
    const result = parseSettingsInput({
      brandVoice: "v".repeat(700),
      brandVoiceExamples: ["1", "2", "3", "4", "5", "6"].join("\n"),
    });
    expect(result).toEqual({
      ok: true,
      data: { brandVoice: "v".repeat(600), brandVoiceExamples: "1\n2\n3\n4\n5" },
    });
  });

  it("clears with null or blank text", () => {
    expect(parseSettingsInput({ brandVoice: null, brandVoiceExamples: " \n " })).toEqual({
      ok: true,
      data: { brandVoice: null, brandVoiceExamples: null },
    });
  });

  it("rejects a non-string with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ brandVoice: 5 }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "brandVoice must be a string" });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("is owner-only", () => {
    expect(touchesOwnerOnlyWorkspaceFields({ brandVoice: null })).toBe(true);
    expect(touchesOwnerOnlyWorkspaceFields({ brandVoiceExamples: null })).toBe(true);
  });

  it("is saved by an owner on the workspace row", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(
      jsonRequest({ brandVoice: "Friendly.", brandVoiceExamples: "Waves are up" }),
    );

    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { brandVoice: "Friendly.", brandVoiceExamples: "Waves are up" },
    });
  });

  it("refuses a member's save (403), writing nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);

    for (const body of [{ brandVoice: "Friendly." }, { brandVoiceExamples: "Waves are up" }]) {
      const response = await POST(jsonRequest({ ...body, notifyOnPostComplete: false }));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: OWNER_ONLY_FOOTER_ERROR });
    }
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });
});

// Fix round 1: the form shows what was stored without a reload.
describe("POST /api/settings - returns the stored brand voice", () => {
  it("answers with the cleaned values it stored", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(
      jsonRequest({
        brandVoice: " Calm\nand dry. ",
        brandVoiceExamples: "Waves are up #surf\n\n#only\n" + "x".repeat(510),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      brandVoice: "Calm and dry.",
      brandVoiceExamples: "Waves are up\n" + "x".repeat(500),
    });
  });

  it("answers null for a cleared field and leaves out a field it did not touch", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ brandVoice: "   " }));

    await expect(response.json()).resolves.toEqual({ success: true, brandVoice: null });
  });

  it("answers as before when the body has no brand voice", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    userUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ notifyOnPostComplete: true }));

    await expect(response.json()).resolves.toEqual({ success: true });
  });
});

// 20: tracking tags on the website link (lib/trackingTags.ts), owner only.
describe("trackWebsiteLinks (tracking tags)", () => {
  it("accepts a boolean and normalizes null to off", () => {
    expect(parseSettingsInput({ trackWebsiteLinks: true })).toEqual({
      ok: true,
      data: { trackWebsiteLinks: true },
    });
    expect(parseSettingsInput({ trackWebsiteLinks: null })).toEqual({
      ok: true,
      data: { trackWebsiteLinks: false },
    });
  });

  it("rejects a non-boolean with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ trackWebsiteLinks: "yes" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Couldn't read \"Add tracking tags to my website link\". Reload the page and save again." });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("is owner-only", () => {
    expect(touchesOwnerOnlyWorkspaceFields({ trackWebsiteLinks: false })).toBe(true);
  });

  it("is saved by an owner on the workspace row", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ companyWebsite: "vibesurfschool.com", trackWebsiteLinks: true }));

    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { companyWebsite: "vibesurfschool.com", trackWebsiteLinks: true },
    });
  });

  it("refuses a member's save (403), writing nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);

    const response = await POST(jsonRequest({ trackWebsiteLinks: true, notifyOnPostComplete: false }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: OWNER_ONLY_FOOTER_ERROR });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });
});

// 11: the workspace's posting times (lib/postingSlots.ts), owner only.
describe("postingSlots (posting times)", () => {
  it("normalises the list (sorted, duplicates dropped) and reads null as none", () => {
    expect(
      parseSettingsInput({
        postingSlots: [
          { day: 4, time: "18:00" },
          { day: 1, time: "09:00" },
          { day: 4, time: "18:00" },
        ],
      }),
    ).toEqual({
      ok: true,
      data: {
        postingSlots: [
          { day: 1, time: "09:00" },
          { day: 4, time: "18:00" },
        ],
      },
    });
    expect(parseSettingsInput({ postingSlots: null })).toEqual({ ok: true, data: { postingSlots: [] } });
  });

  it("rejects a bad entry with 400 and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);

    const response = await POST(jsonRequest({ postingSlots: [{ day: 9, time: "09:00" }] }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Each posting time needs a weekday and a time like 09:30.",
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("is owner-only", () => {
    expect(touchesOwnerOnlyWorkspaceFields({ postingSlots: [] })).toBe(true);
  });

  it("is saved by an owner on the workspace row and echoed back as stored", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(
      jsonRequest({ postingSlots: [{ day: 4, time: "18:00" }, { day: 2, time: "09:00" }] }),
    );

    expect(response.status).toBe(200);
    const stored = [
      { day: 2, time: "09:00" },
      { day: 4, time: "18:00" },
    ];
    expect(workspaceUpdateMock).toHaveBeenCalledWith({ where: { id: "ws-1" }, data: { postingSlots: stored } });
    await expect(response.json()).resolves.toEqual({ success: true, postingSlots: stored });
  });

  it("an empty list clears the column", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    await POST(jsonRequest({ postingSlots: [] }));

    expect(workspaceUpdateMock.mock.calls[0][0].data.postingSlots).toBe(Prisma.DbNull);
  });

  it("refuses a member's save (403), writing nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);

    const response = await POST(jsonRequest({ postingSlots: [{ day: 1, time: "09:00" }] }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: OWNER_ONLY_FOOTER_ERROR });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });
});

// R66 pages-a-2 L1: members never see the owner fields, so a member who sends
// one had a page drawn for an owner: their role changed while it was open.
describe("POST /api/settings: an owner demoted while the page was open", () => {
  const ROLE_CHANGED = "Your role or workspace changed. Reload the page.";

  it("Settings Save: 403 with the reload sentence, writing nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);
    const response = await POST(jsonRequest({ brandVoice: "Friendly", notifyOnPostComplete: true }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: ROLE_CHANGED });
    expect(OWNER_ONLY_FOOTER_ERROR).toBe(ROLE_CHANGED);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("Posting times: 403 with the reload sentence", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);
    const response = await POST(jsonRequest({ postingSlots: [{ day: 1, time: "09:00" }] }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: ROLE_CHANGED });
  });
});

// 2026-11-30: the visibility new YouTube posts start with (lib/youtubePrivacy.ts).
describe("youtubePrivacyDefault (YouTube visibility for new posts)", () => {
  const REFUSAL = `Couldn't read "YouTube visibility for new posts". Reload the page and save again.`;

  for (const value of ["public", "unlisted", "private"]) {
    it(`keeps "${value}"`, () => {
      expect(parseSettingsInput({ youtubePrivacyDefault: value })).toEqual({
        ok: true,
        data: { youtubePrivacyDefault: value },
      });
    });
  }

  it("keeps null, which clears the choice (so Public)", () => {
    expect(parseSettingsInput({ youtubePrivacyDefault: null })).toEqual({
      ok: true,
      data: { youtubePrivacyDefault: null },
    });
  });

  for (const value of ["PUBLIC", "friends", 3, {}]) {
    it(`refuses ${JSON.stringify(value)} with a sentence naming the field`, () => {
      expect(parseSettingsInput({ youtubePrivacyDefault: value })).toEqual({ ok: false, error: REFUSAL });
    });
  }

  it("leaves data without the key when the body has none", () => {
    const result = parseSettingsInput({ companyWebsite: "https://example.com" });
    expect(result.ok && "youtubePrivacyDefault" in result.data).toBe(false);
  });

  it("is saved by an owner on the workspace row", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ youtubePrivacyDefault: "unlisted" }));

    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { youtubePrivacyDefault: "unlisted" },
    });
  });

  it("is refused for a member (403), writing nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(MEMBER_CONTEXT);

    const response = await POST(jsonRequest({ youtubePrivacyDefault: "public", notifyOnPostComplete: true }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: OWNER_ONLY_FOOTER_ERROR });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it("leaves the column untouched when the body doesn't carry it", async () => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateMock.mockResolvedValue({});

    const response = await POST(jsonRequest({ companyWebsite: "https://example.com" }));

    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledTimes(1);
    expect(workspaceUpdateMock.mock.calls[0][0].data).not.toHaveProperty("youtubePrivacyDefault");
  });
});

// R77-G: Settings now sends only the fields that changed, so a body with one
// key must write that column (or that pair) and leave every other one alone.
describe("POST /api/settings — a one-key body writes only that key", () => {
  async function postAs(context: typeof OWNER_CONTEXT | typeof MEMBER_CONTEXT, body: Record<string, unknown>) {
    getWorkspaceContextMock.mockResolvedValue(context);
    workspaceUpdateMock.mockResolvedValue({});
    userUpdateMock.mockResolvedValue({});
    return POST(jsonRequest(body));
  }

  it.each([
    ["the caption footer", { companyWebsite: "www.example.com" }, { companyWebsite: "www.example.com" }],
    ["the caption footer", { defaultHashtags: "#surf" }, { defaultHashtags: "#surf" }],
    ["the approval and tracking switches", { requireApproval: false }, { requireApproval: false }],
    ["the approval and tracking switches", { trackWebsiteLinks: true }, { trackWebsiteLinks: true }],
    ["about your business", { businessFacts: "We fix leaks." }, { businessFacts: "We fix leaks." }],
    ["the brand voice", { brandVoice: "Calm." }, { brandVoice: "Calm." }],
    ["the brand voice", { brandVoiceExamples: "Dawn patrol." }, { brandVoiceExamples: "Dawn patrol." }],
    ["the YouTube visibility", { youtubePrivacyDefault: "unlisted" }, { youtubePrivacyDefault: "unlisted" }],
    [
      "the Google button (one setting of two columns)",
      { googleButtonType: "BOOK", googleButtonUrl: "https://example.com/book" },
      { googleButtonType: "BOOK", googleButtonUrl: "https://example.com/book" },
    ],
  ])("%s: %o writes exactly %o to the workspace and nothing to the user", async (_group, body, written) => {
    const response = await postAs(OWNER_CONTEXT, body);
    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledTimes(1);
    expect(workspaceUpdateMock.mock.calls[0][0]).toEqual({ where: { id: "ws-1" }, data: written });
    expect(userUpdateMock).not.toHaveBeenCalled();
  });

  it.each(["notifyOnPostComplete", "notifyDailyDigest", "notifyNewReviews", "notifyMonthlyReport", "notifyMondayEmail"])(
    "the email choices: %s alone writes only that choice to the caller's row and nothing to the workspace",
    async (key) => {
      for (const context of [OWNER_CONTEXT, MEMBER_CONTEXT]) {
        workspaceUpdateMock.mockReset();
        userUpdateMock.mockReset();
        const response = await postAs(context, { [key]: false });
        expect(response.status).toBe(200);
        expect(workspaceUpdateMock).not.toHaveBeenCalled();
        expect(userUpdateMock).toHaveBeenCalledTimes(1);
        expect(userUpdateMock.mock.calls[0][0]).toEqual({ where: { id: context.user.id }, data: { [key]: false } });
      }
    },
  );

  it("a button link without its type is refused, never read as 'no button'", async () => {
    const response = await postAs(OWNER_CONTEXT, { googleButtonUrl: "https://example.com/lessons" });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: `Couldn't read "Button link". Reload the page and save again.`,
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    expect(userUpdateMock).not.toHaveBeenCalled();
  });
});

// R78-E: owner B adds Friday 18:00; owner A, on an older tab, adds Monday 09:00
// and saves: Friday disappeared. The form sends the list it loaded
// (`basePostingSlots`) and the route writes only over that same list.
describe("postingSlots: a stale page never overwrites newer times", () => {
  const MONDAY = { day: 1, time: "09:00" };
  const FRIDAY = { day: 5, time: "18:00" };
  const TUESDAY = { day: 2, time: "10:00" };
  const CHANGED =
    "Posting times were changed somewhere else. Reload this page to see them, then make your change again.";

  beforeEach(() => {
    getWorkspaceContextMock.mockResolvedValue(OWNER_CONTEXT);
    workspaceUpdateManyMock.mockResolvedValue({ count: 1 });
  });

  it("the stored list is the one the page loaded: written over exactly that list", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ postingSlots: [TUESDAY] });

    const response = await POST(jsonRequest({ postingSlots: [TUESDAY, MONDAY], basePostingSlots: [TUESDAY] }));

    expect(response.status).toBe(200);
    expect(workspaceUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "ws-1", postingSlots: { equals: [TUESDAY] } },
      data: { postingSlots: [MONDAY, TUESDAY] },
    });
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ success: true, postingSlots: [MONDAY, TUESDAY] });
  });

  it("changed somewhere else since: 409 with the reload sentence, nothing written", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ postingSlots: [TUESDAY, FRIDAY] });

    const response = await POST(jsonRequest({ postingSlots: [TUESDAY, MONDAY], basePostingSlots: [TUESDAY] }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: CHANGED });
    expect(workspaceUpdateManyMock).not.toHaveBeenCalled();
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("changed between the read and the write: the guarded write misses, 409", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ postingSlots: [TUESDAY] });
    workspaceUpdateManyMock.mockResolvedValue({ count: 0 });

    const response = await POST(jsonRequest({ postingSlots: [MONDAY], basePostingSlots: [TUESDAY] }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: CHANGED });
  });

  it("none saved yet (a null column) matches an empty baseline", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ postingSlots: null });

    const response = await POST(jsonRequest({ postingSlots: [MONDAY], basePostingSlots: [] }));

    expect(response.status).toBe(200);
    expect(workspaceUpdateManyMock).toHaveBeenCalledWith({
      where: { id: "ws-1", postingSlots: { equals: Prisma.DbNull } },
      data: { postingSlots: [MONDAY] },
    });
  });

  it("the stored list in another order is the same list", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ postingSlots: [FRIDAY, TUESDAY] });

    const response = await POST(jsonRequest({ postingSlots: [MONDAY], basePostingSlots: [TUESDAY, FRIDAY] }));

    expect(response.status).toBe(200);
  });

  it("a baseline that is not a list of times is refused", async () => {
    const response = await POST(jsonRequest({ postingSlots: [MONDAY], basePostingSlots: "yesterday" }));
    expect(response.status).toBe(400);
    expect(workspaceUpdateManyMock).not.toHaveBeenCalled();
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });

  it("no baseline (an older open page): saved as before", async () => {
    workspaceUpdateMock.mockResolvedValue({});
    const response = await POST(jsonRequest({ postingSlots: [MONDAY] }));
    expect(response.status).toBe(200);
    expect(workspaceFindUniqueMock).not.toHaveBeenCalled();
    expect(workspaceUpdateMock).toHaveBeenCalledWith({ where: { id: "ws-1" }, data: { postingSlots: [MONDAY] } });
  });
});
