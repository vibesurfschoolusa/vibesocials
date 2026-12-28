import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** "When photos run out" in the weekly auto-fill card: examples first, then the switch. */

const { leave } = vi.hoisted(() => ({ leave: { level: "none" } }));
vi.mock("@/hooks/useLeaveWarning", () => ({
  useLeaveWarning: (level: string) => {
    leave.level = level;
  },
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import type { AutoFillSettingsAnswer } from "@/server/autoFill/settingsAnswer";

import { AutoFillForm } from "./auto-fill-form";
import { COLOR_REST_MS, PICTURES_WORKING_SENTENCE } from "./auto-fill-form-pictures";

const ANSWER: AutoFillSettingsAnswer = {
  enabled: true,
  platforms: ["instagram", "youtube"],
  includeChildren: false,
  picturePosts: false,
  brandColor: null,
  hasLogo: true,
  timeZone: "UTC",
  postingTimes: 3,
  usablePlatforms: ["instagram"],
  stoppedBecauseOwnerLeft: false,
  lastRun: null,
};
const TEXT = { kind: "tip", words: "A dry chain squeaks", detail: "Wipe it, then oil it.", caption: "Do it after rain.", look: "solid" };
const drawn = (color: string, words = TEXT.words) => ({ color, pictures: [{ image: `data:${color}`, ...TEXT, words }] });

let root: Root;
let container: FakeNode;
/** Every request, in order, answered by the test when it chooses. */
let requests: { url: string; body: Record<string, unknown>; answer: (body: unknown, status?: number) => Promise<void>; lose: () => Promise<void> }[];

function all(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) all(child, test, hits);
  return hits;
}
function props(node: FakeNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, unknown>;
}
const pageText = () => String(container.textContent).replace(/\s+/g, " ");
const button = (name: string) => all(container, (n) => n.nodeName === "BUTTON" && n.textContent === name).at(0);
const press = async (name: string) => {
  const hit = button(name);
  if (!hit) throw new Error(`no button ${name}`);
  await act(async () => (props(hit).onClick as (event: object) => void)({ preventDefault() {} }));
};
const colorInput = () => all(container, (n) => n.nodeName === "INPUT" && props(n).type === "color").at(0);
const choose = (value: string) => act(async () => (props(colorInput()!).onChange as (event: object) => void)({ target: { value } }));
const tick = (platform: string) =>
  act(async () => {
    const box = all(container, (n) => n.nodeName === "INPUT" && props(n).value === platform)[0];
    (props(box).onChange as () => void)();
  });
const rest = () => act(async () => void (await vi.advanceTimersByTimeAsync(COLOR_REST_MS)));
const images = () => all(container, (n) => n.nodeName === "IMG").map((n) => props(n).src);

async function draw(initial: Partial<AutoFillSettingsAnswer> = {}, role: "owner" | "member" = "owner") {
  await act(async () => {
    root.render(createElement(AutoFillForm, { workspaceId: "ws-1", role, initial: { ...ANSWER, ...initial } }));
  });
}
/** The examples on the page, in the logo's color. */
async function withExamples(initial: Partial<AutoFillSettingsAnswer> = {}) {
  await draw(initial);
  await press("See examples");
  await requests[0].answer(drawn("#111111"));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          requests.push({
            url,
            body: JSON.parse(init.body as string),
            answer: (body, status = 200) => act(async () => resolve(Response.json(body, { status }))),
            lose: () => act(async () => reject(new TypeError("Failed to fetch"))),
          });
        }),
    ),
  );
  root = createRoot(container as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the row", () => {
  it("says what it does, and offers examples but no Turn on yet", async () => {
    await draw();
    expect(pageText()).toContain("When photos run out");
    expect(pageText()).toContain(
      "Post a picture made by the app: a short tip, an answer customers often ask for, or a service, with your logo and color. At most two a week, and only in posting times your photos left empty. What it says about your business comes from your website and About your business.",
    );
    expect(pageText()).toContain("These don't go to Google, which asks for real photos.");
    expect(button("See examples")).toBeDefined();
    expect(button("Turn on")).toBeUndefined();
  });

  it("when on, offers Turn off and examples", async () => {
    await withExamples({ picturePosts: true });
    expect(button("Turn off")).toBeDefined();
    expect(button("Turn on")).toBeUndefined();
    expect(images()).toEqual(["data:#111111"]);
  });

  it("says why it can't work yet, in one line", async () => {
    const off = "Starts once weekly auto-fill is on.";
    const untold = "Tick Instagram, Facebook, X, LinkedIn or Pinterest above: picture posts go only there.";
    await draw();
    expect(pageText()).not.toContain(off);
    expect(pageText()).not.toContain(untold);
    await tick("instagram");
    expect(pageText()).toContain(untold);
    await draw({ enabled: false });
    expect(pageText()).toContain(off);
    expect(pageText()).not.toContain(untold);
  });

  it("a member reads On or Off, with no buttons and no steps of the owner's", async () => {
    await draw({ picturePosts: true, platforms: ["youtube"] }, "member");
    expect(pageText()).toContain("When photos run out");
    expect(pageText()).not.toContain("Tick Instagram");
    expect(all(container, (n) => n.nodeName === "BUTTON")).toEqual([]);
  });

  it("a plan without auto-fill gets no examples, and can still turn it off", async () => {
    await draw({ enabled: false, pausedByPlan: true });
    expect(button("See examples")).toBeUndefined();
    expect(pageText()).not.toContain("Starts once");
    await draw({ enabled: false, pausedByPlan: true, picturePosts: true });
    expect(button("See examples")).toBeUndefined();
    expect(button("Turn off")).toBeDefined();
  });
});

