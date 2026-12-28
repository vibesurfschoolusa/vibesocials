import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Read my website" under About your business, on the real Settings form: the
 * draft takes the box's place, nothing is saved by it, and the owner's own
 * text is never lost.
 */

const toastError = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: toastError, info: vi.fn() }) }));
vi.mock("@/components/ui/announcer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/announcer")>()),
  useAnnounce: () => vi.fn(),
}));
// The fake DOM has no <select> options list; the Google button field is not under test here.
vi.mock("@/components/ui/select", () => ({ Select: () => null }));
const leave = vi.hoisted(() => ({ warning: "" }));
vi.mock("@/hooks/useLeaveWarning", () => ({ useLeaveWarning: (kind: string) => void (leave.warning = kind) }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { makeFocusable, type FocusDoc } from "@/lib/focusDom.testkit";
import { answerLostText } from "@/lib/answerLost";
import type { UserSettings } from "@/lib/userSettings";
import { SIGNED_OUT_ERROR } from "@/lib/signedOutMessage";
import { WORKSPACE_CHANGED_CODE, WORKSPACE_CHANGED_SAVE_MESSAGE } from "@/lib/workspaceChanged";

import { SettingsForm } from "./settings-form";

const SETTINGS: UserSettings = {
  companyWebsite: "www.boise.example",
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
const DRAFT = { facts: "We fix leaks in Boise.", host: "www.boise.example", pages: 3 };
const READING = "Reading www.boise.example. This takes up to a minute.";
const DRAFTED = "Drafted from www.boise.example (3 pages). Correct anything that's wrong, then press Save settings.";

let root: Root;
let container: FakeNode;
let doc: FocusDoc;
let mounted: boolean;
const fetchMock = vi.fn();
const replaceState = vi.fn();

function all(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode[] {
  return [...(test(node) ? [node] : []), ...node.childNodes.flatMap((child) => all(child, test))];
}
const byId = (id: string) => all(container, (n) => n.attributes.id === id)[0];
const button = (label: string) => all(container, (n) => n.nodeName === "BUTTON" && String(n.textContent).trim().endsWith(label))[0] as FakeNode | undefined;
const alerts = () => all(container, (n) => n.attributes.role === "alert").map((n) => n.textContent);
const status = () => byId("readWebsiteStatus").textContent;
const props = (node: FakeNode) =>
  node[Object.keys(node).find((key) => key.startsWith("__reactProps$")) as string] as { value?: unknown } & Record<string, (arg?: unknown) => unknown>;
const box = () => props(byId("businessFacts")).value;

async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
}
async function type(id: string, value: string) {
  await act(async () => void props(byId(id)).onChange({ target: { value } }));
}
async function press(label: string) {
  const target = button(label);
  if (!target) throw new Error(`no button ${label}`);
  await act(async () => void props(target).onClick({ preventDefault() {} }));
  await settle();
}
async function save() {
  await act(async () => void props(all(container, (n) => n.nodeName === "FORM")[0]).onSubmit({ preventDefault() {} }));
  await settle();
}
/** Holds the next answer until it is given. */
function held() {
  let give!: (response: Response) => void;
  fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (give = resolve)));
  return async (response: Response) => {
    await act(async () => give(response));
    await settle();
  };
}
async function mount(settings: Partial<UserSettings> = {}, { readWebsiteOnOpen = false, strict = false, role = "owner" as "owner" | "member" } = {}) {
  const form = createElement(SettingsForm, { workspaceId: "ws-1", settings: { ...SETTINGS, ...settings }, role, readWebsiteOnOpen });
  await act(async () => root.render(strict ? createElement(StrictMode, null, form) : form));
  mounted = true;
  await settle();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  doc = made.doc as unknown as FocusDoc;
  makeFocusable(doc);
  const location = { href: "https://vibesocials.wtf/settings?read=website&x=1#about-your-business" };
  replaceState.mockReset().mockImplementation((_state: unknown, _title: string, to: string) => {
    location.href = new URL(to, location.href).href;
  });
  vi.stubGlobal("window", Object.assign(made.doc.defaultView as object, { location, history: { replaceState } }));
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("navigator", { onLine: true });
  fetchMock.mockReset();
  toastError.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});
afterEach(async () => {
  if (mounted) await act(async () => root.unmount());
  mounted = false;
  vi.unstubAllGlobals();
});

