import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

import { AdminStripeLinkControls, stripeLinkClearConfirmed } from "./admin-controls";

// R92-B fix round 3: "Clear the Stripe link", typed "clear" to confirm, as Disconnect takes the platform's name.
describe("AdminStripeLinkControls", () => {
  it("is shown only when a Stripe customer or subscription is stored", () => {
    const hidden = renderToStaticMarkup(createElement(AdminStripeLinkControls, { workspaceId: "ws-1", linked: false }));
    expect(hidden).not.toContain("Clear the Stripe link");
    expect(hidden).not.toContain("Type clear");
    const shown = renderToStaticMarkup(createElement(AdminStripeLinkControls, { workspaceId: "ws-1", linked: true }));
    expect(shown).toContain("Clear the Stripe link");
    expect(shown).toContain("Type clear to confirm");
  });

  it("takes the word clear, ignoring case and outer spaces, and nothing else", () => {
    expect(stripeLinkClearConfirmed("clear")).toBe(true);
    expect(stripeLinkClearConfirmed("  CLEAR ")).toBe(true);
    for (const typed of ["", "cle", "clear it", "yes"]) expect(stripeLinkClearConfirmed(typed), typed).toBe(false);
  });
});
