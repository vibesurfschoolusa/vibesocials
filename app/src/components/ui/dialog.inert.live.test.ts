import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-K 1 (simplified): every dialog was aria-modal, and VoiceOver hides all
 * outside an aria-modal dialog, the toast stack and the page's announcer
 * region too, so a message raised while a dialog was open (the Queue's Edit
 * refusals, a confirm's toast, Choose from Media's counts) was likely never
 * spoken. The Dialog now makes the rest of <body> inert instead, except the
 * live layers, and drops aria-modal: each toast or announcement is said once,
 * by its own element. Rendered into <body>, as the root layout does.
 */

vi.mock("next/navigation", () => ({ usePathname: () => "/queue" }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { AnnouncerProvider, useAnnounce } from "./announcer";
import { ConfirmDialog, Dialog, DialogTitle, type DialogProps } from "./dialog";
import { ToastProvider, useToast } from "./toast";

let root: Root;
let body: FakeNode;
let toast: ReturnType<typeof useToast>;
let announce: (text: string) => void;

function Grab() {
  const toastApi = useToast();
  const announceApi = useAnnounce();
  useEffect(() => {
    toast = toastApi;
    announce = announceApi;
  });
  return null;
}

function findAll(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) findAll(child, test, hits);
  return hits;
}
const find = (node: FakeNode, test: (n: FakeNode) => boolean) => findAll(node, test)[0] ?? null;
const text = (node: FakeNode | null) => (node ? (node.textContent as string) : null);
const cls = (n: FakeNode) => (typeof n.attributes?.class === "string" ? n.attributes.class : "");
/** Inert itself or inside an inert part. */
function inInert(node: FakeNode): boolean {
  for (let at: FakeNode | null = node; at; at = at.parentNode) if (at.attributes && "inert" in at.attributes) return true;
  return false;
}
const app = () => find(body, (n) => n.attributes?.id === "app")!;
const panel = (title: string) => find(body, (n) => n.attributes?.role === "dialog" && text(n)!.includes(title))!;
/** A dialog's layer: its child of <body>. */
const layerOf = (node: FakeNode) => {
  let at = node;
  while (at.parentNode && at.parentNode !== body) at = at.parentNode;
  return at;
};
const toaster = () => find(body, (n) => cls(n).includes("pointer-events-none fixed"))!;
const alertsSaying = (message: string) => findAll(body, (n) => n.attributes?.role === "alert" && text(n)!.includes(message));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  body = made.doc.body as FakeNode;
  body.childNodes = [];
  const doc = made.doc as unknown as { createElement: (tag: string) => FakeNode; activeElement: unknown };
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const node = create(tag);
    return Object.assign(node, {
      focus() {
        doc.activeElement = node;
      },
      querySelector: () => find(node, (n) => n.nodeName === "BUTTON"),
      querySelectorAll: () => findAll(node, (n) => n.nodeName === "BUTTON"),
    });
  };
  vi.stubGlobal("window", { ...(made.doc.defaultView as object), setTimeout, clearTimeout });
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("HTMLElement", class {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = createRoot(body as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function tree(edit: boolean, confirm = false): ReactNode {
  return createElement(
    AnnouncerProvider,
    null,
    createElement(
      ToastProvider,
      null,
      createElement(Grab),
      createElement("div", { id: "app" }, createElement("main", null, createElement("button", null, "Edit"))),
      createElement(
        Dialog,
        { open: edit, onOpenChange: () => {} } as Omit<DialogProps, "children"> as DialogProps,
        createElement(DialogTitle, null, "Edit post"),
        createElement("button", null, "Save"),
        createElement(ConfirmDialog, { open: confirm, onOpenChange: () => {}, title: "Delete this draft?", onConfirm: () => {} }),
      ),
    ),
  );
}
async function show(edit: boolean, confirm = false) {
  await act(async () => root.render(tree(edit, confirm)));
}

const REFUSAL = "That time has passed. Choose a later time, then press Save.";

describe("while a dialog is open", () => {
  it("the page behind it is inert and the dialog is not; after it closes nothing is", async () => {
    await show(true);
    expect(inInert(app())).toBe(true);
    expect(inInert(panel("Edit post"))).toBe(false);
    expect(panel("Edit post").attributes["aria-modal"]).toBeUndefined();
    await show(false);
    expect(findAll(body, (n) => Boolean(n.attributes) && "inert" in n.attributes)).toEqual([]);
  });

  it("a toast raised then is in a live region outside every inert part, said by its own element", async () => {
    await show(true);
    await act(async () => toast.error(REFUSAL));

    const alerts = alertsSaying(REFUSAL);
    expect(alerts).toHaveLength(1);
    expect(inInert(alerts[0])).toBe(false);
    expect(toaster().attributes["aria-live"]).toBe("polite");
    expect(toaster().parentNode).toBe(body);
  });

  it("an announcement is said in the page's region, which is outside every inert part", async () => {
    await show(true);
    await act(async () => {
      announce("Showing 4 photos and videos.");
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    const region = find(body, (n) => n.attributes?.["aria-live"] === "polite" && cls(n).includes("sr-only"))!;
    expect(text(region)).toBe("Showing 4 photos and videos.");
    expect(inInert(region)).toBe(false);
  });

  it("an element made inert by someone else stays inert after the dialog closes", async () => {
    await show(false);
    app().attributes.inert = "";
    await show(true);
    await show(false);
    expect("inert" in app().attributes).toBe(true);
  });
});

describe("a confirm over a dialog", () => {
  it("makes the dialog under it inert, and gives it back when it closes", async () => {
    await show(true);
    await show(true, true);
    expect(inInert(panel("Edit post"))).toBe(true);
    expect(inInert(panel("Delete this draft?"))).toBe(false);
    expect(inInert(app())).toBe(true);

    await show(true, false);
    expect(inInert(panel("Edit post"))).toBe(false);
    expect(inInert(app())).toBe(true);
    expect(layerOf(panel("Edit post")).parentNode).toBe(body);
  });
});

describe("a dialog that closes right after an error toast", () => {
  it("in the same commit: the toast's element exists once, outside, in the live stack", async () => {
    await show(true);
    await act(async () => {
      toast.error(REFUSAL);
      root.render(tree(false));
    });
    const alerts = alertsSaying(REFUSAL);
    expect(alerts).toHaveLength(1);
    expect(inInert(alerts[0])).toBe(false);
    expect(toaster().attributes["aria-live"]).toBe("polite");
  });

  it("in a later commit: the same", async () => {
    await show(true);
    await act(async () => toast.error(REFUSAL));
    await show(false);
    const alerts = alertsSaying(REFUSAL);
    expect(alerts).toHaveLength(1);
    expect(inInert(alerts[0])).toBe(false);
    expect(toaster().attributes["aria-live"]).toBe("polite");
  });
});

// The live layers must stay children of <body>, beside the app, as this test renders them.
describe("where the live layers sit", () => {
  const read = (file: string) => readFileSync(path.join(__dirname, "..", "..", file), "utf8");

  it("the root layout puts the announcer straight in <body>, around the app", () => {
    expect(read("app/layout.tsx")).toMatch(/<ServiceWorkerRegistration \/>\s*(\{\/\*[\s\S]*?\*\/\}\s*)*<AnnouncerProvider>\s*<AppSessionProvider>\s*(\{\/\*[\s\S]*?\*\/\}\s*)*<AppShell/);
  });

  it("the app shell's outermost element is the toast provider, so the stack is a child of <body>", () => {
    const shell = read("components/shell/app-shell.tsx");
    const at = shell.indexOf("export function AppShell");
    expect(shell.slice(at, shell.indexOf("function AuthenticatedShell", at))).toMatch(/return \(\s*<ToastProvider>/);
  });
});
