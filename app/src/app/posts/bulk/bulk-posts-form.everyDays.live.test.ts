import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R78-W: typing 0, -1 or 2.5 (or nothing) into "One every N days" was silently
 * ignored while the field kept showing it. The field now says what it takes,
 * and the rows keep the last spacing that worked.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, refresh() {} }) }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({ connections: [{ platform: "x", connected: true }], loading: false, error: null, reload: () => {} }),
}));
vi.mock("@/lib/prepareUploadFile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/prepareUploadFile")>()),
  prepareUploadFile: (file: File) => Promise.resolve(file),
}));
vi.mock("@vercel/blob/client", () => ({
  upload: (key: string) => Promise.resolve({ url: `https://blob.example/${key}` }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import { toDateTimeLocalValue } from "@/lib/scheduling";
import { BulkPostsForm } from "./bulk-posts-form";

const HINT = "Use a whole number of days, 1 or more.";

let root: Root;
let container: FakeNode;
let slots: { day: number; time: string }[];

const fetchMock = vi.fn(async (input: unknown) => {
  if (String(input).startsWith("/api/posts/scheduled-times")) return Response.json({ times: [], slots });
  return Response.json({});
});

function findAll(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) findAll(child, test, hits);
  return hits;
}

function props(node: FakeNode): Record<string, (arg?: unknown) => unknown> & { value?: string } {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, (arg?: unknown) => unknown> & { value?: string };
}

function byId(id: string): FakeNode {
  const hit = findAll(container, (n) => n.attributes?.id === id)[0];
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}

function rowTimes(): string[] {
  return findAll(container, (n) => n.nodeName === "LI" && findAll(n, (m) => m.nodeName === "TEXTAREA").length > 0).map(
    (row) => {
      const input = findAll(row, (n) => n.nodeName === "INPUT" && props(n)?.type === ("datetime-local" as never))[0];
      return input ? String(props(input).value) : "none";
    },
  );
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function run(step: () => unknown) {
  await act(async () => {
    void step();
  });
  await settle();
}

const type = (id: string, value: string) => run(() => props(byId(id)).onChange({ target: { value } }));
const blur = (id: string) => run(() => props(byId(id)).onBlur());

function postingTimesBox(): FakeNode {
  return findAll(
    container,
    (n) => n.nodeName === "INPUT" && props(n)?.type === ("checkbox" as never) && String(n.parentNode?.textContent).includes("Use my posting times"),
  )[0]!;
}

const photo = (name: string) => new File([name], `${name}.jpg`, { type: "image/jpeg" });

const at = (day: number) => toDateTimeLocalValue(new Date(2030, 5, day, 9, 0));

async function mountWithThreePhotos() {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(BulkPostsForm, { workspaceId: "ws-1" })));
  });
  await settle();
  await run(() => props(byId("bulk-ai-captions")).onChange({ target: { checked: false } }));
  await run(() => props(byId("bulk-files")).onChange({ target: { files: [photo("a"), photo("b"), photo("c")] } }));
  await type("bulk-first-day", "2030-06-20");
  await type("bulk-time", "09:00");
  await type("bulk-every", "2");
}

function hintShown(): boolean {
  return findAll(container, (n) => n.nodeName === "P" && n.textContent === HINT).length > 0;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2030, 5, 10, 11, 45));
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("requestAnimationFrame", (step: () => void) => setTimeout(step, 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  slots = [];
  root = createRoot(container as unknown as Element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("One every N days", () => {
  it.each(["0", "-1", "2.5", "abc"])("%j: says what it takes and keeps the last spacing that worked", async (text) => {
    await mountWithThreePhotos();
    expect(rowTimes()).toEqual([at(20), at(22), at(24)]);
    expect(hintShown()).toBe(false);

    await type("bulk-every", text);
    expect(props(byId("bulk-every")).value).toBe(text);
    expect(hintShown()).toBe(true);
    expect(props(byId("bulk-every"))["aria-invalid"]).toBe(true);
    expect(props(byId("bulk-every"))["aria-describedby"]).toBe("bulk-every-hint");
    expect(byId("bulk-every-hint").textContent).toBe(HINT);

    // A later change still spreads the rows two days apart.
    await type("bulk-first-day", "2030-06-21");
    expect(rowTimes()).toEqual([at(21), at(23), at(25)]);
  }, 15_000);

  it("400 is a spacing: the rows move and nothing is said", async () => {
    await mountWithThreePhotos();
    await type("bulk-every", "400");
    expect(hintShown()).toBe(false);
    expect(props(byId("bulk-every"))["aria-invalid"]).toBeFalsy();
    expect(rowTimes()).toEqual([at(20), at(420), at(820)]);
  }, 15_000);
});

// R78-W fix round 1: the line shows only when it helps. Not while the field is
// switched off by posting times, and not while the field is merely empty
// during retyping (only once the person leaves it empty).
describe("One every N days: when the line shows", () => {
  const hintState = () => ({
    hint: hintShown(),
    invalid: props(byId("bulk-every"))["aria-invalid"] ?? false,
    describedBy: props(byId("bulk-every"))["aria-describedby"] ?? null,
  });
  const SHOWN = { hint: true, invalid: true, describedBy: "bulk-every-hint" };
  const HIDDEN = { hint: false, invalid: false, describedBy: null };

  it("follows posting times, retyping and leaving the field", async () => {
    slots = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, time: "12:00" }));
    await mountWithThreePhotos();

    await type("bulk-every", "0");
    expect(hintState()).toEqual(SHOWN);

    await run(() => props(postingTimesBox()).onChange({ target: { checked: true } }));
    expect(props(byId("bulk-every")).disabled).toBe(true);
    expect(hintState()).toEqual(HIDDEN);

    await run(() => props(postingTimesBox()).onChange({ target: { checked: false } }));
    expect(props(byId("bulk-every")).value).toBe("0");
    expect(hintState()).toEqual(SHOWN);

    await type("bulk-every", "");
    expect(hintState()).toEqual(HIDDEN);

    await blur("bulk-every");
    expect(hintState()).toEqual(SHOWN);

    await type("bulk-every", "3");
    expect(hintState()).toEqual(HIDDEN);
    expect(rowTimes()).toEqual([at(20), at(23), at(26)]);
  }, 15_000);

  it("an empty field keeps the last spacing that worked", async () => {
    await mountWithThreePhotos();
    await type("bulk-every", "");
    expect(hintState()).toEqual(HIDDEN);
    await type("bulk-first-day", "2030-06-21");
    expect(rowTimes()).toEqual([at(21), at(23), at(25)]);
  }, 15_000);
});