describe("Read my website", () => {
  it("says what it does, and a member has no button", async () => {
    await mount();
    expect(container.textContent).toContain("Opens your Company website above and drafts this box from it. You check it before it is saved.");
    expect(button("Read my website")).toBeTruthy();
    expect(status()).toBe("");
    await act(async () => root.unmount());
    root = createRoot(container as unknown as HTMLElement);
    await mount({}, { role: "member" });
    expect(button("Read my website")).toBeUndefined();
  });

  it("asks for the address as it stands on the page, and puts the draft in the box as an unsaved change", async () => {
    await mount();
    await type("companyWebsite", "boise.example/en");
    fetchMock.mockResolvedValue(Response.json({ ...DRAFT, host: "boise.example", pages: 1 }));
    await press("Read my website");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect([url, init.method, JSON.parse(init.body as string)]).toEqual([
      "/api/settings/read-website",
      "POST",
      { workspaceId: "ws-1", website: "boise.example/en" },
    ]);
    expect(box()).toBe("We fix leaks in Boise.");
    expect(status()).toBe("Drafted from boise.example (1 page). Correct anything that's wrong, then press Save settings.");
    expect(leave.warning).toBe("all");
    expect(button("Put my text back")).toBeUndefined();
  });

  it.each([
    ["", "Type your website in Company website above first, like www.example.com."],
    ["my shop", "That doesn't look like a website address. Use one like www.example.com."],
  ])("with %j as the address: says so, goes to that field and asks nothing", async (website, sentence) => {
    await mount({ companyWebsite: website });
    await press("Read my website");
    expect(alerts()).toEqual([sentence]);
    expect(doc.activeElement).toBe(byId("companyWebsite"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("while it reads: says so, is busy, takes no second press, and the box can be typed in", async () => {
    await mount({ businessFacts: "Old text" });
    const give = held();
    await press("Read my website");
    expect(status()).toBe(READING);
    expect(button("Read my website")?.attributes["aria-busy"]).toBe("true");
    await press("Read my website");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await type("businessFacts", "  Typed meanwhile\n");
    expect(box()).toBe("  Typed meanwhile\n");
    await give(Response.json(DRAFT));
    expect(box()).toBe("We fix leaks in Boise.");
    expect(status()).toBe(DRAFTED);
    // Exactly the text at the moment the draft came.
    await press("Put my text back");
    expect(box()).toBe("  Typed meanwhile\n");
    expect(button("Put my text back")).toBeUndefined();
    expect(status()).toBe("");
  });

  it("Put my text back goes away after a save", async () => {
    await mount({ businessFacts: "Old text" });
    fetchMock.mockResolvedValueOnce(Response.json(DRAFT));
    await press("Read my website");
    expect(button("Put my text back")).toBeTruthy();
    fetchMock.mockResolvedValueOnce(Response.json({ success: true, businessFacts: DRAFT.facts }));
    await save();
    expect(JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string)).toEqual({
      businessFacts: DRAFT.facts,
      baseBusinessFacts: "Old text",
      workspaceId: "ws-1",
    });
    expect(button("Put my text back")).toBeUndefined();
    expect(status()).toBe("");
    expect(box()).toBe(DRAFT.facts);
  });

  // Review 2026-12-28: a second press lost the owner's own text for good.
  it("a second reading still puts the owner's own text back, not the first draft", async () => {
    await mount({ businessFacts: "Old text" });
    await type("businessFacts", "My own text, not saved");
    fetchMock.mockResolvedValueOnce(Response.json(DRAFT));
    await press("Read my website");
    const give = held();
    await press("Read my website");
    expect(status()).toBe(READING);
    expect(button("Put my text back")).toBeTruthy();
    await give(Response.json({ ...DRAFT, facts: "A second draft." }));
    expect(box()).toBe("A second draft.");
    await press("Put my text back");
    expect(box()).toBe("My own text, not saved");
    expect(button("Put my text back")).toBeUndefined();
  });

  it("a second reading that fails, or a wrong address, leaves the draft and Put my text back", async () => {
    await mount({ businessFacts: "Old text" });
    fetchMock.mockResolvedValueOnce(Response.json(DRAFT));
    await press("Read my website");
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Try again in an hour." }, { status: 429 }));
    await press("Read my website");
    expect([alerts(), status(), box()]).toEqual([["Try again in an hour."], "", DRAFT.facts]);
    await type("companyWebsite", "");
    await press("Read my website");
    expect(alerts()).toEqual(["Type your website in Company website above first, like www.example.com."]);
    expect(box()).toBe(DRAFT.facts);
    await press("Put my text back");
    expect(box()).toBe("Old text");
  });

  it("a draft the owner has changed is their text from then on", async () => {
    await mount({ businessFacts: "Old text" });
    fetchMock.mockResolvedValueOnce(Response.json(DRAFT));
    await press("Read my website");
    await type("businessFacts", "We fix leaks in Boise and Meridian.");
    fetchMock.mockResolvedValueOnce(Response.json({ ...DRAFT, facts: "A second draft." }));
    await press("Read my website");
    await press("Put my text back");
    expect(box()).toBe("We fix leaks in Boise and Meridian.");
    // Second review, 2026-12-28: the text from before the first draft was lost here.
    expect(status()).toBe(DRAFTED);
    await press("Put my text back");
    expect([box(), status()]).toEqual(["Old text", ""]);
    expect(button("Put my text back")).toBeUndefined();
  });

  it("an emptied box between two readings is no text to put back", async () => {
    await mount({ businessFacts: "Old text" });
    fetchMock.mockResolvedValueOnce(Response.json(DRAFT));
    await press("Read my website");
    await type("businessFacts", " ");
    fetchMock.mockResolvedValueOnce(Response.json({ ...DRAFT, facts: "A second draft." }));
    await press("Read my website");
    await press("Put my text back");
    expect(box()).toBe("Old text");
    expect(button("Put my text back")).toBeUndefined();
  });

  it("nothing to put back over an empty box", async () => {
    await mount();
    fetchMock.mockResolvedValueOnce(Response.json(DRAFT));
    await press("Read my website");
    expect([box(), status()]).toEqual([DRAFT.facts, DRAFTED]);
    expect(button("Put my text back")).toBeUndefined();
  });

  // Review 2026-12-28: "Settings saved" over a draft that was not saved.
  it("a save sent before the draft came doesn't count as saving the draft", async () => {
    await mount({ businessFacts: "Old text" });
    await type("businessFacts", "Mine");
    const giveDraft = held();
    await press("Read my website");
    const giveSaved = held();
    await save();
    await giveDraft(Response.json(DRAFT));
    await giveSaved(Response.json({ success: true, businessFacts: "Mine" }));
    expect([box(), status(), leave.warning]).toEqual([DRAFT.facts, DRAFTED, "all"]);
    await press("Put my text back");
    expect(box()).toBe("Mine");
    expect(leave.warning).toBe("none");
  });

  it.each([
    ["a site that can't be read", 422, { error: "Couldn't open www.boise.example. Check the address, or type a few lines yourself.", code: "WEBSITE_UNREADABLE" }],
    ["a signed-out person", 401, { error: SIGNED_OUT_ERROR }],
    ["another workspace", 409, { error: WORKSPACE_CHANGED_SAVE_MESSAGE, code: WORKSPACE_CHANGED_CODE }],
    ["our own failure", 500, { error: "The AI couldn't write this. Try again, or type a few lines yourself." }],
  ])("%s: shows the route's sentence and leaves the box", async (_name, code, body) => {
    await mount({ businessFacts: "Old text" });
    fetchMock.mockResolvedValue(Response.json(body, { status: code }));
    await press("Read my website");
    expect(alerts()).toEqual([body.error]);
    expect(status()).toBe("");
    expect(box()).toBe("Old text");
    expect(button("Put my text back")).toBeUndefined();
    // The next press starts clean.
    held();
    await press("Read my website");
    expect(alerts()).toEqual([]);
  });

  it("no answer at all, and an answer nobody can read", async () => {
    await mount({ businessFacts: "Old text" });
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fetchMock.mockResolvedValueOnce(new Response("<html>504</html>", { status: 504 }));
    for (let answer = 0; answer < 2; answer += 1) {
      await press("Read my website");
      expect(alerts()).toEqual([answerLostText("the draft isn't shown", "Try again, or type a few lines yourself.")]);
    }
    for (const unreadable of [Response.json({}), Response.json({ facts: 7 })]) {
      fetchMock.mockResolvedValueOnce(unreadable);
      await press("Read my website");
      expect(alerts()).toEqual(["The AI couldn't write this. Try again, or type a few lines yourself."]);
    }
    expect(box()).toBe("Old text");
  });

  it("an answer after the page is gone changes nothing", async () => {
    await mount();
    const give = held();
    await press("Read my website");
    await act(async () => root.unmount());
    mounted = false;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await give(Response.json(DRAFT));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});

describe("Settings opened from Get started", () => {
  it.each([false, true])("reads once on its own and takes `read` out of the address (strict mode: %s)", async (strict) => {
    fetchMock.mockImplementation(async () => Response.json(DRAFT));
    await mount({}, { readWebsiteOnOpen: true, strict });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(box()).toBe(DRAFT.facts);
    expect(status()).toBe(DRAFTED);
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/settings?x=1#about-your-business");
  });

  it("does not read again when the page is shown again without `read` in the address", async () => {
    (window as unknown as { location: { href: string } }).location.href = "https://vibesocials.wtf/settings";
    await mount({}, { readWebsiteOnOpen: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not read on its own otherwise", async () => {
    await mount();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
  });
});
