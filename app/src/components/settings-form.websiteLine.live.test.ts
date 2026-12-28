import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-L: Settings, "Website line": the text placed before the website at the
 * end of every post. Starts on the default wording when none is saved, says
 * how the line will look, and Save sends it trimmed or refuses it past 60
 * characters with the route's own sentence.
 */

const toastError = vi.fn();
const toastSuccess = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: toastSuccess, error: toastError, info: vi.fn() }) }));
vi.mock("@/components/ui/announcer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/announcer")>()),
  useAnnounce: () => vi.fn(),
}));
// The fake DOM has no <select> options list; the Google button field is not under test here.
vi.mock("@/components/ui/select", () => ({ Select: () => null }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { makeFocusable, type FocusDoc } from "@/lib/focusDom.testkit";
import { parseSettingsInput } from "@/app/api/settings/route";
import type { UserSettings } from "@/lib/userSettings";

import { SettingsForm } from "./settings-form";

const SETTINGS: UserSettings & { websiteLine?: string | null } = {
  companyWebsite: "www.surfco.example",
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
  websiteLine: null,
};

let root: Root;
let container: FakeNode;
let doc: FocusDoc;
const fetchMock = vi.fn();

function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode | null {
  if (test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}

function byId(id: string): FakeNode {
  const hit = find(container, (n) => n.attributes.id === id);
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}

function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> & { value?: unknown } {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown>;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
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
  doc = made.doc as unknown as FocusDoc;
  makeFocusable(doc);
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("navigator", { onLine: true });
  fetchMock.mockReset();
  toastError.mockReset();
  toastSuccess.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function mount(settings = SETTINGS) {
  await act(async () => {
    root.render(createElement(SettingsForm, { workspaceId: "ws-1", settings, role: "owner" }));
  });
}

describe("Settings: Website line", () => {
  it("starts on the default wording when none is saved and shows the line as it will appear", async () => {
    await mount();
    expect(props(byId("websiteLine")).value).toBe("For more info visit");
    expect(byId("websiteLineShown").textContent).toBe("For more info visit www.surfco.example");
  });

  it("starts on the saved text, and an empty one shows the website alone", async () => {
    await mount({ ...SETTINGS, websiteLine: "Más información en" });
    expect(props(byId("websiteLine")).value).toBe("Más información en");
    expect(byId("websiteLineShown").textContent).toBe("Más información en www.surfco.example");
    await type("websiteLine", "");
    expect(byId("websiteLineShown").textContent).toBe("www.surfco.example");
  });

  it("Save sends the text trimmed, and an emptied box as empty", async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    await mount();
    await type("websiteLine", "  Más información en  ");
    await save();
    expect(sentBody()).toEqual({ websiteLine: "Más información en", workspaceId: "ws-1" });

    fetchMock.mockClear();
    await type("websiteLine", "");
    await save();
    expect(sentBody()).toEqual({ websiteLine: "", workspaceId: "ws-1" });
  });

  it("an untouched default is not sent", async () => {
    fetchMock.mockResolvedValue(Response.json({ success: true }));
    await mount();
    await type("defaultHashtags", "#surf");
    await save();
    expect(sentBody()).not.toHaveProperty("websiteLine");
  });

  it("over 60 characters: Save sends nothing, says the route's sentence and focuses the box", async () => {
    fetchMock.mockResolvedValue(Response.json({}));
    await mount();
    const long = "a".repeat(61);
    await type("websiteLine", long);
    expect(byId("websiteLineCount").textContent).toContain("61 of 60 characters");
    await save();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(parseSettingsInput({ websiteLine: long })).toEqual({ ok: false, error: "Website line can be up to 60 characters." });
    expect(toastError).toHaveBeenCalledWith("Website line can be up to 60 characters.");
    expect(doc.activeElement).toBe(byId("websiteLine"));
  });
});
