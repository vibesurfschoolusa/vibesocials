import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-K 2: the location dropdown saved on every change, and on Windows
 * Chrome and Edge arrowing through a closed select fires a change on each
 * press, so arrowing saved each location in turn (posts and reviews follow
 * it). Choosing now only selects; the Save location button beside it saves,
 * and is unavailable until the choice differs from the saved one.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { GoogleBusinessLocationForm } from "./google-business-location-form";

let root: Root;
let container: FakeNode;
const fetchMock = vi.fn();
const saves: unknown[] = [];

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
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const LISTING = {
  locations: [
    { resourceName: "accounts/1/locations/2", title: "Main", storeCode: null, address: null, accountName: null },
    { resourceName: "accounts/1/locations/3", title: "Pier", storeCode: null, address: null, accountName: null },
  ],
};

let saveStatus = 200;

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
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  saves.length = 0;
  saveStatus = 200;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url.includes("/watched-locations")) return Response.json({ watchedLocations: null });
    if (url.includes("/location") && init?.method === "POST") {
      const body = JSON.parse(init.body ?? "{}");
      saves.push(body);
      return saveStatus === 200
        ? Response.json({ connection: { metadata: { locationTitle: body.locationTitle } } })
        : Response.json({ error: "The location wasn't saved. Please try again in a minute." }, { status: saveStatus });
    }
    return Response.json(LISTING);
  });
  vi.stubGlobal("fetch", fetchMock);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function open(initialLocationName: string | null = null) {
  await act(async () => {
    root.render(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1", initialLocationName }));
  });
  await settle();
  const fetchButton = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).includes("Fetch locations from Google"))!;
  await act(async () => {
    void props(fetchButton).onClick();
  });
  await settle();
}

const select = () => find(container, (n) => n.nodeName === "SELECT")!;
/** The dropdown's own Save location (the Advanced field's is a submit button). */
const saveButton = () =>
  find(container, (n) => n.nodeName === "BUTTON" && n.attributes.type === "button" && (n.textContent as string).trim() === "Save location");

async function choose(value: string) {
  await act(async () => {
    void props(select()).onChange({ target: { value } });
  });
  await settle();
}
async function pressSave() {
  await act(async () => {
    void props(saveButton()!).onClick({ currentTarget: saveButton(), preventDefault() {} });
  });
  await settle();
}

describe("Google location dropdown: choosing and saving", () => {
  it("choosing a location, even several in turn, saves nothing", async () => {
    await open();
    await choose("accounts/1/locations/2");
    await choose("accounts/1/locations/3");
    expect(saves).toEqual([]);
    expect(props(select()).value).toBe("accounts/1/locations/3");
  }, 5_000);

  it("Save location saves the chosen one, with its name", async () => {
    await open();
    await choose("accounts/1/locations/3");
    await pressSave();
    expect(saves).toEqual([{ locationName: "accounts/1/locations/3", locationTitle: "Pier", workspaceId: "ws-1" }]);
  }, 5_000);

  it("is unavailable until the choice differs from the saved location, and pressing it then saves nothing", async () => {
    await open("accounts/1/locations/2");
    expect(saveButton()!.attributes["aria-disabled"]).toBe("true");
    await choose("accounts/1/locations/2");
    expect(saveButton()!.attributes["aria-disabled"]).toBe("true");
    await pressSave();
    expect(saves).toEqual([]);
    await choose("accounts/1/locations/3");
    expect(saveButton()!.attributes["aria-disabled"]).toBeUndefined();
    await pressSave();
    expect(saves).toHaveLength(1);
    // Saved: the choice is the saved one now.
    expect(saveButton()!.attributes["aria-disabled"]).toBe("true");
  }, 5_000);

  it("after a failed save the choice stays, so Save location can be pressed again", async () => {
    saveStatus = 503;
    await open();
    await choose("accounts/1/locations/3");
    await pressSave();
    expect(props(select()).value).toBe("accounts/1/locations/3");
    expect(saveButton()!.attributes["aria-disabled"]).toBeUndefined();
    saveStatus = 200;
    await pressSave();
    expect(saves).toHaveLength(2);
  }, 5_000);
});

// R96-K fix round 1: the dropdown's button and the Advanced field's both show
// "Save location"; their names say which location each saves.
describe("Google location form: the two Save location buttons", () => {
  it("have different names that start with their visible words", async () => {
    await open();
    const named = (n: FakeNode) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === "Save location";
    const names: string[] = [];
    const walk = (node: FakeNode) => {
      if (named(node)) names.push(node.attributes["aria-label"] ?? "Save location");
      node.childNodes.forEach(walk);
    };
    walk(container);
    expect(names).toEqual(["Save location chosen in the list", "Save location typed in the box"]);
  }, 5_000);
});
