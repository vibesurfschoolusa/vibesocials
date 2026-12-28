import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 2026-11-30: Settings saves the owner's "YouTube visibility for new posts"
 * with the form; a member's save never sends it (the route 403s a member's
 * body that mentions it).
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { parseSettingsInput } from "@/app/api/settings/route";
import type { UserSettings } from "@/lib/userSettings";

import { SettingsForm } from "./settings-form";

const SETTINGS: UserSettings = {
  companyWebsite: null,
  defaultHashtags: null,
  notifyOnPostComplete: true,
  notifyDailyDigest: true,
  notifyNewReviews: true,
  notifyMonthlyReport: true,
  notifyMondayEmail: true,
  requireApproval: false,
  googleButtonType: null,
  googleButtonUrl: null,
  businessFacts: null,
  brandVoice: null,
  brandVoiceExamples: null,
  trackWebsiteLinks: false,
};

let root: Root;
let container: FakeNode;
const fetchMock = vi.fn();

function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode | null {
  if (test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}
function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}
const selectNode = () => find(container, (n) => n.attributes.id === "youtubePrivacyDefault");

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}
async function mount(role: "owner" | "member", youtubePrivacyDefault: string | null) {
  await act(async () => {
    root.render(
      createElement(SettingsForm, { workspaceId: "ws-1", settings: { ...SETTINGS, youtubePrivacyDefault }, role }),
    );
  });
}
async function save() {
  const form = find(container, (n) => n.nodeName === "FORM")!;
  await act(async () => {
    void props(form).onSubmit({ preventDefault() {} });
  });
  await settle();
}
function sentBody(): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("navigator", { onLine: true });
  // The fake DOM has no <select> options list; React reads it when one mounts.
  const createNode = made.doc.createElement as (tag: string) => FakeNode;
  Object.assign(made.doc, {
    createElement: (tag: string) => Object.assign(createNode(tag), tag === "select" ? { options: [] } : {}),
  });
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(Response.json({ success: true }));
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Settings: saving YouTube visibility for new posts", () => {
  it("an owner's save sends the chosen value, which the route accepts", async () => {
    await mount("owner", null);
    await act(async () => {
      props(selectNode()!).onChange({ target: { value: "unlisted" } });
    });
    await save();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBody().youtubePrivacyDefault).toBe("unlisted");
    expect(parseSettingsInput(sentBody())).toMatchObject({ ok: true, data: { youtubePrivacyDefault: "unlisted" } });
  });

  // R77-G: Save sends only changed fields, so an untouched select is not sent
  // and the stored value (null reads as Public) stays as it is.
  it("an owner who doesn't touch it never sends it", async () => {
    await mount("owner", null);
    expect(props(selectNode()!).value).toBe("public");
    await act(async () => {
      props(find(container, (n) => n.attributes.id === "defaultHashtags")!).onChange({ target: { value: "#surf" } });
    });
    await save();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBody()).not.toHaveProperty("youtubePrivacyDefault");
  });

  it("a member sees no select, and their save doesn't send the key", async () => {
    await mount("member", "private");
    expect(selectNode()).toBeNull();
    // R77-G: a save with nothing changed sends nothing, so change an email choice.
    const emailLabel = find(
      container,
      (n) => n.nodeName === "LABEL" && String(n.textContent ?? "").startsWith("Email me when a post finishes"),
    )!;
    const emailBox = find(emailLabel, (n) => n.nodeName === "INPUT")!;
    await act(async () => {
      props(emailBox).onChange({ target: { checked: false } });
    });
    await save();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBody()).not.toHaveProperty("youtubePrivacyDefault");
  });
});
