import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The page mounted for real on the fake DOM: what each press sends, shows and leaves. */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => toast }));

import { html, makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { reviewAskMessage, reviewReminderMessage, smsHref, whatsappHref, type ReviewAskView } from "@/lib/reviewAsk";
import { WORKSPACE_CHANGED_CODE } from "@/lib/workspaceChanged";

import { AskView } from "./ask-view";

const LINK = "https://g.page/r/abc/review";
const NOW = Date.now();
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW - days * DAY).toISOString();
const ask = (id: string, firstName: string, days: number, over: Partial<ReviewAskView> = {}): ReviewAskView => ({
  id,
  firstName,
  askedAt: at(days),
  remindedAt: null,
  closedAt: null,
  ...over,
});
type Props = Parameters<typeof AskView>[0];
let visit = 0;
const props = (over: Partial<Props> = {}): Props => ({
  workspaceId: "ws-1",
  isMember: false,
  businessName: "Vibe Surf School",
  asks: [],
  askedLast30Days: (over.asks ?? []).length,
  // Each test is a page of its own (askListFor keeps the list of the page last shown).
  loadedAt: new Date(NOW + visit++).toISOString(),
  ...over,
});

let root: Root;
let container: FakeNode;
let doc: Record<string, unknown>;
let focused: FakeNode | null;
let linkAnswer: () => Response;
let countAnswer: () => Response;
let writeAnswer: (url: string, init: RequestInit) => Response;
let writes: { url: string; method: string; body: Record<string, unknown> }[];
let copied: string[];

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url.startsWith("/api/reviews/link")) return linkAnswer();
  if (url.startsWith("/api/reviews/new-count")) return countAnswer();
  writes.push({ url, method: String(init?.method), body: JSON.parse(String(init?.body)) });
  return writeAnswer(url, init as RequestInit);
});

const text = () => container.textContent as string;
function findAll(test: (node: FakeNode) => boolean, node: FakeNode = container, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) findAll(test, child, hits);
  return hits;
}
const reactProps = (node: FakeNode) =>
  node[Object.keys(node).find((key) => key.startsWith("__reactProps$")) as string] as Record<string, (event?: unknown) => unknown>;
