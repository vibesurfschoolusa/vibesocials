import { beforeEach, describe, expect, it, vi } from "vitest";

// R96: a LinkedIn sign-in that administers several pages waits for a choice;
// the refresh token's end rides along to the save and the same-end check.
const m = vi.hoisted(() => ({ saveLinkedIn: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("./saveConnection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./saveConnection")>()),
  saveLinkedInConnection: m.saveLinkedIn,
}));

import { pendingSignInEndsSoon } from "./choiceOutcome";
import { connectPendingCandidate, type LoadedPendingConnection } from "./pendingConnection";

const DAY = 24 * 60 * 60 * 1000;

function pending(refreshExpiresAt: string | null | undefined): LoadedPendingConnection {
  return {
    id: "pending-1",
    platform: "linkedin",
    expiresAt: new Date(Date.now() + DAY),
    payload: {
      platform: "linkedin",
      token: {
        accessToken: "li-a",
        refreshToken: "li-r",
        expiresAt: new Date(Date.now() + 60 * DAY).toISOString(),
        ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt }),
        scope: null,
      },
      profile: { sub: "member-1", name: "Jane", email: null, picture: null },
      organizations: [
        { id: "101", name: "Acme" },
        { id: "102", name: "Beta" },
      ],
    },
  };
}

beforeEach(() => {
  m.saveLinkedIn.mockReset().mockResolvedValue({ ok: true });
});

describe("a LinkedIn choice from a list", () => {
  it("saves the refresh token's end; a choice saved before it existed saves none", async () => {
    const end = new Date(Date.now() + 300 * DAY).toISOString();
    await connectPendingCandidate(pending(end), "102", { workspaceId: "ws-1", userId: "user-1" });
    expect(m.saveLinkedIn.mock.calls[0][0].token.refreshExpiresAt).toEqual(new Date(end));

    await connectPendingCandidate(pending(undefined), "102", { workspaceId: "ws-1", userId: "user-1" });
    expect(m.saveLinkedIn.mock.calls[1][0].token.refreshExpiresAt).toBeNull();
  });

  it("says the sign-in ends soon when the refresh token ends within the week", () => {
    expect(pendingSignInEndsSoon(pending(new Date(Date.now() + 3 * DAY).toISOString()))).toBe(true);
    expect(pendingSignInEndsSoon(pending(new Date(Date.now() + 300 * DAY).toISOString()))).toBe(false);
  });
});
