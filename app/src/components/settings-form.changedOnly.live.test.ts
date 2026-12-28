import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R77-G: Save sends only the fields that differ from what this page last
 * loaded or saved. A tab left open since yesterday then cannot put back
 * yesterday's values of fields nobody touched in it.
 */

const toastError = vi.fn();
const toastSuccess = vi.fn();
const toastInfo = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: toastSuccess, error: toastError, info: toastInfo }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { parseSettingsInput } from "@/app/api/settings/route";
import { cleanBusinessFacts } from "@/lib/businessFacts";
import type { UserSettings } from "@/lib/userSettings";

import { SettingsForm } from "./settings-form";

const SETTINGS: UserSettings = {
  companyWebsite: "www.example.com",
  defaultHashtags: "#surf",
  notifyOnPostComplete: true,
  notifyDailyDigest: true,
  notifyNewReviews: true,
  notifyMonthlyReport: true,
  notifyMondayEmail: true,
  requireApproval: true,
  googleButtonType: "BOOK",
  googleButtonUrl: "https://example.com/book",
  businessFacts: null,
  brandVoice: "Friendly.",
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
function byId(id: string): FakeNode {
  const hit = find(container, (n) => n.attributes.id === id);
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}
/** The checkbox inside the label whose text starts with `text`. */
function checkbox(text: string): FakeNode {
  const label = find(
    container,
    (n) => n.nodeName === "LABEL" && String(n.textContent ?? "").startsWith(text),
  );
  const input = label && find(label, (n) => n.nodeName === "INPUT");
  if (!input) throw new Error(`no checkbox "${text}"`);
  return input;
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
async function tick(text: string, checked: boolean) {
  await act(async () => {
    props(checkbox(text)).onChange({ target: { checked } });
  });
}
async function save() {
  const form = find(container, (n) => n.nodeName === "FORM")!;
  await act(async () => {
    void props(form).onSubmit({ preventDefault() {} });
  });
  await settle();
}
/** The settings keys of each POST /api/settings body, without the workspace id. */
function settingsBodies(): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([url]) => url === "/api/settings")
    .map(([, init]) => {
      const { workspaceId, ...rest } = JSON.parse((init as RequestInit).body as string) as Record<string, unknown>;
      expect(workspaceId).toBe("ws-1");
      return rest;
    });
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
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/settings") {
      const body = JSON.parse(init!.body as string) as Record<string, unknown>;
      const stored: Record<string, unknown> = {};
      if ("businessFacts" in body) {
        const cleaned = cleanBusinessFacts(body.businessFacts);
        if (cleaned.ok) stored.businessFacts = cleaned.value;
      }
      if ("brandVoice" in body) stored.brandVoice = body.brandVoice;
      if ("brandVoiceExamples" in body) stored.brandVoiceExamples = body.brandVoiceExamples;
      return Response.json({ success: true, ...stored });
    }
    return Response.json({ jobs: [{ caption: "Dawn patrol was glassy today." }] });
  });
  toastError.mockReset();
  toastSuccess.mockReset();
  toastInfo.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function mount(role: "owner" | "member" = "owner") {
  await act(async () => {
    root.render(createElement(SettingsForm, { workspaceId: "ws-1", settings: SETTINGS, role }));
  });
}