const control = (name: string) =>
  findAll((node) => ["A", "BUTTON"].includes(node.nodeName) && node.textContent === name)[0];

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}
async function show(over: Partial<Props> = {}) {
  await act(async () => root.render(createElement(AskView, props(over))));
  await settle();
}
async function type(value: string) {
  const input = findAll((node) => node.nodeName === "INPUT")[0];
  await act(async () => void reactProps(input).onChange({ target: { value }, currentTarget: { value } }));
}
let clock = 0;
/** `after`: milliseconds since the press before it. Gives back the event, for whether the link was followed. */
async function press(name: string, after = 1_000) {
  const node = control(name);
  if (!node) throw new Error(`no control named ${name} in ${html(container)}`);
  const event = { timeStamp: (clock += after), preventDefault: vi.fn() };
  await act(async () => void reactProps(node).onClick(event));
  await settle();
  return event;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  doc = made.doc;
  focused = null;
  const createElementOf = doc.createElement as (tag: string) => FakeNode;
  doc.createElement = (tag: string) => {
    const node = createElementOf(tag);
    node.focus = () => {
      focused = node;
    };
    return node;
  };
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", doc);
  writes = [];
  copied = [];
  linkAnswer = () => Response.json({ url: LINK });
  countAnswer = () => Response.json({ state: "read", count: 5, atLeast: false });
  let saved = 0;
  writeAnswer = (_url, init) => {
    const body = JSON.parse(String(init.body));
    return Response.json({ ask: ask(`saved-${++saved}`, body.firstName ?? "Maria", 0) }, { status: 201 });
  };
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("navigator", { clipboard: { writeText: async (value: string) => void copied.push(value) } });
  toast.success.mockReset();
  toast.error.mockReset();
  root = createRoot(container as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const messageTo = (firstName: string) => reviewAskMessage({ firstName, businessName: "Vibe Surf School", link: LINK });

describe("the form", () => {
  it("is there to type in before the link has loaded", () => {
    const first = renderToStaticMarkup(createElement(AskView, props()));
    expect(first).toMatch(/<h1[^>]*>Ask for a review<\/h1>/);
    expect(first).toMatch(/<label[^>]*>First name<\/label>/);
    expect(first).toMatch(/<input/);
    expect(first).not.toContain("sms:");
  });

  it("has real links only once a name is typed, and says nothing about an empty box", async () => {
    await show();
    for (const name of ["Text message", "WhatsApp", "Copy message"]) expect(control(name).attributes).toHaveProperty("disabled");
    expect(text()).not.toContain("Type a first name.");
    expect(text()).toContain("Your own Messages or WhatsApp opens with the message ready. You choose the customer and press send.");
    await type("Zoë O'Neil & Co #1 🏄‍♀️");
    const message = messageTo("Zoë O'Neil & Co #1 🏄‍♀️");
    expect(control("Text message").attributes.href).toBe(smsHref(message, LINK));
    const whatsapp = control("WhatsApp (opens in a new tab)");
    expect(whatsapp.attributes).toMatchObject({ href: whatsappHref(message), target: "_blank" });
    expect(text()).toContain(message);
  });

  it("says why a phone number is refused, and offers no link", async () => {
    await show();
    await type("555 0199 12");
    expect(text()).toContain("Type only a first name. Phone numbers and email addresses aren't kept.");
    expect(control("Text message").nodeName).toBe("BUTTON");
  });

  it("a workspace still named by sign-up says choosing us", async () => {
    await show({ businessName: null });
    await type("Maria");
    expect(text()).toContain("Hi Maria, thank you for choosing us!");
  });
});

describe("pressing Text message", () => {
  it("saves at once, keeps the link while the browser follows it, then empties the box and lists the name", async () => {
    await show();
    await type("Maria");
    const link = control("Text message");
    const event = { preventDefault: vi.fn() };
    act(() => void reactProps(link).onClick(event));
    expect(writes).toEqual([{ url: "/api/reviews/ask", method: "POST", body: { workspaceId: "ws-1", firstName: "Maria" } }]);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(control("Text message").attributes.href).toBe(smsHref(messageTo("Maria"), LINK));
    await settle();
    expect(control("Text message").nodeName).toBe("BUTTON");
    expect(text()).toContain("You asked 1 person in the last 30 days.");
    expect(control(`Remove Maria`)).toBeDefined();
    // The pressed link is gone: a keyboard user goes on from the heading, not the top of the document.
    expect(focused?.nodeName).toBe("H1");
  });

  it("two customers in a row are two names", async () => {
    await show();
    await type("Maria");
    await press("Text message");
    await settle();
    await type("Ben");
    await press("WhatsApp (opens in a new tab)");
    await settle();
    expect(writes.map((write) => write.body.firstName)).toEqual(["Maria", "Ben"]);
    expect(control("Remove Maria")).toBeDefined();
    expect(control("Remove Ben")).toBeDefined();
    expect(text()).toContain("You asked 2 people in the last 30 days.");
  });

  it("a refused save says the message isn't affected", async () => {
    writeAnswer = () => Response.json({ error: "Too many tries." }, { status: 429 });
    await show();
    await type("Maria");
    await press("Text message");
    await settle();
    expect(text()).toContain("The message isn't affected, but Maria couldn't be added to your list.");
    expect(control("Remove Maria")).toBeUndefined();
  });

  it("a workspace switched in another tab shows the shared notice with one Reload", async () => {
    writeAnswer = () => Response.json({ error: "x", code: WORKSPACE_CHANGED_CODE }, { status: 409 });
    await show();
    await type("Maria");
    await press("Text message");
    await settle();
    expect(text()).toContain("This page was opened for another workspace.");
    expect(findAll((node) => node.nodeName === "BUTTON" && node.textContent === "Reload")).toHaveLength(1);
    expect(findAll((node) => node.nodeName === "INPUT")).toHaveLength(0);
  });
});

describe("Copy message", () => {
  it("copies the message and lists the name", async () => {
    await show();
    await type("Maria");
    await press("Copy message");
    await settle();
    expect(copied).toEqual([messageTo("Maria")]);
    expect(writes).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith("Message copied.");
  });

  it("a browser that can't copy says so, and nobody is listed as asked", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => Promise.reject(new Error("no")) } });
    await show();
    await type("Maria");
    await press("Copy message");
    await settle();
    expect(toast.error).toHaveBeenCalledWith("Couldn't copy the message. Select it and copy it yourself.");
    expect(writes).toHaveLength(0);
    expect(control("Copy message").attributes).not.toHaveProperty("disabled");
  });
});

describe("Remind once", () => {
  it("isn't there while nobody is due", async () => {
    await show({ asks: [ask("a", "Maria", 1), ask("b", "Ben", 31), ask("c", "Cat", 5, { remindedAt: at(1) }), ask("d", "Dan", 5, { closedAt: at(1) })] });
    expect(text()).not.toContain("Remind once");
    expect(text()).toContain("reminded");
    expect(text()).toContain("no need");
  });

  it("offers the reminder in both apps, and a press marks it", async () => {
    writeAnswer = () => Response.json({ ask: ask("a", "Maria", 4.5, { remindedAt: at(0) }) });
    await show({ asks: [ask("a", "Maria", 4.5)] });
    expect(text()).toContain("Remind once");
    expect(text()).toContain("asked 4 days ago");
    const reminder = reviewReminderMessage({ firstName: "Maria", businessName: "Vibe Surf School", link: LINK });
    expect(control("Text message to Maria").attributes.href).toBe(smsHref(reminder, LINK));
    expect(control("WhatsApp to Maria (opens in a new tab)").attributes.href).toBe(whatsappHref(reminder));
    await press("Text message to Maria");
    await settle();
    expect(writes).toEqual([{ url: "/api/reviews/ask/a", method: "PATCH", body: { workspaceId: "ws-1", action: "reminded" } }]);
    expect(text()).not.toContain("Remind once");
  });

  // Error reports record a pressed control's attributes, never its text. The
  // message links and the box hold the name because they must.
  it("no label or other attribute holds a customer's name", async () => {
    await show({ asks: [ask("a", "Maria", 4), ask("b", "Ben", 1)] });
    const named = findAll((node) =>
      Object.entries(node.attributes ?? {}).some(([key, value]) => key !== "href" && /Maria|Ben/.test(String(value))),
    );
    expect(named).toEqual([]);
    expect(control("Remove Maria").attributes).not.toHaveProperty("aria-label");
  });

  it("No need closes it", async () => {
    writeAnswer = () => Response.json({ ask: ask("a", "Maria", 4, { closedAt: at(0) }) });
    await show({ asks: [ask("a", "Maria", 4)] });
    await press("No need to remind Maria");
    await settle();
    expect(writes[0].body.action).toBe("closed");
    expect(text()).not.toContain("Remind once");
  });
});

