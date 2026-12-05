import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-L: Create, Add many and Queue preview the footer and count the room it
 * takes. Each gets the workspace's Website line with the other footer fields,
 * so what they show and count is what the publish job sends.
 */
const h = vi.hoisted(() => ({
  getWorkspaceContext: vi.fn(),
  footers: [] as unknown[],
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: h.getWorkspaceContext }));
vi.mock("@/lib/auth", () => ({ getCurrentUser: () => Promise.resolve({ id: "user-1" }) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/server/lastPublicAccountRefusal", () => ({ lastTikTokPostRefusedForPublicAccount: () => Promise.resolve(false) }));
vi.mock("@/components/create-post-form", () => ({
  CreatePostForm: ({ footerSettings }: { footerSettings?: unknown }) => {
    h.footers.push(footerSettings);
    return null;
  },
}));
vi.mock("./bulk/bulk-posts-form", () => ({
  BulkPostsForm: ({ footerSettings }: { footerSettings?: unknown }) => {
    h.footers.push(footerSettings);
    return null;
  },
}));
vi.mock("@/app/queue/queue-view", () => ({
  QueueView: ({ footerSettings }: { footerSettings?: unknown }) => {
    h.footers.push(footerSettings);
    return null;
  },
}));

import NewPostPage from "./new/page";
import BulkPostsPage from "./bulk/page";
import QueuePage from "@/app/queue/page";

const FOOTER = {
  companyWebsite: "surfco.example",
  defaultHashtags: "#surf",
  trackWebsiteLinks: false,
  websiteLine: "Más información en",
};

beforeEach(() => {
  h.footers.length = 0;
  h.getWorkspaceContext.mockReset().mockResolvedValue({
    user: { id: "user-1" },
    workspace: { id: "ws-1", name: "Surf Co", requireApproval: false, brandVoice: "Friendly", ...FOOTER },
    role: "owner",
  });
});

describe("the composer pages pass the Website line with the footer", () => {
  for (const [name, page] of [
    ["Create", () => NewPostPage()],
    ["Add many", () => BulkPostsPage()],
    ["Queue", () => QueuePage()],
  ] as const) {
    it(name, async () => {
      renderToStaticMarkup((await page()) as ReactElement);
      expect(h.footers).toEqual([FOOTER]);
    });
  }
});