describe("the examples", () => {
  it("show the pictures with their captions, then Turn on", async () => {
    await draw();
    await press("See examples");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "/api/auto-fill/picture-examples", body: { workspaceId: "ws-1", color: null } });
    expect(requests[0].body).not.toHaveProperty("texts");
    expect(pageText()).toContain(PICTURES_WORKING_SENTENCE);
    await requests[0].answer(drawn("#111111"));
    expect(pageText()).not.toContain(PICTURES_WORKING_SENTENCE);
    const [image] = all(container, (n) => n.nodeName === "IMG");
    expect(props(image).alt).toBe("A dry chain squeaks Wipe it, then oil it.");
    expect(pageText()).toContain("Do it after rain.");
    expect(props(colorInput()!).value).toBe("#111111");
    expect(button("Turn on")).toBeDefined();
    expect(button("Use my logo's color")).toBeUndefined();
    expect(leave.level).toBe("none");
  });

  it("pressed twice, ask once", async () => {
    await draw();
    await press("See examples");
    await press("See examples");
    expect(requests).toHaveLength(1);
  });

  it("asked again, stay until the new ones come, and through an answer that is lost", async () => {
    await withExamples();
    await press("See examples");
    expect(images()).toEqual(["data:#111111"]);
    expect(props(colorInput()!).disabled).toBe(true);
    await requests[1].lose();
    expect(pageText()).toContain("Vibe Socials' answer didn't reach you, so no new examples came.");
    expect(images()).toEqual(["data:#111111"]);
    await press("See examples");
    expect(pageText()).not.toContain("didn't reach you");
    await requests[2].answer(drawn("#111111", "Soft tires wear out sooner"));
    expect(all(container, (n) => n.nodeName === "IMG").map((n) => props(n).alt)).toEqual(["Soft tires wear out sooner Wipe it, then oil it."]);
  });

  it("show the route's sentence, and no Turn on", async () => {
    await draw();
    await press("See examples");
    await requests[0].answer({ error: "There isn't enough to go on yet." }, 422);
    expect(pageText()).toContain("There isn't enough to go on yet.");
    expect(button("Turn on")).toBeUndefined();
    expect(button("See examples")).toBeDefined();
  });
});

