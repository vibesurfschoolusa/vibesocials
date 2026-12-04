import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

import { disconnectConfirmed } from "./admin-controls";

// R85-S item 4: the operator types the platform's name before a disconnect.
describe("disconnectConfirmed", () => {
  it("takes the platform's name, ignoring case and outer spaces", () => {
    expect(disconnectConfirmed("Instagram", "Instagram")).toBe(true);
    expect(disconnectConfirmed("  instagram ", "Instagram")).toBe(true);
    expect(disconnectConfirmed("Google Business Profile", "Google Business Profile")).toBe(true);
  });

  it("refuses anything else", () => {
    expect(disconnectConfirmed("", "Instagram")).toBe(false);
    expect(disconnectConfirmed("Insta", "Instagram")).toBe(false);
    expect(disconnectConfirmed("X", "Instagram")).toBe(false);
  });
});
