import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-K 1: every dialog is aria-modal and sits under <body>, and VoiceOver
 * treats what is outside an aria-modal dialog as hidden. The toasts and the
 * page's one announcer region are outside every dialog, so a message raised
 * while a dialog was open (the Queue's Edit refusals, a confirm's toast,
 * Choose from Media's loading line and counts) was likely never spoken. While
 * a dialog is open they are now said in its own live regions; the toast still
 * shows where it always did.
 */

vi.mock("next/navigation", () => ({ usePathname: () => "/queue" }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { AnnouncerProvider, useAnnounce } from "./announcer";
import { Dialog, DialogTitle, type DialogProps } from "./dialog";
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

function find(node: FakeNode, test: (n: FakeNode) => boolean): FakeNode | null {
  if (test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}
const text = (node: FakeNode | null) => (node ? (node.textContent as string) : null);
const isDialog = (n: FakeNode) => n.attributes?.role === "dialog";
const live = (urgency: string) => (n: FakeNode) => n.attributes?.["aria-live"] === urgency;
/** The toast stack: the fixed layer outside every dialog. */
const isToaster = (n: FakeNode) => typeof n.attributes?.class === "string" && n.attributes.class.includes("pointer-events-none fixed");

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  body = made.doc.body as FakeNode;
  // The Dialog looks for its first control and moves focus; the fake page has neither.
  const fakeDoc = made.doc as unknown as { createElement: (tag: string) => FakeNode };
  const create = fakeDoc.createElement.bind(fakeDoc);
  fakeDoc.createElement = (tag: string) =>
    Object.assign(create(tag), { querySelector: () => null, querySelectorAll: () => [], focus() {} });
  vi.stubGlobal("window", { ...(made.doc.defaultView as object), setTimeout, clearTimeout });
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("HTMLElement", class {});
  root = createRoot(made.container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function show(open: boolean) {
  await act(async () => {
    root.render(
      createElement(
        AnnouncerProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(Grab),
          // The title is passed as a child; the props' type asks for it there too.
          createElement(Dialog, { open, onOpenChange: () => {} } as Omit<DialogProps, "children"> as DialogProps, createElement(DialogTitle, null, "Edit post")),
        ),
      ),
    );
  });
}

/** Past the announcers' 100 ms gap between emptying a region and filling it. */
async function said(run: () => void) {
  await act(async () => {
    run();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

const REFUSAL = "That time has passed. Choose a later time, then press Save.";

describe("a toast raised while a dialog is open", () => {
  it("is said in the dialog's own assertive live region, and still shows in the toast stack", async () => {
    await show(true);
    await said(() => toast.error(REFUSAL));

    const dialog = find(body, isDialog)!;
    expect(text(find(dialog, live("assertive")))).toBe(REFUSAL);
    const toaster = find(body, isToaster)!;
    expect(text(toaster)).toContain(REFUSAL);
    // The stack's own region stays quiet for it.
    expect(toaster.attributes["aria-live"]).toBe("off");
  }, 5_000);

  it("a success is said politely there", async () => {
    await show(true);
    await said(() => toast.success("Saved."));

    expect(text(find(find(body, isDialog)!, live("polite")))).toBe("Saved.");
  }, 5_000);
});

describe("a toast with no dialog open", () => {
  it("is said by the toast stack, as before", async () => {
    await show(false);
    await said(() => toast.error(REFUSAL));

    expect(find(body, isDialog)).toBeNull();
    const toaster = find(body, isToaster)!;
    expect(toaster.attributes["aria-live"]).toBe("polite");
    expect(text(find(toaster, (n) => n.attributes?.role === "alert"))).toContain(REFUSAL);
  }, 5_000);
});

describe("an announcement while a dialog is open", () => {
  it("is said in the dialog's polite region, not the page's", async () => {
    await show(true);
    await said(() => announce("Showing 4 photos and videos."));

    const dialog = find(body, isDialog)!;
    expect(text(find(dialog, live("polite")))).toBe("Showing 4 photos and videos.");
    const pageRegion = find(body, (n) => live("polite")(n) && !find(dialog, (d) => d === n) && !isToaster(n));
    expect(text(pageRegion)).toBe("");
  }, 5_000);

  it("with no dialog, the page's region says it", async () => {
    await show(false);
    await said(() => announce("Showing 4 photos and videos."));

    const pageRegion = find(body, (n) => live("polite")(n) && !isToaster(n));
    expect(text(pageRegion)).toBe("Showing 4 photos and videos.");
  }, 5_000);
});

// R96-K fix round 1: the Queue's Edit Save and a ConfirmDialog toast and then
// close at once, before the dialog's region is filled (100 ms later).
describe("a dialog that closes right after a toast", () => {
  it("hands the message to the page's region, where it is said once", async () => {
    await show(true);
    await act(async () => {
      toast.error(REFUSAL);
    });
    await show(false);
    await said(() => {});

    expect(find(body, isDialog)).toBeNull();
    const pageRegion = find(body, (n) => live("polite")(n) && !isToaster(n))!;
    expect(text(pageRegion)).toBe(REFUSAL);
    // The toast stack shows it but does not say it again.
    const toaster = find(body, isToaster)!;
    expect(text(toaster)).toContain(REFUSAL);
  }, 5_000);

  it("a message already placed in the dialog is not said again outside", async () => {
    await show(true);
    await said(() => toast.error(REFUSAL));
    await show(false);
    await said(() => {});

    expect(text(find(body, (n) => live("polite")(n) && !isToaster(n)))).toBe("");
  }, 5_000);
});

// R96-K fix round 1: the stack is quiet only while a dialog is open.
describe("the toast stack after the dialog closes", () => {
  it("is live again at once, while the toast said in the dialog still shows", async () => {
    await show(true);
    await said(() => toast.error(REFUSAL));
    await show(false);

    const toaster = find(body, isToaster)!;
    expect(text(toaster)).toContain(REFUSAL);
    expect(toaster.attributes["aria-live"]).toBe("polite");
    await said(() => toast.error("The post was not deleted. Try again in a minute."));
    expect(text(find(toaster, (n) => n.attributes?.role === "alert" && text(n)!.includes("not deleted")))).toContain("not deleted");
  }, 5_000);
});