describe("the color", () => {
  it("redraws the same texts once the picker rests, and counts as an unsaved change", async () => {
    await withExamples();
    await choose("#222222");
    await choose("#333333");
    expect(requests).toHaveLength(1);
    await rest();
    expect(requests).toHaveLength(2);
    expect(requests[1].body).toEqual({ workspaceId: "ws-1", color: "#333333", texts: [TEXT] });
    await requests[1].answer(drawn("#333333"));
    expect(images()).toEqual(["data:#333333"]);
    expect(leave.level).toBe("all");
    expect(props(button("Fill the next 7 days now")!).disabled).toBe(true);
  });

  it("changed while a drawing is under way: the last one wins, whichever answer comes last", async () => {
    await withExamples();
    await choose("#222222");
    await rest();
    await choose("#333333");
    await requests[1].answer(drawn("#222222"));
    expect(images()).toEqual(["data:#111111"]);
    await rest();
    await choose("#444444");
    await rest();
    await requests[3].answer(drawn("#444444"));
    await requests[2].answer(drawn("#333333"));
    expect(images()).toEqual(["data:#444444"]);
    expect(props(colorInput()!).value).toBe("#444444");
  });

  it("goes back to the logo's", async () => {
    await withExamples({ brandColor: "#222222" });
    expect(requests[0].body.color).toBe("#222222");
    await press("Use my logo's color");
    await rest();
    expect(requests[1].body.color).toBeNull();
    expect(button("Use my logo's color")).toBeUndefined();
    expect(leave.level).toBe("all");
    await requests[1].answer(drawn("#555555"));
    expect(props(colorInput()!).value).toBe("#555555");
  });

  it("offers no logo's color without a logo", async () => {
    await withExamples({ brandColor: "#222222", hasLogo: false });
    expect(button("Use my logo's color")).toBeUndefined();
  });
});

describe("what isn't on the pictures", () => {
  const LOGO = "Your logo isn't on them yet. Add it under Team, and it goes on every new picture.";
  const BOTH = "Your logo and business name aren't on them yet. Under Team, add the logo and make your business's name the workspace name.";
  const teamLinks = () => all(container, (n) => n.nodeName === "A" && props(n).href === "#team").length;

  it("says so under the examples, with where to add it", async () => {
    await draw({ hasLogo: false });
    expect(pageText()).not.toContain("on them yet");
    await press("See examples");
    await requests[0].answer({ ...drawn("#111111"), missing: "logo" });
    expect(pageText()).toContain(LOGO);
    expect(teamLinks()).toBe(1);

    await press("See examples");
    await requests[1].answer({ ...drawn("#111111"), missing: "logo_and_name" });
    expect(pageText()).toContain(BOTH);
    expect(teamLinks()).toBe(1);

    // Added since: the next examples have it.
    await press("See examples");
    await requests[2].answer(drawn("#111111"));
    expect(pageText()).not.toContain("on them yet");
  });
});

const STALE = "These pictures are still in the earlier color.";
const disabled = (name: string) => Boolean(props(button(name)!).disabled);
const ticked = (platform: string) => Boolean(props(all(container, (n) => n.nodeName === "INPUT" && props(n).value === platform)[0]).checked);
const unsavedIs = (yes: boolean) => expect(leave.level).toBe(yes ? "all" : "none");

describe("pictures in another color than the box", () => {
  /** Examples in the logo's color, and #222222 chosen and asked for. */
  const redrawing = async () => {
    await withExamples();
    await choose("#222222");
    expect(pageText()).not.toContain(STALE);
    await rest();
    expect(pageText()).not.toContain(STALE);
  };

  it("say so after a redraw that is lost, refused or over the limit, and are drawn again without the AI", async () => {
    await redrawing();
    await requests[1].lose();
    expect(pageText()).toContain("so no new examples came.");
    expect(pageText()).toContain(STALE);
    await press("Draw them again");
    expect(pageText()).not.toContain(STALE);
    expect(requests[2].body).toEqual({ workspaceId: "ws-1", color: "#222222", texts: [TEXT] });
    await requests[2].answer({ error: "Refused." }, 400);
    expect(pageText()).toContain("Refused.");
    expect(pageText()).toContain(STALE);
    await press("Draw them again");
    await requests[3].answer({ error: "Too many tries." }, 429);
    expect(pageText()).toContain("Too many tries.");
    expect(images()).toEqual(["data:#111111"]);
    await press("Draw them again");
    await requests[4].answer(drawn("#222222"));
    expect(images()).toEqual(["data:#222222"]);
    expect(pageText()).not.toContain(STALE);
    expect(pageText()).not.toContain("Too many tries.");
    expect(button("Draw them again")).toBeUndefined();
  });

  it("another color chosen after a failure is drawn as usual", async () => {
    await redrawing();
    await requests[1].lose();
    await choose("#333333");
    expect(pageText()).not.toContain(STALE);
    await rest();
    await requests[2].answer(drawn("#333333"));
    expect(images()).toEqual(["data:#333333"]);
    expect(pageText()).not.toContain(STALE);
  });

  it("say so when new examples fail after a color was chosen", async () => {
    await withExamples();
    await choose("#222222");
    await press("See examples");
    await requests[1].lose();
    expect(images()).toEqual(["data:#111111"]);
    expect(pageText()).toContain(STALE);
  });

  it("say so when another tab saved a color, also while a drawing was under way", async () => {
    await withExamples();
    await draw({ brandColor: "#777777" });
    expect(pageText()).toContain(STALE);
    await press("Draw them again");
    expect(requests[1].body.color).toBe("#777777");
    await draw({ brandColor: "#888888" });
    await requests[1].answer(drawn("#777777"));
    expect(images()).toEqual(["data:#777777"]);
    expect(pageText()).toContain(STALE);
  });

  it("Turn on waits while examples are written or drawn", async () => {
    await withExamples();
    expect(disabled("Turn on")).toBe(false);
    await choose("#222222");
    expect(disabled("Turn on")).toBe(true);
    await rest();
    expect(disabled("Turn on")).toBe(true);
    await requests[1].answer(drawn("#222222"));
    expect(disabled("Turn on")).toBe(false);
    await press("See examples");
    expect(disabled("Turn on")).toBe(true);
  });
});

