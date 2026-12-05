import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { findUniqueMock, memberFindMany } = vi.hoisted(() => ({ findUniqueMock: vi.fn(), memberFindMany: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: { workspace: { findUnique: findUniqueMock }, workspaceMember: { findMany: memberFindMany } },
}));

import { findClientPageLogo } from "./clientPageLogo";

beforeEach(() => {
  findUniqueMock.mockReset();
  memberFindMany.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("findClientPageLogo", () => {
  it("reads only the link's own workspace", async () => {
    findUniqueMock.mockResolvedValue({ logoUrl: "https://x.example/logos/ws-1/a.png" });
    expect(await findClientPageLogo("ws-1")).toBe("https://x.example/logos/ws-1/a.png");
    expect(findUniqueMock.mock.calls[0][0].where).toEqual({ id: "ws-1" });
    expect(findUniqueMock.mock.calls[0][0].select.logoUrl).toBe(true);
  });
  it("is null when there is no logo or no workspace", async () => {
    findUniqueMock.mockResolvedValue({ logoUrl: null });
    expect(await findClientPageLogo("ws-1")).toBeNull();
    findUniqueMock.mockResolvedValue(null);
    expect(await findClientPageLogo("ws-1")).toBeNull();
  });
  it("R93-F: billing on, an ended trial shows it only with an operator among the owners", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    const logo = "https://x.example/logos/ws-1/a.png";
    findUniqueMock.mockResolvedValue({ logoUrl: logo, trialEndsAt: new Date("2026-01-01T00:00:00Z") });
    memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: new Date("2025-12-01T00:00:00Z") } }]);
    expect(await findClientPageLogo("ws-1")).toBe(logo);
    memberFindMany.mockResolvedValue([{ user: { email: "owner@example.com", emailVerifiedAt: new Date("2025-12-01T00:00:00Z") } }]);
    expect(await findClientPageLogo("ws-1")).toBeNull();
  });

  it("is null, never an error, when the read fails: the page works without a logo", async () => {
    findUniqueMock.mockImplementation(() => Promise.reject(new Error("down")));
    expect(await findClientPageLogo("ws-1")).toBeNull();
  });
});
