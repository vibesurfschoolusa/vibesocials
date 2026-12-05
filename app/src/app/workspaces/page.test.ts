import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getWorkspaceContextMock, getWorkspacesOverviewMock, redirectMock } = vi.hoisted(() => ({
  getWorkspaceContextMock: vi.fn(),
  getWorkspacesOverviewMock: vi.fn(),
  redirectMock: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));

vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/server/overview/workspaceOverview", () => ({
  getWorkspacesOverview: getWorkspacesOverviewMock,
}));
vi.mock("next/navigation", () => ({ redirect: redirectMock }));
// The button is a client component that needs the toast provider; its label is enough here.
vi.mock("./open-workspace-button", () => ({
  OpenWorkspaceButton: ({ name }: { name: string }) =>
    createElement("button", { type: "button" }, `Open ${name}`),
}));

import WorkspacesPage from "./page";
import type { WorkspaceOverviewEntry } from "@/server/overview/workspaceOverview";

function entry(overrides: Partial<WorkspaceOverviewEntry> = {}): WorkspaceOverviewEntry {
  return {
    workspaceId: "ws-1",
    name: "Calm Co",
    role: "owner",
    postsThisMonth: 0,
    scheduled: 0,
    waitingForApproval: 0,
    clientChangesRequested: 0,
    chooseGoogleLocation: false,
    failedLast7Days: 0,
    failedPlatforms: [],
    needsReconnect: [],
    endsSoon: [],
    ended: [],
    connected: 0,
    needsAttention: false,
    ...overrides,
  };
}

async function render(): Promise<string> {
  return renderToStaticMarkup((await WorkspacesPage()) as ReactElement);
}

beforeEach(() => {
  getWorkspaceContextMock.mockReset();
  getWorkspacesOverviewMock.mockReset();
  redirectMock.mockClear();
  getWorkspaceContextMock.mockResolvedValue({
    user: { id: "user-1" },
    workspace: { id: "ws-1" },
    role: "owner",
  });
});

describe("WorkspacesPage", () => {
  it("sends a signed-out visitor to the login page", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);

    await expect(WorkspacesPage()).rejects.toThrow("redirect:/login?callbackUrl=%2Fworkspaces");
    expect(getWorkspacesOverviewMock).not.toHaveBeenCalled();
  });

  it("loads the overview for the signed-in user only", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([entry()]);

    await render();

    expect(getWorkspacesOverviewMock).toHaveBeenCalledWith("user-1", expect.any(Date));
  });

  it("says in one line when nothing needs attention", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([entry()]);

    const html = await render();

    expect(html).toContain("Nothing needs your attention in any workspace.");
    expect(html).not.toContain("Needs attention");
  });

  // R109-G (lead's decision c): waiting Google reviews are read live from
  // Google on each dashboard, never here, so the all-clear says so.
  // R109-G fix round 1: on every list, not only under the all-clear, so a page
  // where one workspace needs attention doesn't imply the others have no reviews.
  it.each([
    ["the all-clear", false],
    ["a workspace needing attention", true],
  ])("says once that waiting Google reviews aren't counted, and where to see them, with %s", async (_case, attention) => {
    getWorkspacesOverviewMock.mockResolvedValue([entry({ needsAttention: attention }), entry({ workspaceId: "ws-2" })]);

    const html = await render();

    const line = "Waiting Google reviews aren&#x27;t counted on this page: open a workspace and see its dashboard or Reviews page.";
    expect(html.split(line)).toHaveLength(2);
  });

  // R77-U 6: "Posts this month" counts UTC months, as Reports does, and says so.
  it("says its months are counted in UTC, in Reports' words", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([entry()]);

    const html = await render();

    expect(html).toContain("Posts this month");
    expect(html).toContain("Months are counted in UTC.");
  });

  it("marks the active workspace and the ones needing attention, with their details", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([
      entry({
        workspaceId: "ws-2",
        name: "Busy Co",
        role: "member",
        waitingForApproval: 2,
        failedLast7Days: 3,
        failedPlatforms: ["x", "instagram"],
        needsReconnect: ["linkedin"],
        connected: 3,
        needsAttention: true,
      }),
      entry(),
    ]);

    const html = await render();

    expect(html).not.toContain("Nothing needs your attention");
    expect(html).toContain("Needs attention");
    expect(html).toContain("Active");
    expect(html).toContain("Member");
    expect(html).toContain("Waiting for approval");
    expect(html).toContain("Failed in the last 7 days");
    expect(html).toContain("X, Instagram");
    expect(html).toContain("Needs reconnecting");
    expect(html).toContain("LinkedIn");
    expect(html).toContain("Open Busy Co");
    expect(html.indexOf("Busy Co")).toBeLessThan(html.indexOf("Calm Co"));
  });

  it("names a client's change requests and a Google listing without a location (R5-client-journey L1)", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([
      entry({ clientChangesRequested: 2, chooseGoogleLocation: true, needsAttention: true }),
    ]);

    const html = await render();

    expect(html).not.toContain("Nothing needs your attention");
    expect(html).toContain("A client asked for changes on 2 posts. Open the workspace, then the Queue.");
    expect(html).toContain(
      "Choose the Google business location: open the workspace, then Settings, Connections.",
    );
  });

  it("says one post when a client asked for changes on one", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([entry({ clientChangesRequested: 1, needsAttention: true })]);

    expect(await render()).toContain("A client asked for changes on 1 post.");
  });
});