describe("saving", () => {
  /** Examples in #222222, chosen and not saved. */
  const inChosenColor = async (initial: Partial<AutoFillSettingsAnswer> = {}) => {
    await withExamples(initial);
    await choose("#222222");
    await rest();
    await requests[1].answer(drawn("#222222"));
  };

  it("Turn on sends the switch and the color only, and leaves unsaved ticks on the screen", async () => {
    await inChosenColor();
    await tick("x");
    await press("Turn on");
    expect(requests[2]).toMatchObject({ url: "/api/auto-fill" });
    expect(requests[2].body).toEqual({ workspaceId: "ws-1", picturePosts: true, brandColor: "#222222" });
    await requests[2].answer({ ...ANSWER, picturePosts: true, brandColor: "#222222" });
    expect(pageText()).toContain("Picture posts are on. Save your other changes too.");
    expect(button("Turn off")).toBeDefined();
    expect(button("Turn on")).toBeUndefined();
    expect(ticked("x")).toBe(true);
    unsavedIs(true);
    await tick("x");
    unsavedIs(false);
  });

  it("Turn on sends the color the box shows: the stored one, or the logo's own", async () => {
    await withExamples({ brandColor: "#777777" });
    // Another tab has saved another color since; what was seen here is what is turned on.
    await press("Turn on");
    expect(requests[1].body).toEqual({ workspaceId: "ws-1", picturePosts: true, brandColor: "#777777" });
    await requests[1].answer({ ...ANSWER, brandColor: null });
    expect(pageText()).not.toContain("Save your other changes");
    await press("See examples");
    await requests[2].answer(drawn("#111111"));
    await press("Turn on");
    expect(requests[3].body).toEqual({ workspaceId: "ws-1", picturePosts: true, brandColor: null });
  });

  it("Turn off sends the switch alone, and a chosen color stays, unsaved", async () => {
    await inChosenColor({ picturePosts: true });
    await press("Turn off");
    expect(requests[2].body).toEqual({ workspaceId: "ws-1", picturePosts: false });
    await requests[2].answer({ ...ANSWER, brandColor: "#777777" });
    expect(pageText()).toContain("Picture posts are off.");
    expect(props(colorInput()!).value).toBe("#222222");
    expect(button("Turn off")).toBeUndefined();
    unsavedIs(true);
  });

  it("takes weekly auto-fill as another tab left it: off, or stopped", async () => {
    await withExamples({ picturePosts: true });
    await press("Turn off");
    await requests[1].answer({ ...ANSWER, enabled: false });
    expect(props(all(container, (n) => n.nodeName === "BUTTON" && props(n).role === "switch")[0])["aria-checked"]).toBe(false);
    expect(pageText()).toContain("Starts once weekly auto-fill is on.");
    await press("Turn on");
    expect(requests[2].body).not.toHaveProperty("enabled");
    await requests[2].answer({ ...ANSWER, picturePosts: true, stoppedBecauseOwnerLeft: true });
    expect(pageText()).toContain("Auto-fill stopped:");
  });

  it("ticks nobody touched follow the answer; every one unticked here stays unticked", async () => {
    await withExamples();
    await press("Turn on");
    await requests[1].answer({ ...ANSWER, picturePosts: true, platforms: ["linkedin"], includeChildren: true });
    expect(ticked("linkedin")).toBe(true);
    expect(ticked("instagram")).toBe(false);
    expect(ticked("include")).toBe(true);
    unsavedIs(false);
    await tick("linkedin");
    await press("Turn off");
    await requests[2].answer({ ...ANSWER, platforms: ["linkedin", "x"], includeChildren: true });
    expect(ticked("linkedin")).toBe(false);
    expect(ticked("x")).toBe(true);
    unsavedIs(true);
  });

  it("with every platform unticked and unsaved, both ways work and nothing is ticked again", async () => {
    await withExamples();
    await tick("instagram");
    await tick("youtube");
    await press("Turn on");
    await requests[1].answer({ ...ANSWER, picturePosts: true });
    expect([ticked("instagram"), ticked("youtube")]).toEqual([false, false]);
    expect(pageText()).toContain("Tick Instagram");
    await press("Turn off");
    await requests[2].answer(ANSWER);
    expect([ticked("instagram"), ticked("youtube")]).toEqual([false, false]);
  });

  it("ticks nobody touched follow the page's refresh too", async () => {
    await draw();
    await tick("x");
    await draw({ platforms: ["linkedin"] });
    expect([ticked("instagram"), ticked("linkedin"), ticked("x")]).toEqual([false, true, true]);
    await tick("x");
    unsavedIs(false);
  });

  it("refused or lost, changes nothing on the card but the note", async () => {
    await inChosenColor();
    await tick("x");
    await press("Turn on");
    await requests[2].answer({ error: "Not on your plan." }, 403);
    expect(pageText()).toContain("Not on your plan.");
    await press("Turn on");
    await requests[3].lose();
    expect(pageText()).toContain("the auto-fill settings may have been saved");
    expect(button("Turn on")).toBeDefined();
    expect(props(colorInput()!).value).toBe("#222222");
    expect(ticked("x")).toBe(true);
    unsavedIs(true);
  });

  it("Save with only a color chosen sends the color alone: it restarts nothing and puts back no other tab's choice", async () => {
    await inChosenColor();
    await press("Save");
    expect(requests[2].body).toEqual({ workspaceId: "ws-1", brandColor: "#222222" });
    await requests[2].answer({ ...ANSWER, enabled: false, platforms: ["x"], brandColor: "#222222" });
    expect(pageText()).toContain("Saved.");
    expect([ticked("instagram"), ticked("x")]).toEqual([false, true]);
    unsavedIs(false);
    await press("Save");
    expect(requests[3].body).toMatchObject({ enabled: false, platforms: ["x"] });
  });

  it("Save refused keeps the color, unsaved; the weekly switch sends it with the card", async () => {
    await inChosenColor();
    await press("Save");
    await requests[2].answer({ error: "Try later." }, 429);
    expect(pageText()).toContain("Try later.");
    expect(props(colorInput()!).value).toBe("#222222");
    unsavedIs(true);
    await act(async () => (props(all(container, (n) => n.nodeName === "BUTTON" && props(n).role === "switch")[0]).onClick as () => void)());
    expect(requests[3].body).toMatchObject({ enabled: false, platforms: ["instagram", "youtube"], brandColor: "#222222" });
  });

  it("Save with a tick changed sends the card with the chosen color, and never the switch", async () => {
    await inChosenColor();
    await tick("x");
    await press("Save");
    expect(requests[2].body).toMatchObject({ enabled: true, platforms: ["instagram", "youtube", "x"], brandColor: "#222222" });
    expect(requests[2].body).not.toHaveProperty("picturePosts");
    // The other tab had turned it on.
    await requests[2].answer({ ...ANSWER, picturePosts: true, brandColor: "#222222" });
    expect(button("Turn off")).toBeDefined();
    unsavedIs(false);
  });

  it("without a color chosen here, sends none, and takes the one another tab saved", async () => {
    await draw();
    await draw({ brandColor: "#777777" });
    unsavedIs(false);
    await press("Save");
    expect(requests[0].body).not.toHaveProperty("brandColor");
  });
});
