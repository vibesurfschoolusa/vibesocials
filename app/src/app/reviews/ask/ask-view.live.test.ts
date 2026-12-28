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
const BEACH = "accounts/1/locations/1";
const HARBOUR = "accounts/1/locations/2";
const HILL = "accounts/1/locations/3";
const TITLES: Record<string, string> = { [BEACH]: "Surf Beach", [HARBOUR]: "Surf Harbour", [HILL]: "Surf Hill" };
const linkOf = (location: string) => (location === BEACH ? LINK : `https://g.page/r/${location.slice(-1)}/review`);
const listed = (...names: string[]) =>
  Response.json({ connected: true, locations: names.map((name) => ({ name, locationName: TITLES[name], title: TITLES[name] })) });
const NOW = Date.now();
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW - days * DAY).toISOString();
const ask = (id: string, firstName: string, days: number, over: Partial<ReviewAskView> = {}): ReviewAskView => ({
  id,
  firstName,
  askedAt: at(days),
  remindedAt: null,
  closedAt: null,
  locationName: null,
  ...over,
});
type Props = Parameters<typeof AskView>[0];
let visit = 0;
const props = (over: Partial<Props> = {}): Props => ({
  workspaceId: "ws-1",
  isMember: false,
  businessName: "Vibe Surf School",
  savedLocation: { id: BEACH, title: "Surf Beach" },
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
/** `location`: the one asked for, or null while none is saved. */
let linkAnswer: (location: string | null) => Response | Promise<Response>;
let locationsAnswer: () => Response | Promise<Response>;
let linkAsked: (string | null)[];
/** What this browser keeps; `blocked` as in a private window. */
let kept: Map<string, string>;
let blocked: boolean;
let countAnswer: () => Response;
let writeAnswer: (url: string, init: RequestInit) => Response;
let writes: { url: string; method: string; body: Record<string, unknown> }[];
let copied: string[];

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const query = new URL(url, "http://localhost").searchParams;
  if (url.startsWith("/api/reviews/link")) {
    expect(query.get("workspaceId")).toBe("ws-1");
    linkAsked.push(query.get("location"));
    return linkAnswer(query.get("location"));
  }
  if (url.startsWith("/api/reviews/locations")) {
    expect(query.get("workspaceId")).toBe("ws-1");
    return locationsAnswer();
  }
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
    if (tag === "select") Object.defineProperty(node, "options", { get: () => findAll((child) => child.nodeName === "OPTION", node) });
    return node;
  };
  kept = new Map();
  blocked = false;
  const guarded = <T,>(access: () => T) => {
    if (blocked) throw new Error("SecurityError");
    return access();
  };
  const localStorage = {
    getItem: (key: string) => guarded(() => kept.get(key) ?? null),
    setItem: (key: string, value: string) => guarded(() => void kept.set(key, value)),
    removeItem: (key: string) => guarded(() => void kept.delete(key)),
  };
  vi.stubGlobal("window", Object.assign(made.doc.defaultView as object, { localStorage }));
  vi.stubGlobal("document", doc);
  writes = [];
  copied = [];
  linkAsked = [];
  linkAnswer = (location) =>
    location === null
      ? Response.json({ url: null, reason: "Choose your Maps location in Settings." })
      : Response.json({ url: linkOf(location), location: TITLES[location], locationId: location });
  locationsAnswer = () => listed(BEACH);
  countAnswer = () => Response.json({ state: "read", count: 5, atLeast: false });
  let saved = 0;
  writeAnswer = (_url, init) => {
    const body = JSON.parse(String(init.body));
    return Response.json({ ask: ask(`saved-${++saved}`, body.firstName ?? "Maria", 0, { locationName: body.locationName ?? null }) }, { status: 201 });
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

  it("a workspace still named by sign-up, at a listing without a name, says choosing us", async () => {
    linkAnswer = () => Response.json({ url: LINK, locationId: BEACH });
    locationsAnswer = () => Response.json({ connected: true, locations: [{ name: BEACH, locationName: "Unknown Location", title: "Unknown Location" }] });
    await show({ businessName: null, savedLocation: { id: BEACH, title: null } });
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
    expect(writes).toEqual([{ url: "/api/reviews/ask", method: "POST", body: { workspaceId: "ws-1", firstName: "Maria", locationName: BEACH } }]);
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

describe("several locations", () => {
  const KEY = "reviews.askLocation.ws-1";
  const ONLY = "reviews.askOnlyLocation.ws-1";
  const never = () => new Promise<Response>(() => {});
  const partial = (notice: string | null, ...names: string[]) =>
    Response.json({ connected: true, complete: false, ...(notice ? { notice } : {}), locations: names.map((name) => ({ name, title: TITLES[name] })) });
  const again = async (over: Partial<Props> = {}) => {
    await act(async () => root.unmount());
    root = createRoot(container as unknown as HTMLElement);
    await show(over);
  };
  const selects = () => findAll((node) => node.nodeName === "SELECT");
  const options = () => findAll((node) => node.nodeName === "OPTION").map((node) => node.textContent);
  const chosen = () => reactProps(selects()[0]).value as unknown as string;
  const choose = async (value: string) => {
    await act(async () => void reactProps(selects()[0]).onChange({ target: { value }, currentTarget: { value } }));
    await settle();
  };
  const smsOf = (name: string) => decodeURIComponent(control(name).attributes.href);
  const ready = () => control("Text message").nodeName === "A";
  const signInLinks = () => findAll((node) => String(node.attributes.href ?? "").includes("/start?workspaceId=ws-1"));
  /** An answer the test gives later. */
  const later = () => {
    let give: (response: Response) => void = () => {};
    const promise = new Promise<Response>((resolve) => (give = resolve));
    return {
      promise,
      give: async (response: Response) => {
        await act(async () => give(response));
        await settle();
      },
    };
  };
  beforeEach(() => {
    locationsAnswer = () => listed(BEACH, HARBOUR, HILL);
  });

  it("one location: no choice and nothing about locations; ready at once from the second visit on", async () => {
    const list = later();
    locationsAnswer = () => list.promise;
    await show();
    await type("Maria");
    expect(ready()).toBe(false);
    await list.give(listed(BEACH));
    expect(ready()).toBe(true);
    expect(selects()).toHaveLength(0);
    expect(text()).not.toMatch(/Surf Beach|[Ll]ocation/);
    expect(kept.get(ONLY)).toBe(BEACH);
    expect(kept.has(KEY)).toBe(false);
    expect(linkAsked).toEqual([BEACH]);

    locationsAnswer = () => new Promise(() => {});
    await act(async () => root.unmount());
    root = createRoot(container as unknown as HTMLElement);
    await show();
    await type("Ben");
    expect(ready()).toBe(true);
    expect(text()).not.toMatch(/Surf Beach|[Ll]ocation/);
  });

  it("the first visit: the choice opens on the saved one, and the buttons wait for the list", async () => {
    const list = later();
    locationsAnswer = () => list.promise;
    await show();
    await type("Maria");
    expect(ready()).toBe(false);
    expect(text()).not.toContain(LINK);
    await list.give(listed(BEACH, HARBOUR, HILL));
    expect(options()).toEqual(["Surf Beach", "Surf Harbour", "Surf Hill"]);
    expect(chosen()).toBe(BEACH);
    expect(smsOf("Text message")).toContain(LINK);
    // Only a choice is remembered: the saved one can change in Settings.
    expect(kept.size).toBe(0);
  });

  it("the choice changes the message and every button, and is remembered", async () => {
    await show({ businessName: null });
    await type("Maria");
    expect(text()).toContain("thank you for choosing Surf Beach!");
    await choose(HARBOUR);
    expect(text()).toContain(`thank you for choosing Surf Harbour! If you have a minute, a quick Google review helps us a lot: ${linkOf(HARBOUR)}`);
    expect(smsOf("Text message")).toContain(linkOf(HARBOUR));
    expect(smsOf("WhatsApp (opens in a new tab)")).toContain(linkOf(HARBOUR));
    expect(kept.get(KEY)).toBe(HARBOUR);
    await press("Copy message");
    expect(copied[0]).toContain(linkOf(HARBOUR));
    expect(writes[0].body.locationName).toBe(HARBOUR);
  });

  it("the remembered one is there at once, without the list", async () => {
    kept.set(KEY, HARBOUR);
    locationsAnswer = () => new Promise(() => {});
    await show();
    await type("Maria");
    expect(smsOf("Text message")).toContain(linkOf(HARBOUR));
  });

  it.each([
    ["listed", () => listed(BEACH, HILL)],
    [
      "watched",
      () =>
        Response.json({
          connected: true,
          locations: [BEACH, HARBOUR, HILL].map((name) => ({ name, title: TITLES[name], ...(name === HARBOUR ? { watched: false } : {}) })),
        }),
    ],
  ])("a remembered one no longer %s: the saved one, once the list has arrived", async (_label, answer) => {
    kept.set(KEY, HARBOUR);
    locationsAnswer = answer;
    await show();
    await type("Maria");
    expect(chosen()).toBe(BEACH);
    expect(options()).toEqual(["Surf Beach", "Surf Hill"]);
    expect(smsOf("Text message")).toContain(LINK);
  });

  it("the remembered one is gone and one is left: the page names the one it moved to, once", async () => {
    kept.set(KEY, HARBOUR);
    locationsAnswer = () => listed(BEACH);
    await show();
    await type("Maria");
    expect(selects()).toHaveLength(0);
    expect(text()).toContain("For Surf Beach.");
    expect(smsOf("Text message")).toContain(LINK);
    await again();
    expect(text()).not.toMatch(/Surf Beach|[Ll]ocation/);
  });

  it("the remembered one is the one left: nothing to say", async () => {
    kept.set(KEY, BEACH);
    locationsAnswer = () => listed(BEACH);
    await show();
    expect(selects()).toHaveLength(0);
    expect(text()).not.toMatch(/Surf Beach|[Ll]ocation/);
  });

  it("none saved and none remembered: the buttons wait for a choice", async () => {
    await show({ savedLocation: null });
    await type("Maria");
    expect(options()[0]).toBe("Choose a location");
    expect(chosen()).toBe("");
    expect(ready()).toBe(false);
    expect(linkAsked).toEqual([]);
    await choose(HILL);
    expect(smsOf("Text message")).toContain(linkOf(HILL));
    expect(options()).not.toContain("Choose a location");
  });

  it.each([
    ["fails", () => new Response("", { status: 500 }), false],
    ["is lost", () => Promise.reject(new TypeError("Failed to fetch")), false],
    ["asks to sign in again", () => Response.json({ error: "x", signIn: true }, { status: 500 }), true],
  ])("the list %s: the remembered one, else the saved one, still works, and a line names it", async (_label, answer, signIn) => {
    locationsAnswer = answer;
    kept.set(KEY, HARBOUR);
    await show();
    await type("Maria");
    expect(smsOf("Text message")).toContain(linkOf(HARBOUR));
    const step = signIn ? "To choose another, sign in to Google again." : "To choose another, reload this page.";
    expect(text()).toContain(`Couldn't load your locations, so this is for Surf Harbour. ${step}`);
    expect(signInLinks()).toHaveLength(signIn ? 1 : 0);

    kept.clear();
    await act(async () => root.unmount());
    root = createRoot(container as unknown as HTMLElement);
    await show();
    await type("Maria");
    expect(smsOf("Text message")).toContain(LINK);
    expect(text()).toContain(`Couldn't load your locations, so this is for Surf Beach. ${step}`);
  });

  it("nothing connected: the reason, as before", async () => {
    locationsAnswer = () => Response.json({ locations: [], connected: false });
    linkAnswer = () => Response.json({ url: null, reason: "Connect Google Business Profile in Settings." });
    await show({ savedLocation: null });
    expect(text()).toContain("Connect Google Business Profile in Settings.");
    expect(findAll((node) => node.nodeName === "INPUT")).toHaveLength(0);
    expect(selects()).toHaveLength(0);
  });

  it("the chosen one has no link: the reason takes the form's place, and another can be chosen", async () => {
    const plain = linkAnswer;
    linkAnswer = (location) => (location === HARBOUR ? Response.json({ url: null, reason: "Google has no review link." }) : plain(location));
    await show({ asks: [ask("a", "Maria", 4)] });
    await type("Zoe");
    await choose(HARBOUR);
    expect(text()).toContain("Google has no review link.");
    expect(findAll((node) => node.nodeName === "INPUT")).toHaveLength(0);
    expect(control("Text message to Maria")).toBeDefined();
    expect(control("Remove Maria")).toBeDefined();
    await choose(BEACH);
    expect(smsOf("Text message")).toContain("Hi Zoe");
    // Each link is asked for once.
    expect(linkAsked).toEqual([BEACH, HARBOUR]);
  });

  it("two quick changes, answered out of order: the message is the shown location's; the name stays", async () => {
    await show();
    await type("Maria");
    const answers: Record<string, ReturnType<typeof later>> = { [HARBOUR]: later(), [HILL]: later() };
    linkAnswer = (location) => answers[location as string].promise;
    await choose(HARBOUR);
    expect(ready()).toBe(false);
    expect(reactProps(findAll((node) => node.nodeName === "INPUT")[0]).value).toBe("Maria");
    await choose(HILL);
    await answers[HILL].give(Response.json({ url: linkOf(HILL), location: "Surf Hill", locationId: HILL }));
    await answers[HARBOUR].give(Response.json({ url: linkOf(HARBOUR), location: "Surf Harbour", locationId: HARBOUR }));
    expect(chosen()).toBe(HILL);
    expect(smsOf("Text message")).toContain(linkOf(HILL));
    expect(smsOf("Text message")).toContain("Hi Maria");
  });

  it("pressed, then another chosen before the save is answered: the entry keeps its own", async () => {
    await show();
    await type("Maria");
    await choose(HARBOUR);
    act(() => void reactProps(control("Text message")).onClick({ preventDefault: vi.fn() }));
    await choose(HILL);
    expect(writes.map((write) => write.body.locationName)).toEqual([HARBOUR]);
  });

  it("reminders at two locations: each its own link, name and place, whatever is chosen above", async () => {
    await show({ businessName: null, asks: [ask("a", "Maria", 4, { locationName: HARBOUR }), ask("b", "Ben", 5), ask("c", "Cat", 6, { locationName: HARBOUR })] });
    await choose(HILL);
    expect(smsOf("Text message to Maria")).toContain("a quick reminder from Surf Harbour");
    expect(smsOf("Text message to Maria")).toContain(linkOf(HARBOUR));
    // Asked before locations were kept: the saved one.
    expect(smsOf("Text message to Ben")).toContain("a quick reminder from Surf Beach");
    expect(smsOf("Text message to Ben")).toContain(LINK);
    expect(text()).toContain("asked 4 days ago, for Surf Harbour");
    expect(text()).toContain("asked 5 days ago, for Surf Beach");
    expect([...linkAsked].sort()).toEqual([BEACH, HARBOUR, HILL].sort());
  });

  it("a reminder whose link fails says so on its own card; No need and the others stay", async () => {
    const plain = linkAnswer;
    linkAnswer = (location) =>
      location === HARBOUR ? Response.json({ url: null, reason: "This location is no longer in Google Business Profile." }) : plain(location);
    await show({ asks: [ask("a", "Maria", 4, { locationName: HARBOUR }), ask("b", "Ben", 5)] });
    expect(text()).toContain("This location is no longer in Google Business Profile.");
    expect(control("Text message to Maria")).toBeUndefined();
    expect(control("No need to remind Maria")).toBeDefined();
    expect(control("Text message to Ben")).toBeDefined();
    expect(findAll((node) => node.nodeName === "INPUT")).toHaveLength(1);
  });

  it("the saved one is a store code: its listed location is the choice, with the saved link", async () => {
    locationsAnswer = () =>
      Response.json({ connected: true, locations: [{ name: BEACH, title: "Surf Beach" }, { name: HARBOUR, title: "Surf Harbour", storeCode: "S7" }] });
    await show({ savedLocation: { id: "S7", title: null } });
    expect(options()).toEqual(["Surf Beach", "Surf Harbour"]);
    expect(chosen()).toBe("S7");
    expect(linkAsked).toEqual(["S7"]);
  });

  it("a member: no choice, no list asked for, and a line names the location", async () => {
    locationsAnswer = () => {
      throw new Error("a member's page asks for no list");
    };
    kept.set(KEY, HARBOUR);
    await show({ isMember: true, asks: [ask("a", "Maria", 4, { locationName: HARBOUR })] });
    await type("Zoe");
    expect(selects()).toHaveLength(0);
    expect(text()).toContain("For Surf Beach, the location chosen in Settings.");
    expect(smsOf("Text message")).toContain(LINK);
    // The owner asked Maria for another location.
    expect(smsOf("Text message to Maria")).toContain(linkOf(HARBOUR));
    expect(text()).toContain("asked 4 days ago, for Surf Harbour");
  });

  it.each(["locations", "link", "new-count"])("another workspace opened meanwhile, heard from %s: the shared notice", async (path) => {
    const changed = () => Response.json({ error: "x", code: WORKSPACE_CHANGED_CODE }, { status: 409 });
    if (path === "locations") locationsAnswer = changed;
    if (path === "link") linkAnswer = changed;
    if (path === "new-count") countAnswer = changed;
    await show();
    expect(text()).toContain("This page was opened for another workspace.");
    expect(findAll((node) => node.nodeName === "BUTTON" && node.textContent === "Reload")).toHaveLength(1);
    expect(findAll((node) => node.nodeName === "INPUT")).toHaveLength(0);
  });

  it("blocked storage: works, only not remembered", async () => {
    blocked = true;
    await show();
    await type("Maria");
    await choose(HARBOUR);
    expect(smsOf("Text message")).toContain(linkOf(HARBOUR));
  });

  describe("the link asked for", () => {
    it.each([["an owner", false], ["a member", true]])("%s: always of the location the page names, also for an old entry", async (_label, isMember) => {
      await show({ isMember, asks: [ask("a", "Maria", 4)] });
      expect(linkAsked).toEqual([BEACH]);
    });

    it("none saved when the page was drawn, one since: its link isn't used unnamed", async () => {
      locationsAnswer = () => Response.json({ connected: true, locations: [] });
      linkAnswer = () => Response.json({ url: LINK, location: "Surf Beach", locationId: BEACH });
      await show({ savedLocation: null });
      expect(linkAsked).toEqual([null]);
      expect(text()).toContain("A location was chosen in Settings meanwhile. Reload this page.");
      expect(text()).not.toContain(LINK);
    });
  });

  describe("a list Google sent only in part", () => {
    const FALLBACK = "Google didn't send all your locations. Reload this page in a minute to see them all.";

    it("the one picked earlier isn't in it: it stays, offered by its link's name with the others, and the notice is there", async () => {
      kept.set(KEY, HARBOUR);
      locationsAnswer = () => partial("Google refused some.", BEACH, HILL);
      await show();
      await type("Maria");
      expect(options()).toEqual(["Surf Beach", "Surf Hill", "Surf Harbour"]);
      expect(chosen()).toBe(HARBOUR);
      expect(smsOf("Text message")).toContain(linkOf(HARBOUR));
      expect(text()).toContain("Google refused some.");
      expect(text()).not.toContain(FALLBACK);
      expect(kept.get(KEY)).toBe(HARBOUR);
      // Trying another doesn't take it away.
      await choose(HILL);
      expect(options()).toEqual(["Surf Beach", "Surf Hill", "Surf Harbour"]);
      await choose(HARBOUR);
      expect(chosen()).toBe(HARBOUR);
    });

    it("several: the choice, and our own words when the route has none", async () => {
      locationsAnswer = () => partial(null, BEACH, HARBOUR);
      await show();
      expect(options()).toEqual(["Surf Beach", "Surf Harbour"]);
      expect(text()).toContain(FALLBACK);
    });

    it("only one, nothing picked: it is used and named, and never kept as the only one", async () => {
      locationsAnswer = () => partial(null, BEACH);
      await show();
      await type("Maria");
      expect(selects()).toHaveLength(0);
      expect(smsOf("Text message")).toContain(LINK);
      expect(text()).toContain(`For Surf Beach. ${FALLBACK}`);
      expect(kept.size).toBe(0);
      locationsAnswer = never;
      await again();
      await type("Maria");
      expect(ready()).toBe(false);
    });

    it("only one, another picked earlier: both are offered, on the picked one", async () => {
      kept.set(KEY, HARBOUR);
      locationsAnswer = () => partial(null, BEACH);
      await show();
      expect(options()).toEqual(["Surf Beach", "Surf Harbour"]);
      expect(chosen()).toBe(HARBOUR);
    });

    const harbourUnticked = (...names: string[]) =>
      Response.json({
        connected: true,
        complete: false,
        locations: names.map((name) => ({ name, title: TITLES[name], ...(name === HARBOUR ? { watched: false } : {}) })),
      });

    it("the one picked earlier is in it, but no longer ticked in Settings: it goes, as with a whole list", async () => {
      kept.set(KEY, HARBOUR);
      locationsAnswer = () => harbourUnticked(BEACH, HARBOUR, HILL);
      await show();
      await type("Maria");
      expect(options()).toEqual(["Surf Beach", "Surf Hill"]);
      expect(chosen()).toBe(BEACH);
      expect(smsOf("Text message")).toContain(LINK);
      expect(kept.has(KEY)).toBe(false);
    });

    it("the same with one left: the page names it", async () => {
      kept.set(KEY, HARBOUR);
      locationsAnswer = () => harbourUnticked(BEACH, HARBOUR);
      await show();
      await type("Maria");
      expect(selects()).toHaveLength(0);
      expect(text()).toContain(`For Surf Beach. ${FALLBACK}`);
      expect(smsOf("Text message")).toContain(LINK);
    });

    it("the picked one's link fails too: it still has a name in the choice", async () => {
      kept.set(KEY, HARBOUR);
      locationsAnswer = () => partial(null, BEACH);
      linkAnswer = () => Response.json({ url: null, reason: "Google has no review link." });
      await show();
      expect(options()).toEqual(["Surf Beach", "The location you last chose"]);
    });
  });

  describe("while the list loads", () => {
    beforeEach(() => {
      locationsAnswer = never;
    });

    it.each([
      ["a pick, whatever the only one was", HARBOUR, BEACH, BEACH, HARBOUR],
      ["the only one is the saved one", null, BEACH, BEACH, BEACH],
      ["the only one was another than the saved one", null, HARBOUR, BEACH, null],
      ["nothing kept", null, null, BEACH, null],
      ["none saved in Settings", null, BEACH, null, null],
    ])("%s", async (_label, pick, only, saved, used) => {
      if (pick) kept.set(KEY, pick);
      if (only) kept.set(ONLY, only);
      await show({ savedLocation: saved ? { id: saved, title: TITLES[saved] } : null });
      await type("Maria");
      expect(ready()).toBe(used !== null);
      if (used) expect(smsOf("Text message")).toContain(linkOf(used));
      if (!pick) expect(text()).not.toMatch(/Surf Beach|[Ll]ocation/);
    });

    it("a second location was opened and saved in Settings: the page opens on the new one, also when the list fails", async () => {
      kept.set(ONLY, BEACH);
      const saved = { savedLocation: { id: HARBOUR, title: "Surf Harbour" } };
      locationsAnswer = () => new Response("", { status: 500 });
      await show(saved);
      await type("Maria");
      expect(smsOf("Text message")).toContain(linkOf(HARBOUR));
      locationsAnswer = () => listed(BEACH, HARBOUR);
      await again(saved);
      expect(chosen()).toBe(HARBOUR);
      expect(kept.has(ONLY)).toBe(false);
    });

    it("picked earlier: the Location row is there from the first draw, named by the link's answer", async () => {
      kept.set(KEY, HARBOUR);
      const answer = later();
      linkAnswer = () => answer.promise;
      const list = later();
      locationsAnswer = () => list.promise;
      await show({ asks: [ask("a", "Maria", 4, { locationName: HARBOUR })] });
      expect(options()).toEqual(["Loading your locations..."]);
      expect(text()).not.toContain("for Loading");
      await answer.give(Response.json({ url: linkOf(HARBOUR), location: "Surf Harbour", locationId: HARBOUR }));
      expect(options()).toEqual(["Surf Harbour"]);
      expect(chosen()).toBe(HARBOUR);
      expect(text()).not.toContain("For Surf Harbour.");
      await list.give(listed(BEACH, HARBOUR));
      expect(options()).toEqual(["Surf Beach", "Surf Harbour"]);
    });
  });

  it("a choice made in another tab doesn't move this one", async () => {
    kept.set(KEY, HARBOUR);
    await show();
    await type("Mar");
    kept.set(KEY, HILL);
    await type("Maria");
    expect(chosen()).toBe(HARBOUR);
    expect(smsOf("Text message")).toContain(linkOf(HARBOUR));
  });

  it("the server's draw knows nothing of what the browser keeps", () => {
    kept.set(KEY, HARBOUR);
    expect(renderToStaticMarkup(createElement(AskView, props()))).not.toContain("<select");
  });
});
