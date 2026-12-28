import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ReviewAskView } from "@/lib/reviewAsk";
import { WORKSPACE_CHANGED_CODE } from "@/lib/workspaceChanged";
import { WORKSPACE_CHANGED_RELOAD_MESSAGE } from "@/components/reviews/workspace-changed";

import { addAsk, askListFor, createAskList, markAsk, removeAsk } from "./ask-list";

const LOCATION = "accounts/1/locations/2";
const ask = (id: string, firstName: string, askedAt = "2026-12-20T00:00:00.000Z"): ReviewAskView => ({
  id,
  firstName,
  askedAt,
  remindedAt: null,
  closedAt: null,
  locationName: null,
});

/** Each request waits until the test answers it. */
let sent: { url: string; init: RequestInit; answer: (response: Response) => void; lose: () => void }[];
const fetchMock = vi.fn(
  (url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      sent.push({ url, init, answer: resolve, lose: () => reject(new TypeError("Failed to fetch")) });
    }),
);
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const names = (list: ReturnType<typeof createAskList>) => list.get().asks.map((row) => row.firstName);
const said = (list: ReturnType<typeof createAskList>) => list.get().problems.map((problem) => problem.text);

beforeEach(() => {
  sent = [];
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("addAsk", () => {
  it("sends at once in a way that outlives the page, shows the name, then takes the server's entry", async () => {
    const list = createAskList([ask("old", "Ben")]);
    const saving = addAsk(list, "ws-1", "Maria", LOCATION);
    // Before anything else: the phone may leave the page for Messages now.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "/api/reviews/ask", init: { method: "POST", keepalive: true } });
    expect(JSON.parse(String(sent[0].init.body))).toEqual({ workspaceId: "ws-1", firstName: "Maria", locationName: LOCATION });
    await settle();
    expect(list.get().asks[0].locationName).toBe(LOCATION);
    expect(names(list)).toEqual(["Maria", "Ben"]);
    const saved = ask("ask-1", "Maria", "2026-12-28T00:00:00.000Z");
    sent[0].answer(Response.json({ ask: saved }, { status: 201 }));
    await saving;
    expect(list.get().asks).toEqual([saved, ask("old", "Ben")]);
    expect(said(list)).toEqual([]);
  });

  it("the same name twice is two entries, whichever answer comes first", async () => {
    const list = createAskList([]);
    const both = [addAsk(list, "ws-1", "Maria", LOCATION), addAsk(list, "ws-1", "Maria", LOCATION)];
    await settle();
    sent[1].answer(Response.json({ ask: ask("ask-2", "Maria") }, { status: 201 }));
    sent[0].answer(Response.json({ ask: ask("ask-1", "Maria") }, { status: 201 }));
    await Promise.all(both);
    expect(list.get().asks.map((row) => row.id).sort()).toEqual(["ask-1", "ask-2"]);
  });

  it.each([
    ["with the server's sentence", { error: "Too many tries." }, " Too many tries."],
    ["without one", {}, ""],
  ])("a refused save takes the name off again, and says why: %s", async (_label, body, reason) => {
    const list = createAskList([]);
    const saving = addAsk(list, "ws-1", "Maria", LOCATION);
    sent[0].answer(Response.json(body, { status: 429 }));
    await saving;
    expect(names(list)).toEqual([]);
    expect(said(list)).toEqual([`The message isn't affected, but Maria couldn't be added to your list.${reason}`]);
  });

  it("a lost answer says it may be on the list, never that it isn't", async () => {
    const list = createAskList([]);
    const saving = addAsk(list, "ws-1", "Maria", LOCATION);
    sent[0].lose();
    await saving;
    expect(names(list)).toEqual([]);
    expect(said(list)[0]).toMatch(/^Vibe Socials' answer didn't reach you, so Maria may or may not be on your list\./);
  });

  it("two names that couldn't be added are both said, until the next name", async () => {
    const list = createAskList([]);
    const both = [addAsk(list, "ws-1", "Maria", LOCATION), addAsk(list, "ws-1", "Ben", LOCATION)];
    await settle();
    sent[0].answer(Response.json({}, { status: 500 }));
    sent[1].answer(Response.json({}, { status: 500 }));
    await Promise.all(both);
    expect(said(list)).toEqual([
      "The message isn't affected, but Maria couldn't be added to your list.",
      "The message isn't affected, but Ben couldn't be added to your list.",
    ]);
    void addAsk(list, "ws-1", "Maria", LOCATION);
    await settle();
    expect(said(list)).toEqual([]);
  });

  it("Remove before the save answers: the late entry is deleted, and never comes back", async () => {
    const list = createAskList([]);
    const saving = addAsk(list, "ws-1", "Maria", LOCATION);
    await settle();
    await removeAsk(list, "ws-1", list.get().asks[0]);
    expect(names(list)).toEqual([]);
    expect(sent).toHaveLength(1);
    sent[0].answer(Response.json({ ask: ask("ask-1", "Maria") }, { status: 201 }));
    await settle();
    expect(names(list)).toEqual([]);
    expect(sent[1]).toMatchObject({ url: "/api/reviews/ask/ask-1", init: { method: "DELETE" } });
    sent[1].answer(Response.json({ ok: true }));
    await saving;
    expect(names(list)).toEqual([]);
  });

  it("Remove, then a refused save: gone is what was asked for, so nothing is said", async () => {
    const list = createAskList([]);
    const saving = addAsk(list, "ws-1", "Maria", LOCATION);
    await settle();
    await removeAsk(list, "ws-1", list.get().asks[0]);
    sent[0].answer(Response.json({ error: "no" }, { status: 429 }));
    await saving;
    expect(list.get()).toMatchObject({ asks: [], problems: [] });
  });

  it("a workspace switched in another tab: the shared sentence, and the name isn't on the list", async () => {
    const list = createAskList([]);
    const saving = addAsk(list, "ws-1", "Maria", LOCATION);
    sent[0].answer(Response.json({ error: "x", code: WORKSPACE_CHANGED_CODE }, { status: 409 }));
    await saving;
    expect(list.get()).toMatchObject({ asks: [], workspaceChanged: WORKSPACE_CHANGED_RELOAD_MESSAGE });
    expect(said(list)).toEqual(["The message isn't affected, but Maria couldn't be added to your list."]);
  });
});

describe("markAsk", () => {
  it("marks at once and takes the server's time", async () => {
    const list = createAskList([ask("a", "Maria")]);
    const marking = markAsk(list, "ws-1", list.get().asks[0], "reminded");
    expect(sent[0]).toMatchObject({ url: "/api/reviews/ask/a", init: { method: "PATCH", keepalive: true } });
    expect(JSON.parse(String(sent[0].init.body))).toEqual({ workspaceId: "ws-1", action: "reminded" });
    // Not in the same tick: the link pressed must still be on the page when the browser follows it.
    expect(list.get().asks[0].remindedAt).toBeNull();
    await settle();
    expect(list.get().asks[0].remindedAt).not.toBeNull();
    const saved = { ...ask("a", "Maria"), remindedAt: "2026-12-28T00:00:00.000Z" };
    sent[0].answer(Response.json({ ask: saved }));
    await marking;
    expect(list.get().asks).toEqual([saved]);
  });

  // The text went: offered again, the customer would get a second reminder.
  it.each([
    ["signed out", 401, { error: "Sign in again." }, " Sign in again."],
    ["too many tries", 429, { error: "Too many tries." }, " Too many tries."],
    ["no sentence from the server", 500, {}, " Reload this page to see."],
    ["another workspace's page", 409, { error: "x", code: WORKSPACE_CHANGED_CODE }, ""],
  ])("a refused reminder stays marked, and says why: %s", async (_label, status, body, reason) => {
    const list = createAskList([ask("a", "Maria")]);
    const marking = markAsk(list, "ws-1", list.get().asks[0], "reminded");
    await settle();
    sent[0].answer(Response.json(body, { status }));
    await marking;
    expect(list.get().asks).toEqual([{ ...ask("a", "Maria"), remindedAt: expect.any(String) }]);
    expect(said(list)).toEqual([`The message isn't affected, but Maria couldn't be marked as reminded.${reason}`]);
    expect(list.get().workspaceChanged).toBe(status === 409 ? WORKSPACE_CHANGED_RELOAD_MESSAGE : null);
  });

  it("a refused No need goes back to due, and is said", async () => {
    const list = createAskList([ask("a", "Maria")]);
    const marking = markAsk(list, "ws-1", list.get().asks[0], "closed");
    await settle();
    sent[0].answer(Response.json({ error: "Too many tries." }, { status: 429 }));
    await marking;
    expect(list.get().asks).toEqual([ask("a", "Maria")]);
    expect(said(list)).toEqual(["Couldn't save No need for Maria. Too many tries."]);
  });

  // Second review, 2026-12-28: Maria read "reminded", the warning was gone, and the next visit offered her again.
  it("a warning about one customer stays while others are pressed, and goes with a press on that customer", async () => {
    const list = createAskList([ask("a", "Maria"), ask("b", "Ben")]);
    const maria = markAsk(list, "ws-1", list.get().asks[0], "reminded");
    await settle();
    sent[0].answer(Response.json({ error: "Too many tries." }, { status: 429 }));
    await maria;
    const warning = "The message isn't affected, but Maria couldn't be marked as reminded. Too many tries.";
    const ben = markAsk(list, "ws-1", list.get().asks[1], "reminded");
    await settle();
    sent[1].answer(Response.json({ ask: { ...ask("b", "Ben"), remindedAt: "2026-12-28T00:00:00.000Z" } }));
    await ben;
    void addAsk(list, "ws-1", "Cat", LOCATION);
    await settle();
    expect(said(list)).toEqual([warning]);
    void removeAsk(list, "ws-1", list.get().asks.find((row) => row.id === "a")!);
    expect(said(list)).toEqual([]);
  });

  // Offering the reminder again could send the customer a second one.
  it("a reminder whose answer was lost stays marked, and says it may not be saved", async () => {
    const list = createAskList([ask("a", "Maria")]);
    const marking = markAsk(list, "ws-1", list.get().asks[0], "reminded");
    await settle();
    sent[0].lose();
    await marking;
    expect(list.get().asks[0].remindedAt).not.toBeNull();
    expect(said(list)[0]).toContain("Maria may or may not be marked as reminded");
  });

  it("an entry removed elsewhere leaves the list", async () => {
    const list = createAskList([ask("a", "Maria")]);
    const marking = markAsk(list, "ws-1", list.get().asks[0], "closed");
    sent[0].answer(Response.json({ error: "gone" }, { status: 404 }));
    await marking;
    expect(list.get()).toMatchObject({ asks: [], problems: [] });
  });

  it("Remove while a reminder is being saved: the answer doesn't bring the name back", async () => {
    const list = createAskList([ask("a", "Maria")]);
    const marking = markAsk(list, "ws-1", list.get().asks[0], "reminded");
    await settle();
    const removing = removeAsk(list, "ws-1", list.get().asks[0]);
    sent[0].answer(Response.json({ ask: ask("a", "Maria") }));
    sent[1].answer(Response.json({ ok: true }));
    await Promise.all([marking, removing]);
    expect(names(list)).toEqual([]);
  });

  it.each([
    ["refused", () => sent[0].answer(Response.json({ error: "Too many tries." }, { status: 429 })), null],
    ["lost", () => sent[0].lose(), null],
    [
      "refused for another workspace's page",
      () => sent[0].answer(Response.json({ error: "x", code: WORKSPACE_CHANGED_CODE }, { status: 409 })),
      WORKSPACE_CHANGED_RELOAD_MESSAGE,
    ],
  ])("Remove while a reminder is being saved, and the save is %s: nothing is said of somebody who is gone", async (_label, reply, notice) => {
    const list = createAskList([ask("a", "Maria")]);
    const marking = markAsk(list, "ws-1", list.get().asks[0], "reminded");
    await settle();
    const removing = removeAsk(list, "ws-1", list.get().asks[0]);
    reply();
    sent[1].answer(Response.json({ ok: true }));
    await Promise.all([marking, removing]);
    expect(list.get()).toEqual({ asks: [], problems: [], workspaceChanged: notice });
  });
});

describe("removeAsk", () => {
  it.each([
    ["refused", (at: number) => sent[at].answer(Response.json({ error: "Too many tries." }, { status: 429 })), "Couldn't remove Maria. Too many tries."],
    ["refused without a sentence", (at: number) => sent[at].answer(Response.json({}, { status: 400 })), "Couldn't remove Maria. Try again in a minute."],
    ["lost", (at: number) => sent[at].lose(), "Maria may or may not have been removed"],
  ])("%s: the name is back in its place, and said", async (_label, reply, sentence) => {
    const list = createAskList([ask("b", "Ben", "2026-12-21T00:00:00.000Z"), ask("a", "Maria"), ask("c", "Cat", "2026-12-19T00:00:00.000Z")]);
    const removing = removeAsk(list, "ws-1", list.get().asks[1]);
    expect(names(list)).toEqual(["Ben", "Cat"]);
    reply(0);
    await removing;
    expect(names(list)).toEqual(["Ben", "Maria", "Cat"]);
    expect(said(list)[0]).toContain(sentence);
  });
});

// Back shows the page Next kept, as it was loaded: without this the name just asked would be missing.
describe("askListFor", () => {
  it("gives the page shown again the list as it is now, and a newly loaded page its own", () => {
    vi.stubGlobal("window", {});
    const first = askListFor("ws-1 10:00", [ask("a", "Maria")]);
    expect(askListFor("ws-1 10:00", [])).toBe(first);
    expect(askListFor("ws-1 10:05", []).get().asks).toEqual([]);
  });

  it("keeps nothing on the server, where every customer's page is drawn", () => {
    expect(askListFor("ws-1 11:00", [ask("a", "Maria")])).not.toBe(askListFor("ws-1 11:00", []));
  });
});
