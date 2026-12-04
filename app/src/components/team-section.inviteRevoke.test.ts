import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }), signOut: vi.fn() }));

import { inviteRevokeBody } from "./team-section";

/** R78-E: Revoke sends the id of the invite link the card shows. */
describe("inviteRevokeBody", () => {
  it("the shown link's id with the page's workspace", () => {
    expect(inviteRevokeBody("ws-1", { id: "invite-1", expiresAt: "2026-07-19T00:00:00.000Z", createdAt: "2026-07-12T00:00:00.000Z" })).toEqual({
      workspaceId: "ws-1",
      id: "invite-1",
    });
  });

  it("no id known (an older answer, or no link read): the workspace only, as before", () => {
    expect(inviteRevokeBody("ws-1", { expiresAt: "2026-07-19T00:00:00.000Z", createdAt: "2026-07-12T00:00:00.000Z" })).toEqual({ workspaceId: "ws-1" });
    expect(inviteRevokeBody("ws-1", null)).toEqual({ workspaceId: "ws-1" });
  });
});
