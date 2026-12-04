import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }), signOut: vi.fn() }));

import { inviteCreateBody } from "./team-section";

/**
 * R79-O: Create invite link sends the link the card shows (`replacesId`, null
 * for none), so a card left open never turns off a co-owner's newer link.
 */
describe("inviteCreateBody", () => {
  const SHOWN = { id: "invite-1", expiresAt: "2026-07-19T00:00:00.000Z", createdAt: "2026-07-12T00:00:00.000Z" };

  it("a link shown: its id", () => {
    expect(inviteCreateBody("ws-1", SHOWN, false)).toEqual({ workspaceId: "ws-1", replacesId: "invite-1" });
  });

  it("none shown, after a read that answered: null", () => {
    expect(inviteCreateBody("ws-1", null, false)).toEqual({ workspaceId: "ws-1", replacesId: null });
  });

  it("the read failed, or a link from an older answer (no id): the workspace only, as before", () => {
    expect(inviteCreateBody("ws-1", null, true)).toEqual({ workspaceId: "ws-1" });
    expect(inviteCreateBody("ws-1", { expiresAt: SHOWN.expiresAt, createdAt: SHOWN.createdAt }, false)).toEqual({ workspaceId: "ws-1" });
  });
});

// R79-O fix round 1: a Create whose answer was lost (or a 5xx) may have made
// the link, so the card reads it again before the next press; otherwise that
// press would call the owner's own new link "a newer invite link".
describe("Create invite after a lost answer", () => {
  it("reads the link again on no answer and on a 5xx, as on LINK_REPLACED", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(__dirname, "team-section.tsx"), "utf8");
    const create = source.slice(source.indexOf("const createInvite"), source.indexOf("const revokeInvite"));
    const rereads = create.split("setInviteAttempt((attempt) => attempt + 1)").length - 1;
    expect(rereads).toBe(3);
    expect(create).toMatch(/response\.status >= 500[^]*?setInviteAttempt\(\(attempt\) => attempt \+ 1\)/);
    expect(create).toMatch(/catch \(error\) \{[^}]*setInviteAttempt\(\(attempt\) => attempt \+ 1\)/);
  });
});