describe("Settings: Save sends only what was changed", () => {
  it("one changed field: the body holds exactly that key", async () => {
    await mount();
    await type("defaultHashtags", "#surf #miami");
    await save();
    expect(settingsBodies()).toEqual([{ defaultHashtags: "#surf #miami" }]);
    expect(toastSuccess).toHaveBeenCalledWith("Settings saved successfully!");
  });

  it("two changed fields: the body holds exactly those two keys", async () => {
    await mount();
    await type("brandVoice", "Calm and short.");
    await tick("Email me the monthly report", false);
    await save();
    expect(settingsBodies()).toEqual([{ brandVoice: "Calm and short.", notifyMonthlyReport: false }]);
  });

  it("the Monday email switched off: sent alone", async () => {
    await mount();
    await tick("Email me on Mondays what last week brought", false);
    await save();
    expect(settingsBodies()).toEqual([{ notifyMondayEmail: false }]);
  });

  // 2026-12-27: the box shows the cleaned text the server stored, and that text is the new baseline.
  it("About your business: sent alone, shown as stored, and not sent again", async () => {
    await mount();
    await type("businessFacts", "We fix leaks.\n\n\nOpen Saturdays. ");
    await save();
    // With the text this page loaded, so the route never saves over someone else's.
    expect(settingsBodies()).toEqual([{ businessFacts: "We fix leaks.\n\n\nOpen Saturdays. ", baseBusinessFacts: "" }]);
    expect(props(byId("businessFacts")).value).toBe("We fix leaks.\nOpen Saturdays.");
    await save();
    expect(settingsBodies()).toHaveLength(1);
    expect(toastInfo).toHaveBeenCalledWith("Nothing to save.");
  });

  it("About your business: after a save, the text it stored is what the next save starts from", async () => {
    await mount();
    await type("businessFacts", "We fix leaks. ");
    await save();
    await type("businessFacts", "We fix leaks and drains.");
    await save();
    expect(settingsBodies()[1]).toEqual({ businessFacts: "We fix leaks and drains.", baseBusinessFacts: "We fix leaks." });
  });

  // Only the button is disabled while a save runs: what is typed meanwhile was
  // replaced by the answer, and counted as saved.
  it.each(["businessFacts", "brandVoice", "brandVoiceExamples"])("%s: text typed while a save runs stays, and is still to be saved", async (id) => {
    await mount();
    let answer!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    await type(id, "First text.");
    await save();
    await type(id, "First text. And more.");
    answer(Response.json({ success: true, [id]: "First text." }));
    await settle();
    expect(toastSuccess).toHaveBeenCalledWith("Settings saved successfully!");
    expect(props(byId(id)).value).toBe("First text. And more.");
    await save();
    expect(settingsBodies()[1]).toMatchObject({ [id]: "First text. And more." });
  });

  it("About your business over 1,000 characters is not sent, and the sentence says so", async () => {
    await mount();
    const focus = vi.fn();
    Object.assign(byId("businessFacts"), { focus });
    await type("businessFacts", "x".repeat(1_001));
    await save();
    expect(settingsBodies()).toEqual([]);
    expect(focus).toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("About your business can be up to 1,000 characters.");
  });

  it("a field changed and changed back is not sent", async () => {
    await mount();
    await tick("Require my approval", false);
    await tick("Require my approval", true);
    await type("companyWebsite", "www.other.com");
    await type("companyWebsite", "www.example.com");
    await type("defaultHashtags", "#surf #kyle");
    await save();
    expect(settingsBodies()).toEqual([{ defaultHashtags: "#surf #kyle" }]);
  });

  it("nothing changed: no request, and the page says so", async () => {
    await mount();
    await save();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith("Nothing to save.");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("after a save, a further change sends only the new one", async () => {
    await mount();
    await type("defaultHashtags", "#surf #miami");
    await save();
    await tick("Add tracking tags", true);
    await save();
    expect(settingsBodies()).toEqual([{ defaultHashtags: "#surf #miami" }, { trackWebsiteLinks: true }]);
  });

  it("after a save, saving again without a change sends nothing", async () => {
    await mount();
    await type("brandVoice", "Calm and short.");
    await save();
    await save();
    expect(settingsBodies()).toHaveLength(1);
    expect(toastInfo).toHaveBeenCalledWith("Nothing to save.");
  });

  it("a failed save keeps the baseline, so the retry sends the same keys", async () => {
    await mount();
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Couldn't save your settings." }, { status: 500 }));
    await type("defaultHashtags", "#surf #miami");
    await tick("Email me when a post finishes", false);
    await save();
    expect(toastError).toHaveBeenCalledWith("Couldn't save your settings.");
    await save();
    const bodies = settingsBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]).toEqual({ defaultHashtags: "#surf #miami", notifyOnPostComplete: false });
  });

  it("a member's save sends only the email choice they changed, which the route takes from a member", async () => {
    await mount("member");
    await tick("Email me a daily summary", false);
    await save();
    expect(settingsBodies()).toEqual([{ notifyDailyDigest: false }]);
    expect(parseSettingsInput(settingsBodies()[0])).toEqual({ ok: true, data: { notifyDailyDigest: false } });
  });

  it("a member with nothing changed sends nothing", async () => {
    await mount("member");
    await save();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith("Nothing to save.");
  });

  it('"Use my recent posts" counts as a change: the examples it filled are sent', async () => {
    await mount();
    const button = find(
      container,
      (n) => n.nodeName === "BUTTON" && String(n.textContent ?? "").includes("Use my recent posts"),
    )!;
    await act(async () => {
      void props(button).onClick();
    });
    await settle();
    await save();
    expect(settingsBodies()).toEqual([{ brandVoiceExamples: "Dawn patrol was glassy today." }]);
  });

  it("the button link alone changed: the button type goes with it, since the route checks them together", async () => {
    await mount();
    await type("googleButtonUrl", "https://example.com/lessons");
    await save();
    expect(settingsBodies()).toEqual([{ googleButtonType: "BOOK", googleButtonUrl: "https://example.com/lessons" }]);
  });

  it("YouTube visibility changed alone is the only key sent", async () => {
    await mount();
    await act(async () => {
      props(byId("youtubePrivacyDefault")).onChange({ target: { value: "unlisted" } });
    });
    await save();
    expect(settingsBodies()).toEqual([{ youtubePrivacyDefault: "unlisted" }]);
  });
});
