import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-K fix round 1: the focus keeper may put focus on a dialog's title
 * (tabIndex -1). Shift+Tab from there went out of the dialog, as it once did
 * from the panel itself; it now goes to the dialog's last control.
 */

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { Dialog, DialogTitle, type DialogProps } from "./dialog";

let root: Root;
let doc: Record<string, unknown> & { activeElement: unknown; body: FakeNode };
let keydown: ((event: { key: string; shiftKey: boolean; preventDefault: () => void }) => void) | null;

function findAll(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) findAll(child, test, hits);
  return hits;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  doc = made.doc as typeof doc;
  keydown = null;
  doc.addEventListener = (type: string, listener: typeof keydown) => {
    if (type === "keydown") keydown = listener;
  };
  const create = (doc.createElement as (tag: string) => FakeNode).bind(doc);
  doc.createElement = (tag: string) => {
    const node: FakeNode = create(tag);
    return Object.assign(node, {
      focus() {
        doc.activeElement = node;
      },
      // The panel's controls in page order: the buttons.
      querySelector: () => findAll(node, (n) => n.nodeName === "BUTTON")[0] ?? null,
      querySelectorAll: () => findAll(node, (n) => n.nodeName === "BUTTON"),
    });
  };
  vi.stubGlobal("window", { ...(doc.defaultView as object), setTimeout, clearTimeout });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("Node", { [Symbol.hasInstance]: (value: unknown) => typeof value === "object" && value !== null && "nodeType" in value });
  root = createRoot(made.container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("the dialog's focus trap", () => {
  it("Shift+Tab from the title goes to the dialog's last control", async () => {
    await act(async () => {
      root.render(
        createElement(
          Dialog,
          { open: true, onOpenChange: () => {} } as Omit<DialogProps, "children"> as DialogProps,
          createElement(DialogTitle, null, "Choose from Media"),
          createElement("button", null, "Cancel"),
          createElement("button", null, "Add"),
        ),
      );
    });
    const title = findAll(doc.body, (n) => n.nodeName === "H2")[0]!;
    const [, add] = findAll(doc.body, (n) => n.nodeName === "BUTTON");
    doc.activeElement = title;
    const preventDefault = vi.fn();
    keydown!({ key: "Tab", shiftKey: true, preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(doc.activeElement).toBe(add);
  }, 5_000);
});

// R96-K: the trap and Escape are unchanged by the inert background.
describe("the dialog's focus trap and Escape", () => {
  async function open(onOpenChange: (open: boolean) => void) {
    await act(async () => {
      root.render(
        createElement(
          Dialog,
          { open: true, onOpenChange } as Omit<DialogProps, "children"> as DialogProps,
          createElement(DialogTitle, null, "Choose from Media"),
          createElement("button", null, "Cancel"),
          createElement("button", null, "Add"),
        ),
      );
    });
    return findAll(doc.body, (n) => n.nodeName === "BUTTON");
  }

  it("Tab from the last control goes to the first; Shift+Tab from the first to the last", async () => {
    const [cancel, add] = await open(() => {});
    doc.activeElement = add;
    keydown!({ key: "Tab", shiftKey: false, preventDefault: vi.fn() });
    expect(doc.activeElement).toBe(cancel);
    keydown!({ key: "Tab", shiftKey: true, preventDefault: vi.fn() });
    expect(doc.activeElement).toBe(add);
  }, 5_000);

  it("Escape closes it", async () => {
    const onOpenChange = vi.fn();
    await open(onOpenChange);
    keydown!({ key: "Escape", shiftKey: false, preventDefault: vi.fn() });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  }, 5_000);
});