// R6-client-journey L4: only an owner decides approvals, so the number is red
// for an owner only (as Needs you, which gives a member no approvals row).
describe("WorkspacesPage: waiting for approval", () => {
  it("shows the number in red to an owner, plainly to a member", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([
      entry({ workspaceId: "ws-owner", name: "Owner Co", role: "owner", waitingForApproval: 3, needsAttention: true }),
      entry({ workspaceId: "ws-member", name: "Member Co", role: "member", waitingForApproval: 2 }),
    ]);

    const html = await render();

    expect(html).toMatch(/text-danger-ontint">3</);
    expect(html).not.toMatch(/text-danger-ontint">2</);
    expect(html).toMatch(/text-foreground">2</);
  });
});

// R7-pages L4 / client-journey L3: the warning window and the end, named per workspace.
describe("WorkspacesPage: connections that end", () => {
  it("names the connections that end soon and those that ended, with what to do", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([
      entry({ endsSoon: ["linkedin"], ended: ["x"], needsAttention: true }),
    ]);

    const html = await render();

    expect(html).not.toContain("Nothing needs your attention");
    expect(html).toContain("Ends soon:</span> LinkedIn. Reconnect it in Settings, Connections.");
    expect(html).toContain("Ended:</span> X. Reconnect it in Settings, Connections.");
  });

  // R8-client-journey L4 / pages L4: a member can't reconnect, and several are "them".
  it("several: them; a member is told the owner can reconnect", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([
      entry({ endsSoon: ["linkedin", "x"], needsAttention: true }),
      entry({ workspaceId: "ws-2", role: "member", endsSoon: ["linkedin"], ended: ["x", "youtube"], needsAttention: true }),
    ]);

    const html = await render();

    expect(html).toContain("Ends soon:</span> LinkedIn, X. Reconnect them in Settings, Connections.");
    expect(html).toContain("Ends soon:</span> LinkedIn. The workspace owner can reconnect it.");
    expect(html).toContain("Ended:</span> X, YouTube. The workspace owner can reconnect them.");
  });

  it("healthy: no such line", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([entry()]);
    const html = await render();
    expect(html).not.toContain("Ends soon");
    expect(html).not.toContain("Ended:");
  });
});

// R13-pages L3: the Needs reconnecting line says who fixes it, as Ended and Ends soon do.
describe("WorkspacesPage: connections that need reconnecting", () => {
  it("an owner: reconnect in Settings; a member: the owner can", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([
      entry({ needsReconnect: ["facebook_page"], needsAttention: true }),
      entry({ workspaceId: "ws-2", role: "member", needsReconnect: ["facebook_page", "x"], needsAttention: true }),
    ]);

    const html = await render();

    expect(html).toContain("Needs reconnecting:</span> Facebook Page. Reconnect it in Settings, Connections.");
    expect(html).toContain("Needs reconnecting:</span> Facebook Page, X. The workspace owner can reconnect them.");
  });
});

// R14-pages L1: Settings opens the active workspace, so on another workspace's card an
// owner is told to open that workspace first.
describe("WorkspacesPage: an owner's reconnect step on a workspace that isn't open", () => {
  it("says to open the workspace first; the active card and members keep their wording", async () => {
    getWorkspacesOverviewMock.mockResolvedValue([
      entry({ needsReconnect: ["x"], needsAttention: true }),
      entry({ workspaceId: "ws-2", name: "Other Co", needsReconnect: ["facebook_page"], endsSoon: ["linkedin", "x"], ended: ["youtube"], needsAttention: true }),
      entry({ workspaceId: "ws-3", name: "Their Co", role: "member", needsReconnect: ["pinterest"], needsAttention: true }),
    ]);

    const html = await render();

    expect(html).toContain("Needs reconnecting:</span> X. Reconnect it in Settings, Connections.");
    expect(html).toContain("Needs reconnecting:</span> Facebook Page. Open the workspace, then reconnect it in Settings, Connections.");
    expect(html).toContain("Ends soon:</span> LinkedIn, X. Open the workspace, then reconnect them in Settings, Connections.");
    expect(html).toContain("Ended:</span> YouTube. Open the workspace, then reconnect it in Settings, Connections.");
    expect(html).toContain("Needs reconnecting:</span> Pinterest. The workspace owner can reconnect it.");
  });
});
