import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R72 client-journey L4: /u asked nothing when the client closed or reloaded
 * while files were still being sent, and the rest never arrived. While they
 * send, the browser's close question is up; idle or done, nothing is.
 */

const { gate } = vi.hoisted(() => ({ gate: { hold: null as Promise<void> | null } }));
vi.mock("./send-file", async (importOriginal) => {
  const real = await importOriginal<typeof import("./send-file")>();
  return {
    ...real,
    sendClientFile: vi.fn(async () => {
      if (gate.hold) await gate.hold;
    }),
  };
});
vi.mock("@/components/ui/announcer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/announcer")>()),
  useAnnounce: () => () => {},
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { makeFocusable, type FocusDoc } from "@/lib/focusDom.testkit";
import { UPLOAD_LINK_LEAVE_MESSAGE, confirmLeaveIfUnsent } from "@/lib/leaveWarning";

import { UploadLinkForm } from "./upload-link-form";

let root: Root;
let container: FakeNode;
let winListeners: Map<string, unknown>;
let docListeners: Map<string, unknown>;
const confirm = vi.fn(() => false);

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
async function pickPhoto() {
  const input = find(container, (n) => n.attributes.id === "upload-link-files")!;
  await act(async () => {
    props(input).onChange({ target: { files: [new File(["x"], "beach.jpg", { type: "image/jpeg", lastModified: 1 })], value: "" } });
  });
}
async function send() {
  const form = find(container, (n) => n.nodeName === "FORM")!;
  await act(async () => {
    void props(form).onSubmit({ preventDefault() {}, nativeEvent: { submitter: null }, currentTarget: form });
  });
  await settle();
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  makeFocusable(made.doc as unknown as FocusDoc);
  winListeners = new Map();
  docListeners = new Map();
  vi.stubGlobal("document", made.doc);
  const view = made.doc.defaultView as unknown as Record<string, unknown>;
  Object.assign(view, {
    requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    location: { href: "http://localhost/u/t" },
    confirm,
    addEventListener: (type: string, fn: unknown) => winListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (winListeners.get(type) === fn) winListeners.delete(type);
    },
  });
  Object.assign(made.doc, {
    addEventListener: (type: string, fn: unknown) => docListeners.set(type, fn),
    removeEventListener: (type: string, fn: unknown) => {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
  });
  vi.stubGlobal("window", view);
  vi.stubGlobal("requestAnimationFrame", view.requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", view.cancelAnimationFrame);
  URL.createObjectURL = () => "blob:preview";
  URL.revokeObjectURL = () => {};
  gate.hold = null;
  confirm.mockClear();
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(UploadLinkForm, { token: "t" }));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("/u: the close question while files are being sent", () => {
  it("idle, even with a file picked: nothing is up", async () => {
    await pickPhoto();
    expect(winListeners.has("beforeunload")).toBe(false);
    expect(docListeners.has("click")).toBe(false);
  });

  it("sending: beforeunload is up, in the client's words; done: it is gone", async () => {
    let release = () => {};
    gate.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await pickPhoto();
    await send();
    expect(winListeners.has("beforeunload")).toBe(true);
    expect(docListeners.has("click")).toBe(false);
    expect(confirmLeaveIfUnsent()).toBe(false);
    expect(confirm).toHaveBeenCalledWith(UPLOAD_LINK_LEAVE_MESSAGE);
    release();
    await settle();
    expect(container.textContent).toContain("1 file arrived. Thank you.");
    expect(winListeners.has("beforeunload")).toBe(false);
  }, 10_000);
});
