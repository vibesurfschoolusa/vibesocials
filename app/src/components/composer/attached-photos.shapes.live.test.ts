import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { AttachedPhotos, type AttachedPhoto } from "./attached-photos";

/** Review 27 Dec 2026: Create says when Instagram will cut into a set of mixed shapes. */

let root: Root;
let container: FakeNode;

const photo = (key: string): AttachedPhoto => ({
  key,
  file: new File(["x"], `${key}.jpg`, { type: "image/jpeg" }),
  status: "uploaded",
  progress: 0,
  blob: { url: `https://b.example/${key}.jpg`, filename: `${key}.jpg`, mimeType: "image/jpeg", sizeBytes: 1 },
  error: null,
});

function images(node: FakeNode, hits: FakeNode[] = []): FakeNode[] {
  if (node.tagName === "IMG") hits.push(node);
  for (const child of node.childNodes) images(child, hits);
  return hits;
}

async function show(photos: AttachedPhoto[], toInstagram: boolean) {
  const nothing = () => {};
  await act(async () => {
    root.render(
      createElement(AttachedPhotos, {
        photos,
        toInstagram,
        onRemove: nothing,
        onMove: nothing,
        onRetry: nothing,
        onAltText: nothing,
        writeDescription: async () => ({ ok: false, error: "" }),
      } as unknown as Parameters<typeof AttachedPhotos>[0]),
    );
  });
}

/** The browser finished loading tile `index`'s photo. */
async function loaded(index: number, naturalWidth: number, naturalHeight: number) {
  const image = images(container)[index];
  const key = Object.keys(image).find((k) => k.startsWith("__reactProps$")) as string;
  await act(async () => {
    (image[key] as { onLoad(event: unknown): void }).onLoad({ currentTarget: { naturalWidth, naturalHeight } });
  });
}

const NOTE = "Instagram crops every photo to the shape of the first one, so part of 1 photo will be cut off.";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.spyOn(URL, "createObjectURL").mockImplementation((file) => `blob:${(file as File).name}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AttachedPhotos on Instagram", () => {
  it("warns once an upright and a wide photo have loaded, and stops when the odd one goes", async () => {
    await show([photo("a"), photo("b")], true);
    await loaded(0, 3024, 4032);
    expect(container.textContent).not.toContain("Instagram crops");
    await loaded(1, 4032, 3024);
    expect(container.textContent).toContain(NOTE);
    await show([photo("a")], true);
    expect(container.textContent).not.toContain("Instagram crops");
  });

  it("says nothing for photos of one shape, or when Instagram isn't chosen", async () => {
    await show([photo("a"), photo("b")], true);
    await loaded(0, 3024, 4032);
    await loaded(1, 1080, 1920);
    expect(container.textContent).not.toContain("Instagram crops");
    await loaded(1, 4032, 3024);
    await show([photo("a"), photo("b")], false);
    expect(container.textContent).not.toContain("Instagram crops");
  });
});
