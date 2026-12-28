import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R100-P: every Settings save ends in router.refresh(), and after a release
 * Next turns that refresh into a full page load. Settings had no leave guard,
 * so unsaved typing in its other forms and a just-shown invite link went
 * without a word. Each form now holds the guard (lib/leaveWarning.ts) while it
 * has unsaved changes, or while a new invite link is on the page.
 */

const { guards } = vi.hoisted(() => ({ guards: new Set<{ level: string; message: string }>() }));

// The hook's real effect, recorded: a guard is up while its level isn't "none".
vi.mock("@/hooks/useLeaveWarning", async () => {
  const { useEffect } = await import("react");
  return {
    useLeaveWarning: (level: string | boolean, message: string) => {
      const shown = level === true ? "all" : level === false ? "none" : level;
      useEffect(() => {
        if (shown === "none") return;
        const guard = { level: shown, message };
        guards.add(guard);
        return () => {
          guards.delete(guard);
        };
      }, [shown, message]);
    },
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  return { ...actual, ConfirmDialog: () => null };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "u-ana" } } }), signOut: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { SETTINGS_INVITE_LEAVE_MESSAGE, SETTINGS_LEAVE_MESSAGE } from "@/lib/leaveWarning";
import type { UserSettings } from "@/lib/userSettings";

import { GoogleBusinessLocationForm } from "./google-business-location-form";
import { PostingSlotsForm } from "./posting-slots-form";
import { SettingsForm } from "./settings-form";
import { TeamSection } from "./team-section";

const SETTINGS: UserSettings = {
  companyWebsite: "www.example.com",
  defaultHashtags: "#surf",
  notifyOnPostComplete: true,
  notifyDailyDigest: true,
  notifyNewReviews: true,
  notifyMonthlyReport: true,
  notifyMondayEmail: true,
  requireApproval: true,
  googleButtonType: "",
  googleButtonUrl: null,
  businessFacts: null,
  brandVoice: null,
  brandVoiceExamples: null,
  trackWebsiteLinks: false,
};

const LISTING = {
  locations: [
    { resourceName: "accounts/1/locations/2", title: "Main", storeCode: null, address: null, accountName: null },
    { resourceName: "accounts/1/locations/3", title: "Pier", storeCode: null, address: null, accountName: null },
  ],
};

let root: Root;
let container: FakeNode;
const clipboardWrite = vi.fn<(text: string) => Promise<void>>(async () => {});

