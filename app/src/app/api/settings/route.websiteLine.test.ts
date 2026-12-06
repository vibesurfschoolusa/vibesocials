import { beforeEach, describe, expect, it, vi } from "vitest";

// R96-L: the Website line, the text placed before the website in every post's
// footer. Owner-only like the website; trimmed; up to 60 characters; empty is
// kept (the website alone), null is the default wording.
const { workspaceUpdateMock, userUpdateMock, getWorkspaceContextMock } = vi.hoisted(() => ({
  workspaceUpdateMock: vi.fn(),
  userUpdateMock: vi.fn(),
  getWorkspaceContextMock: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  // R111-A: the workspace write runs in a transaction; it replays on this same object.
  const prisma: Record<string, unknown> = {
    workspace: { update: workspaceUpdateMock, updateMany: vi.fn(), findUnique: vi.fn() },
    user: { update: userUpdateMock },
    postJob: { updateMany: async () => ({ count: 0 }) },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));

import { WEBSITE_LINE_MAX_LENGTH } from "@/lib/captionFooter";

import { parseSettingsInput, POST, touchesWorkspaceFooter } from "./route";

const context = (role: "owner" | "member") => ({
  user: { id: `user-${role}` },
  workspace: { id: "ws-1", name: "Acme", companyWebsite: null, defaultHashtags: null },
  role,
});

function post(body: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-1", ...body }),
    }),
  );
}

beforeEach(() => {
  workspaceUpdateMock.mockReset().mockResolvedValue({});
  userUpdateMock.mockReset().mockResolvedValue({});
  getWorkspaceContextMock.mockReset();
});

describe("parseSettingsInput: websiteLine", () => {
  it("is limited to 60 characters", () => {
    expect(WEBSITE_LINE_MAX_LENGTH).toBe(60);
  });

  it("keeps a text, trimmed", () => {
    expect(parseSettingsInput({ websiteLine: "  Más información en  " })).toEqual({
      ok: true,
      data: { websiteLine: "Más información en" },
    });
  });

  it("keeps an empty text as empty: the website alone on its line", () => {
    expect(parseSettingsInput({ websiteLine: "" })).toEqual({ ok: true, data: { websiteLine: "" } });
    expect(parseSettingsInput({ websiteLine: "   " })).toEqual({ ok: true, data: { websiteLine: "" } });
  });

  it("null is the default wording", () => {
    expect(parseSettingsInput({ websiteLine: null })).toEqual({ ok: true, data: { websiteLine: null } });
  });

  it("takes exactly 60 characters after trimming and refuses 61", () => {
    expect(parseSettingsInput({ websiteLine: ` ${"a".repeat(60)} ` })).toEqual({
      ok: true,
      data: { websiteLine: "a".repeat(60) },
    });
    expect(parseSettingsInput({ websiteLine: "a".repeat(61) })).toEqual({
      ok: false,
      error: "Website line can be up to 60 characters.",
    });
  });

  it("refuses a value that is not text", () => {
    expect(parseSettingsInput({ websiteLine: 5 })).toEqual({
      ok: false,
      error: "Couldn't read Website line. Reload the page and save again.",
    });
  });

  it("is an owner-only footer field", () => {
    expect(touchesWorkspaceFooter({ websiteLine: "Visit" })).toBe(true);
  });
});

describe("POST /api/settings: websiteLine", () => {
  it("an owner's save writes it to the workspace", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("owner"));
    const response = await post({ websiteLine: " Más información en " });
    expect(response.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { websiteLine: "Más información en" },
    });
  });

  it("a member's save is refused and writes nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(context("member"));
    const response = await post({ websiteLine: "Visit" });
    expect(response.status).toBe(403);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });
});
