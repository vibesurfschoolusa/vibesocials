import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findUnique: m.find } } }));

import { readBusinessName } from "./businessName";

const listing = (metadata: unknown) => m.find.mockResolvedValue({ metadata });

beforeEach(() => {
  m.find.mockReset().mockResolvedValue(null);
});

describe("readBusinessName", () => {
  it("is the workspace's own name, read from nowhere else", async () => {
    listing({ locationTitle: "FixIt Bikes Springfield" });
    expect(await readBusinessName({ id: "ws-1", name: " FixIt  Bikes\n" })).toBe("FixIt Bikes");
    expect(m.find).not.toHaveBeenCalled();
  });

  it.each(["Ana's workspace", "Ana’s workspace", "My workspace", "", null])(
    "is the chosen Google listing's while the workspace is called %j",
    async (name) => {
      listing({ locationName: "accounts/1/locations/2", locationTitle: " FixIt Bikes " });
      expect(await readBusinessName({ id: "ws-1", name })).toBe("FixIt Bikes");
      expect(m.find).toHaveBeenCalledWith({
        where: { workspaceId_platform: { workspaceId: "ws-1", platform: "google_business_profile" } },
        select: { metadata: true },
      });
    },
  );

  it("is null without a listing, or for one with no saved name", async () => {
    expect(await readBusinessName({ id: "ws-1", name: "Ana's workspace" })).toBeNull();
    for (const metadata of [null, "x", {}, { locationTitle: null }, { locationTitle: 5 }, { locationTitle: "  " }]) {
      listing(metadata);
      expect(await readBusinessName({ id: "ws-1", name: "Ana's workspace" })).toBeNull();
    }
  });
});
