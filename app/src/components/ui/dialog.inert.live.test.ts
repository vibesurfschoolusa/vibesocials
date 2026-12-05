import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-K 1: every dialog was aria-modal, and VoiceOver hides all outside an
 * aria-modal dialog, the toast stack and the page's announcer region too, so a
 * message raised while a dialog was open (the Queue's Edit refusals, a
 * confirm's toast, Choose from Media's counts) was likely never spoken. The
 * Dialog drops aria-modal; while one is open the app's own content root
 * (data-app-root) and the open dialogs below the topmost are inert, and
 * nothing else under <body> is touched. Rendered into <body>, as the root
 * layout does, beside an extension's node and Next's route announcer.
 */

vi.mock("next/navigation", () => ({ usePathname: () => "/queue" }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { AnnouncerProvider, useAnnounce } from "./announcer";
import { ConfirmDialog, Dialog, DialogTitle, type DialogProps } from "./dialog";
import { ToastProvider, useToast } from "./toast";

let root: Root;
let body: FakeNode;
let doc: { createElement: (tag: string) => FakeNode; activeElement: unknown };
let toast: ReturnType<typeof useToast>;
let announce: (text: string) => void;
/** What a browser extension (a password manager) and Next put under <body>. */
let extension: FakeNode;
let routeAnnouncer: FakeNode;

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
const isInert = (n: FakeNode) => Boolean(n.attributes) && "inert" in n.attributes;
/** Inert itself or inside an inert part. */
function inInert(node: FakeNode): boolean {
  for (let at: FakeNode | null = node; at; at = at.parentNode) if (isInert(at)) return true;
  return false;
}
const app = () => find(body, (n) => n.attributes?.["data-app-root"] !== undefined)!;
const panel = (title: string) => find(body, (n) => n.attributes?.role === "dialog" && text(n)!.includes(title));
const button = (name: string) => find(body, (n) => n.nodeName === "BUTTON" && text(n) === name)!;
const toaster = () => find(body, (n) => cls(n).includes("pointer-events-none fixed"))!;
const alertsSaying = (message: string) => findAll(body, (n) => n.attributes?.role === "alert" && text(n)!.includes(message));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  body = made.doc.body as FakeNode;
  body.childNodes = [];
  doc = made.doc as unknown as typeof doc;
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
  // React warns about a root on <body>; this test needs the layout's shape.
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = createRoot(body as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Added after React's first commit, as an extension and Next add theirs. */
function addOutsiders() {
  extension = doc.createElement("div");
  extension.attributes["data-password-manager"] = "";
  routeAnnouncer = doc.createElement("next-route-announcer");
  body.appendChild(extension);
  body.appendChild(routeAnnouncer);
}

type Open = { edit?: boolean; confirm?: boolean; other?: boolean };
function tree({ edit = false, confirm = false, other = false }: Open): ReactNode {
  const props = (open: boolean) => ({ open, onOpenChange: () => {} }) as Omit<DialogProps, "children"> as DialogProps;
  return createElement(
    AnnouncerProvider,
    null,
    createElement(
      ToastProvider,
      null,
      createElement(Grab),
      createElement("div", { "data-app-root": "", className: "contents" }, createElement("main", null, createElement("button", null, "Edit"))),
      createElement(
        Dialog,
        props(edit),
        createElement(DialogTitle, null, "Edit post"),
        createElement("button", null, "Save"),
        createElement(ConfirmDialog, { open: confirm, onOpenChange: () => {}, title: "Delete this draft?", onConfirm: () => {} }),
      ),
      createElement(Dialog, props(other), createElement(DialogTitle, null, "Choose from Media"), createElement("button", null, "Add")),
    ),
  );
}
async function show(open: Open) {
  await act(async () => root.render(tree(open)));
}

const REFUSAL = "That time has passed. Choose a later time, then press Save.";

describe("while a dialog is open", () => {
  it("the app's content root is inert, and released when it closes; the dialog has no aria-modal", async () => {
    await show({});
    expect(isInert(app())).toBe(false);
    await show({ edit: true });
    expect(isInert(app())).toBe(true);
    expect(inInert(panel("Edit post")!)).toBe(false);
    expect(panel("Edit post")!.attributes["aria-modal"]).toBeUndefined();
    await show({});
    expect(findAll(body, isInert)).toEqual([]);
  });

  it("an extension's node and Next's route announcer under <body> are never touched", async () => {
    await show({});
    addOutsiders();
    await show({ edit: true });
    expect(isInert(extension)).toBe(false);
    expect(isInert(routeAnnouncer)).toBe(false);
    await show({ edit: true, confirm: true });
    expect(isInert(extension)).toBe(false);
    expect(isInert(routeAnnouncer)).toBe(false);
  });

  it("a toast raised then is in the live stack, outside every inert part, said by its own element", async () => {
    await show({ edit: true });
    await act(async () => toast.error(REFUSAL));
    const alerts = alertsSaying(REFUSAL);
    expect(alerts).toHaveLength(1);
    expect(inInert(alerts[0])).toBe(false);
    expect(toaster().attributes["aria-live"]).toBe("polite");
  });

  it("an announcement is said in the page's region, outside every inert part", async () => {
    await show({ edit: true });
    await act(async () => {
      announce("Showing 4 photos and videos.");
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    const region = find(body, (n) => n.attributes?.["aria-live"] === "polite" && cls(n).includes("sr-only"))!;
    expect(text(region)).toBe("Showing 4 photos and videos.");
    expect(inInert(region)).toBe(false);
  });

  it("an element made inert by someone else stays inert after the dialog closes", async () => {
    await show({});
    app().attributes.inert = "";
    await show({ edit: true });
    await show({});
    expect(isInert(app())).toBe(true);
  });
});

describe("dialogs over dialogs", () => {
  it("a confirm makes the dialog under it inert and gives it back when it closes", async () => {
    await show({ edit: true });
    await show({ edit: true, confirm: true });
    expect(inInert(panel("Edit post")!)).toBe(true);
    expect(inInert(panel("Delete this draft?")!)).toBe(false);
    expect(isInert(app())).toBe(true);
    await show({ edit: true });
    expect(inInert(panel("Edit post")!)).toBe(false);
    expect(isInert(app())).toBe(true);
    await show({});
    expect(findAll(body, isInert)).toEqual([]);
  });

  it("the lower one closing first: the top one stays usable, and all is released after", async () => {
    await show({ edit: true });
    await show({ edit: true, other: true });
    expect(inInert(panel("Edit post")!)).toBe(true);
    await show({ other: true });
    expect(inInert(panel("Choose from Media")!)).toBe(false);
    expect(isInert(app())).toBe(true);
    await show({});
    expect(findAll(body, isInert)).toEqual([]);
  });

  it("two dialogs opened in one commit: the later is on top and has focus, the other is inert", async () => {
    await show({});
    await show({ edit: true, other: true });
    expect(inInert(panel("Choose from Media")!)).toBe(false);
    expect(doc.activeElement).toBe(button("Add"));
    expect(inInert(panel("Edit post")!)).toBe(true);
    await show({});
    expect(findAll(body, isInert)).toEqual([]);
  });
});

describe("a dialog that closes right after an error toast", () => {
  it("in the same commit: the toast's element exists once, outside, in the live stack", async () => {
    await show({ edit: true });
    await act(async () => {
      toast.error(REFUSAL);
      root.render(tree({}));
    });
    const alerts = alertsSaying(REFUSAL);
    expect(alerts).toHaveLength(1);
    expect(inInert(alerts[0])).toBe(false);
  });

  it("in a later commit: the same", async () => {
    await show({ edit: true });
    await act(async () => toast.error(REFUSAL));
    await show({});
    const alerts = alertsSaying(REFUSAL);
    expect(alerts).toHaveLength(1);
    expect(inInert(alerts[0])).toBe(false);
  });
});

// The live layers must stay outside the app's content root, as this test renders them.
describe("where the live layers sit", () => {
  const read = (file: string) => readFileSync(path.join(__dirname, "..", "..", file), "utf8");

  it("the announcer's region is rendered by the root layout around the app shell", () => {
    expect(read("app/layout.tsx")).toMatch(/<AnnouncerProvider>\s*<AppSessionProvider>\s*(\{\/\*[\s\S]*?\*\/\}\s*)*<AppShell/);
  });

  it("the app shell's content root is inside the toast provider, so the stack is outside it", () => {
    const shell = read("components/shell/app-shell.tsx");
    const at = shell.indexOf("export function AppShell");
    expect(shell.slice(at, shell.indexOf("function AuthenticatedShell", at))).toMatch(
      /return \(\s*<ToastProvider>\s*<div data-app-root="" className="contents">/,
    );
  });
});