function all(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) all(child, test, hits);
  return hits;
}
function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}
function byId(id: string): FakeNode {
  const hit = all(container, (n) => n.attributes.id === id)[0];
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}
function button(text: string): FakeNode {
  const hit = all(container, (n) => n.nodeName === "BUTTON" && String(n.textContent).trim() === text)[0];
  if (!hit) throw new Error(`no button "${text}"`);
  return hit;
}
async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
async function type(id: string, value: string) {
  await act(async () => {
    props(byId(id)).onChange({ target: { value } });
  });
}
async function press(node: FakeNode) {
  await act(async () => {
    void props(node).onClick({ currentTarget: node, preventDefault() {} });
  });
  await settle();
}
async function submit() {
  const form = all(container, (n) => n.nodeName === "FORM")[0];
  await act(async () => {
    void props(form).onSubmit({ preventDefault() {} });
  });
  await settle();
}
async function mount(element: ReturnType<typeof createElement>) {
  await act(async () => {
    root.render(element);
  });
  await settle();
}
const guardLevels = () => [...guards].map((guard) => guard.level);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  // The fake page has no <select> options; React reads them when a select mounts.
  const fakeDoc = made.doc as unknown as { createElement: (tag: string) => FakeNode };
  const create = fakeDoc.createElement.bind(fakeDoc);
  fakeDoc.createElement = (tag: string) => {
    const node = create(tag);
    if (tag.toLowerCase() === "select") (node as unknown as { options: unknown[] }).options = [];
    return node;
  };
  const frames = {
    requestAnimationFrame: (step: () => void) => setTimeout(step, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    // A rename tells the account menu; nothing listens here.
    dispatchEvent: () => true,
  };
  Object.assign(made.doc.defaultView as object, frames);
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("navigator", { onLine: true, clipboard: { writeText: clipboardWrite } });
  vi.stubGlobal("requestAnimationFrame", frames.requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", frames.cancelAnimationFrame);
  guards.clear();
  clipboardWrite.mockReset();
  clipboardWrite.mockImplementation(async () => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/settings") {
        const body = JSON.parse(init!.body ?? "{}") as Record<string, unknown>;
        return Response.json({ success: true, ...("postingSlots" in body ? { postingSlots: body.postingSlots } : {}) });
      }
      if (url.startsWith("/api/workspaces/invites") && method === "POST") {
        return Response.json({ url: "https://vibesocials.wtf/join/abc", expiresAt: "2026-12-12T00:00:00.000Z", id: "inv-1" });
      }
      if (url.startsWith("/api/workspaces/invites")) return Response.json({ invite: null });
      if (url.startsWith("/api/workspaces/active")) return Response.json({ name: "Surf Club" });
      if (url.startsWith("/api/workspaces/members")) return Response.json({ members: [] });
      if (url.includes("/watched-locations")) return Response.json({ watchedLocations: null });
      if (url.includes("/location") && method === "POST") return Response.json({ connection: { metadata: { locationTitle: "Main" } } });
      if (url.includes("/locations")) return Response.json(LISTING);
      return Response.json({});
    }),
  );
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Settings: the leave guard follows unsaved changes", () => {
  it("SettingsForm: nothing typed, no guard; a field typed, the guard is up; saved, it comes down", async () => {
    await mount(createElement(SettingsForm, { workspaceId: "ws-1", settings: SETTINGS, role: "owner" }));
    expect(guardLevels()).toEqual([]);
    await type("defaultHashtags", "#surf #kyle");
    expect(guardLevels()).toEqual(["all"]);
    expect([...guards][0].message).toBe(SETTINGS_LEAVE_MESSAGE);
    await submit();
    expect(guardLevels()).toEqual([]);
  }, 5_000);

  it("SettingsForm: typed back to what was saved, the guard comes down", async () => {
    await mount(createElement(SettingsForm, { workspaceId: "ws-1", settings: SETTINGS, role: "owner" }));
    await type("companyWebsite", "www.example.org");
    expect(guardLevels()).toEqual(["all"]);
    await type("companyWebsite", "www.example.com");
    expect(guardLevels()).toEqual([]);
  }, 5_000);

  it("PostingSlotsForm: a time added, the guard is up; saved, it comes down", async () => {
    await mount(createElement(PostingSlotsForm, { workspaceId: "ws-1", role: "owner", slots: [] }));
    expect(guardLevels()).toEqual([]);
    await press(button("Add a time"));
    expect(guardLevels()).toEqual(["all"]);
    await press(button("Save"));
    expect(guardLevels()).toEqual([]);
  }, 5_000);

  it("Team: a new name typed, the guard is up; saved, it comes down", async () => {
    await mount(createElement(TeamSection, { workspaceId: "ws-1", role: "owner", workspaceName: "Surf Co" }));
    expect(guardLevels()).toEqual([]);
    await type("workspace-name", "Surf Club");
    expect(guardLevels()).toEqual(["all"]);
    await press(button("Save"));
    expect(guardLevels()).toEqual([]);
  }, 5_000);

  it("Team: a new invite link shown, the guard is up and names the link; copied, it comes down", async () => {
    await mount(createElement(TeamSection, { workspaceId: "ws-1", role: "owner", workspaceName: "Surf Co" }));
    await press(button("Create invite link"));
    expect(String(container.textContent)).toContain("Copy link");
    expect(guardLevels()).toEqual(["all"]);
    expect([...guards][0].message).toBe(SETTINGS_INVITE_LEAVE_MESSAGE);
    await press(button("Copy link"));
    expect(clipboardWrite).toHaveBeenCalledWith("https://vibesocials.wtf/join/abc");
    expect(guardLevels()).toEqual([]);
  }, 5_000);

  it("Team: a copy that fails keeps the link's guard up", async () => {
    clipboardWrite.mockImplementation(async () => {
      throw new Error("denied");
    });
    await mount(createElement(TeamSection, { workspaceId: "ws-1", role: "owner", workspaceName: "Surf Co" }));
    await press(button("Create invite link"));
    await press(button("Copy link"));
    expect(guardLevels()).toEqual(["all"]);
    expect([...guards][0].message).toBe(SETTINGS_INVITE_LEAVE_MESSAGE);
  }, 5_000);

  it("Team: only a name typed, the plain Settings question", async () => {
    await mount(createElement(TeamSection, { workspaceId: "ws-1", role: "owner", workspaceName: "Surf Co" }));
    await type("workspace-name", "Surf Club");
    expect([...guards][0].message).toBe(SETTINGS_LEAVE_MESSAGE);
  }, 5_000);

  it("Google location: a name typed in Advanced, the guard is up; saved, it comes down", async () => {
    await mount(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1", initialLocationName: null, initialLocationTitle: null }));
    expect(guardLevels()).toEqual([]);
    await type("gbp-location", "accounts/1/locations/2");
    expect(guardLevels()).toEqual(["all"]);
    await submit();
    expect(guardLevels()).toEqual([]);
  }, 5_000);

  it("Google location: a location chosen in the list but not saved, the guard is up", async () => {
    await mount(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1", initialLocationName: null, initialLocationTitle: null }));
    await press(button("Fetch locations from Google"));
    await act(async () => {
      props(byId("gbp-location-select")).onChange({ target: { value: "accounts/1/locations/3" } });
    });
    expect(guardLevels()).toEqual(["all"]);
  }, 5_000);

  it("Watch reviews at: a box unticked, the guard is up", async () => {
    await mount(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1", initialLocationName: null, initialLocationTitle: null }));
    await press(button("Fetch locations from Google"));
    const box = all(container, (n) => n.nodeName === "INPUT" && (n.attributes?.type === "checkbox" || n.type === "checkbox"))[0];
    expect(box).toBeDefined();
    await act(async () => {
      props(box).onChange({ target: { checked: false } });
    });
    expect(guardLevels()).toEqual(["all"]);
  }, 5_000);
});

// R100-P: Settings' own full loads after a change already made go unasked
// (lib/leaveWarning.ts dropLeaveGuards): every afterWorkspaceChange in its forms.
describe("Settings: a full load after a change already made drops the guards first", () => {
  it.each(["team-section.tsx", "account-section.tsx"])("%s", async (file) => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(__dirname, file), "utf8");
    const lines = source.split("\n");
    const calls = lines
      .map((line, at) => ({ line, at }))
      .filter(({ line }) => /afterWorkspaceChange\(/.test(line) && !/^import|function /.test(line.trim()));
    expect(calls.length).toBeGreaterThan(0);
    // The line before each call drops the guards.
    for (const { at } of calls) expect(lines[at - 1]).toMatch(/dropLeaveGuards\(\);/);
  });
});
