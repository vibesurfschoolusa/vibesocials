import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P1: Add many is a Growth and Pro feature. Without it the page shows a short
 * notice and a link to Settings, Plan instead of the form. The page's create
 * requests are the same POST /api/posts calls Create makes and cannot be told
 * apart from them without changing that route, so only the page is gated.
 */

const h = vi.hoisted(() => ({ getWorkspaceContext: vi.fn(), redirect: vi.fn(), formProps: vi.fn() }));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: h.getWorkspaceContext }));
vi.mock("next/navigation", () => ({ redirect: h.redirect }));
vi.mock("./bulk-posts-form", () => ({
  BulkPostsForm: (formProps: { workspaceId: string; isMember?: boolean }) => {
    h.formProps(formProps);
    const { workspaceId, isMember } = formProps;
    return createElement("form", { "data-workspace": workspaceId, ...(isMember ? { "data-member": "yes" } : {}) });
  },
}));

import { bulkDraftMaxAgeMs } from "@/lib/bulkDraft";
import { SIGNED_IN_UPLOAD_MIN_AGE_MS } from "@/server/jobs/orphanBlobSweep";
import BulkPostsPage from "./page";

const LATER = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
const STARTER = { plan: "starter", planStatus: "active", currentPeriodEnd: LATER };
const context = (billing: Record<string, unknown>, role: "owner" | "member" = "owner") => ({
  user: { id: "user-1" },
  workspace: { id: "ws-1", name: "Surf Co", ...billing },
  role,
});
const render = async () => renderToStaticMarkup((await BulkPostsPage()) as ReactElement);

beforeEach(() => {
  h.getWorkspaceContext.mockReset();
  vi.stubEnv("BILLING_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("/posts/bulk by plan", () => {
  it("shows the notice and the link to Settings, Plan on Starter, without the form", async () => {
    h.getWorkspaceContext.mockResolvedValue(context(STARTER));
    const html = await render();
    expect(html).not.toContain("<form");
    expect(html).toContain("Add many is part of the Growth and Pro plans.");
    // Q1: true for an owner on Starter (who switches) and one without a plan (who chooses).
    expect(html).toMatch(/<a [^>]*href="\/settings#plan"[^>]*>Settings, Plan<\/a>/);
    expect(html.replace(/<[^>]+>/g, "")).toContain("Add many is part of the Growth and Pro plans. See Settings, Plan.");
  });

  it("shows the form on Growth, in a trial, for an exempt workspace and with billing off", async () => {
    for (const [billing, on] of [
      [{ ...STARTER, plan: "growth" }, true],
      [{ trialEndsAt: LATER }, true],
      [{ billingExempt: true, ...STARTER }, true],
      [STARTER, false],
    ] as const) {
      vi.stubEnv("BILLING_ENABLED", on ? "true" : "");
      h.getWorkspaceContext.mockResolvedValue(context(billing));
      const html = await render();
      expect(html).toContain('<form data-workspace="ws-1">');
      expect(html).not.toContain("Growth and Pro");
    }
  });
});

// P1 fix round 2: a member cannot see Settings, Plan, so they are not sent there.
describe("/posts/bulk on Starter for a member", () => {
  it("says to ask the owner, with no link to Settings, Plan", async () => {
    h.getWorkspaceContext.mockResolvedValue(context(STARTER, "member"));
    const html = await render();
    expect(html).not.toContain("<form");
    expect(html).toContain("Add many is part of the Growth and Pro plans. Ask the workspace owner about changing the plan.");
    expect(html).not.toContain("/settings#plan");
  });

  it("a member on Growth gets the form, told they are a member", async () => {
    h.getWorkspaceContext.mockResolvedValue(context({ ...STARTER, plan: "growth" }, "member"));
    expect(await render()).toContain('<form data-workspace="ws-1" data-member="yes">');
  });

  it("an owner's form is not told they are a member", async () => {
    h.getWorkspaceContext.mockResolvedValue(context({ ...STARTER, plan: "growth" }));
    expect(await render()).toContain('<form data-workspace="ws-1">');
  });
});

// R5 pages L2: "Write captions with AI" can be off, so the subtitle doesn't promise an AI caption.
describe("/posts/bulk subtitle", () => {
  it("promises an AI caption only with the switch on", async () => {
    h.getWorkspaceContext.mockResolvedValue(context({ ...STARTER, plan: "growth" }));
    const text = (await render()).replace(/<[^>]+>/g, "").replace(/&quot;/g, '"');
    expect(text).toContain(
      "Add up to 20 photos and videos. Each one becomes its own post, spread over the coming days. With \"Write captions with AI\" on, each gets a caption written for it.",
    );
    expect(text).not.toContain("own post with an AI caption");
  });
});

// R105-A: the unsent batch is kept per person, for the orphan sweep's window less a margin.
describe("/posts/bulk keeps the unsent batch", () => {
  it("gives the form the signed-in person and the sweep's window less the margin", async () => {
    h.getWorkspaceContext.mockResolvedValue(context({ ...STARTER, plan: "growth" }));
    h.formProps.mockClear();
    await render();
    expect(h.formProps).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        draftUserId: "user-1",
        keptUploadMaxAgeMs: bulkDraftMaxAgeMs(SIGNED_IN_UPLOAD_MIN_AGE_MS),
      }),
    );
  });
});