// Second review, 2026-12-28: the pressed row goes at once and the next customer's takes its place under the finger.
describe("a double press", () => {
  const three = () => [ask("a", "Maria", 4), ask("b", "Ben", 5), ask("c", "Cat", 6)];

  it("on Remove takes one customer off", async () => {
    writeAnswer = () => Response.json({ ok: true });
    await show({ asks: three() });
    await press("Remove Maria");
    await press("Remove Ben", 200);
    await press("Remove Ben", 200);
    expect(writes.map((write) => write.url)).toEqual(["/api/reviews/ask/a"]);
    expect(control("Remove Ben")).toBeDefined();
    await press("Remove Ben");
    expect(writes.map((write) => write.url)).toEqual(["/api/reviews/ask/a", "/api/reviews/ask/b"]);
  });

  it.each([
    ["Text message to Maria", "Text message to Ben"],
    ["WhatsApp to Maria (opens in a new tab)", "WhatsApp to Ben (opens in a new tab)"],
    ["No need to remind Maria", "No need to remind Ben"],
    ["No need to remind Maria", "Remove Ben"],
  ])("on %s changes nothing for the next customer: %s", async (first, second) => {
    writeAnswer = (url) => Response.json({ ask: ask(url.slice(-1), "Maria", 4, { remindedAt: at(0) }) });
    await show({ asks: three() });
    expect((await press(first)).preventDefault).not.toHaveBeenCalled();
    // Followed, the link would open Ben's message.
    expect((await press(second, 450)).preventDefault).toHaveBeenCalledOnce();
    expect(writes.map((write) => write.url)).toEqual(["/api/reviews/ask/a"]);
    expect(control("Text message to Ben")).toBeDefined();
  });
});

describe("the count", () => {
  it("shows both numbers and says what can't be known", async () => {
    await show({ askedLast30Days: 14 });
    expect(text()).toContain("You asked 14 people in the last 30 days.");
    expect(text()).toContain("5 new Google reviews in the same 30 days.");
    expect(text()).toContain("Vibe Socials can't tell who wrote them.");
  });

  it.each([
    ["Google can't be read", () => Response.json({ state: "problem", problem: "try-later" })],
    ["our own route fails", () => new Response("", { status: 500 })],
  ])("%s: says so and shows no number", async (_label, answer) => {
    countAnswer = answer;
    await show();
    expect(text()).toContain("Couldn't count your new Google reviews just now.");
    expect(text()).not.toContain("who wrote them");
    expect(text()).not.toContain("No new Google reviews");
  });

  it("says nothing of Google without a listing", async () => {
    countAnswer = () => Response.json({ state: "none" });
    await show();
    expect(text()).not.toContain("new Google review");
  });
});

describe("without a link", () => {
  beforeEach(() => {
    linkAnswer = () => Response.json({ url: null, reason: "Google didn't accept the connection.", signIn: true });
  });

  it("the reason takes the form's place, an owner can sign in again, and the lists stay", async () => {
    await show({ asks: [ask("a", "Maria", 4)] });
    expect(text()).toContain("Google didn't accept the connection.");
    expect(findAll((node) => node.nodeName === "INPUT")).toHaveLength(0);
    expect(findAll((node) => node.attributes.href === "/api/auth/google_business_profile/start?workspaceId=ws-1")).toHaveLength(1);
    // No link means no message, but the name can still be closed or removed.
    expect(control("Text message to Maria")).toBeUndefined();
    expect(control("No need to remind Maria")).toBeDefined();
    expect(control("Remove Maria")).toBeDefined();
  });

  it("a member gets the reason without the owner's step", async () => {
    await show({ isMember: true });
    expect(text()).toContain("Google didn't accept the connection.");
    expect(text()).not.toContain("Sign in to Google again");
  });
});

it("says Google's rules", async () => {
  await show();
  expect(text()).toContain("Google's rules: ask everyone the same way, happy or not, and never offer anything for a review.");
});
