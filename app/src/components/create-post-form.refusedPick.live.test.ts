import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R50 pages-b L1, R51 new-customer L1-L2, on the mounted Create page: a single
 * pick refused for the file itself (over 512 MB, 0 bytes) can never be added.
 * Its line comes from one stored state that only an attached file, a library
 * item, Remove all, a saved post or a newer refusal clears. No press stops for
 * it: the confirm dialog and the "without a photo" button already say so. A
 * pick that failed for the network keeps the lost-file notice and its stop.
 */

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
// The page's address; a test sets ?mediaItemId= to bring a library item in.
const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({ useSearchParams: () => nav.params }));
vi.mock("@/hooks/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useConnections")>()),
  useConnections: () => ({
    connections: conn.platforms.map((platform) => ({ platform, connected: true })),
    loading: false,
    error: null,
    reload: () => {},
  }),
}));
// x takes text alone; instagram does not.
const conn = vi.hoisted(() => ({ platforms: ["x"] as string[] }));
// The real preparation for the file refusals; `network` stands in for a converter that didn't download.
const prep = vi.hoisted(() => ({ network: false }));
vi.mock("@/lib/prepareUploadFile", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/prepareUploadFile")>();
  return {
    ...real,
    prepareUploadFile: (file: File) =>
      prep.network
        ? Promise.reject(new real.PrepareFileError("network", "The photo converter did not load. Check your connection, then choose it again."))
        : real.prepareUploadFile(file),
  };
});
vi.mock("@vercel/blob/client", () => ({
  upload: (key: string) => Promise.resolve({ url: `https://blob.example/${key}` }),
}));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import { ToastProvider } from "@/components/ui/toast";
import {
  CreatePostForm,
  FILE_LOST_FILE_ONLY_MESSAGE,
  FILE_LOST_MESSAGE,
  FILE_LOST_PRESS_TOAST,
  SHARE_LOST_TOAST,
  UNTOUCHED_SUBMIT_MESSAGE,
} from "./create-post-form";

let root: Root;
let container: FakeNode;
let body: FakeNode;
const calls: string[] = [];
const postBodies: Record<string, unknown>[] = [];

const fetchMock = vi.fn((input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  calls.push(url);
  if (url.startsWith("/api/tiktok/creator-info")) {
    return Promise.resolve(Response.json({
      creatorNickname: "Test creator",
      privacyLevelOptions: ["SELF_ONLY"],
      maxVideoPostDurationSec: 60,
    }));
  }
  if (url === "/api/posts") {
    postBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Promise.resolve(Response.json({ id: "job-1" }));
  }
  if (url.startsWith("/api/media/media-gone")) {
    return Promise.resolve(Response.json({ error: "Media item not found." }, { status: 404 }));
  }
  if (url.startsWith("/api/media/media-video")) {
    return Promise.resolve(
      Response.json({
        item: {
          id: "media-video",
          storageLocation: "https://blob.example/lesson.webm",
          originalFilename: "lesson.webm",
          mimeType: "video/webm",
          sizeBytes: 2048,
          baseCaption: "",
          perPlatformOverrides: null,
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      }),
    );
  }
  if (url.startsWith("/api/media/media-1")) {
    return Promise.resolve(
      Response.json({
        item: {
          id: "media-1",
          storageLocation: "https://blob.example/beach.jpg",
          originalFilename: "beach.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 1024,
          baseCaption: "",
          perPlatformOverrides: null,
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      }),
    );
  }
  if (url.startsWith("/api/posts/enhance-caption")) {
    return Promise.resolve(Response.json({ enhancedCaption: "Surf lesson today, the waves were great" }));
  }
  return Promise.resolve(Response.json({}));
});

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

function byId(id: string): FakeNode {
  const hit = find(container, (n) => n.attributes?.id === id);
  if (!hit) throw new Error(`no #${id}`);
  return hit;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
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

const pageSays = (text: string) => (body.textContent as string).includes(text);
/** The page's text without the toasts (they live under aria-live and fade). */
function textOutsideToasts(node: FakeNode): string {
  if (node.attributes?.["aria-live"]) return "";
  if (node.childNodes.length === 0) return String(node.textContent ?? "");
  return node.childNodes.map(textOutsideToasts).join("");
}
const lineSays = (text: string) => textOutsideToasts(body).includes(text);
/** Said in a toast, not on the page itself. */
const toastSays = (text: string) => pageSays(text) && !lineSays(text);
const pick = (...files: File[]) => run(() => props(byId("post-media")).onChange({ target: { files } }));
const typeCaption = (value: string) => run(() => props(byId("post-caption")).onChange({ target: { value } }));
function button(text: string): FakeNode {
  const hit = find(container, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === text);
  if (!hit) throw new Error(`no button ${text}`);
  return hit;
}
const chooseMode = (text: string) => run(() => props(button(text)).onClick());
const dialogShown = () => find(body, (n) => n.attributes?.role === "dialog") !== null;
function dialogButton(text: string): FakeNode {
  const dialog = find(body, (n) => n.attributes?.role === "dialog");
  const hit = dialog && find(dialog, (n) => n.nodeName === "BUTTON" && (n.textContent as string).trim() === text);
  if (!hit) throw new Error(`no dialog button ${text}`);
  return hit;
}
const submit = () => run(() => props(byId("create-post-form")).onSubmit({ preventDefault() {} }));

function sized(name: string, type: string, size: number): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

/** Tomorrow at 12:00 local, as a datetime-local value: always in the future. */
function tomorrowNoon(): string {
  const now = new Date(Date.now());
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T12:00`;
}

const TOO_LARGE = "This file is over 512 MB. Choose a shorter or smaller one.";
const EMPTY = "This file is empty (0 bytes). Choose another file.";

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  body = made.doc.body as FakeNode;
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
  Object.assign(made.doc.defaultView as object, {
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    // R111-N: the live address names what the page reads (the hand-off is taken only then).
    location: {
      get href() {
        const search = nav.params.toString();
        return `http://localhost/posts/new${search ? `?${search}` : ""}`;
      },
    },
    history: { state: null, replaceState() {} },
    setTimeout: (step: () => void, ms?: number) => setTimeout(step, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  const createNode = made.doc.createElement as (tag: string) => FakeNode;
  Object.assign(made.doc, {
    createElement: (tag: string) =>
      Object.assign(createNode(tag), {
        scrollIntoView() {},
        focus() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        // Schedule mode has a <select>; React reads its options when it mounts.
        ...(tag === "select" ? { options: [] } : {}),
      }),
  });
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("Node", class {});
  calls.length = 0;
  postBodies.length = 0;
  prep.network = false;
  conn.platforms = ["x"];
  nav.params = new URLSearchParams();
  root = createRoot(container as unknown as HTMLElement);
  await mount();
});

async function mount() {
  await act(async () => {
    root.render(createElement(ToastProvider, null, createElement(CreatePostForm, { workspaceId: "ws-1" })));
  });
  await settle();
}

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const BIG = () => sized("long.mp4", "video/mp4", 600 * 1024 * 1024);
/** A toast that offers a press to post without the file. */
const offersWithout = () => pageSays("to post without it");

describe("R51: a refused file is a stored line, not a one-press stop", () => {
  it.each([
    ["a 600 MB video", () => BIG(), TOO_LARGE],
    ["a 0-byte photo", () => new File([], "placeholder.jpg", { type: "image/jpeg" }), EMPTY],
  ])("%s: the refusal's own sentence stays, and nothing says Add it again", async (_name, file, sentence) => {
    await typeCaption("Surf lesson today");
    await pick(file());

    expect(lineSays(sentence)).toBe(true);
    expect(pageSays(FILE_LOST_MESSAGE)).toBe(false);
    expect(pageSays("Add it again")).toBe(false);
  });

  it("untouched page: the press gives the page's own refusal, and the refusal line stays", async () => {
    await pick(BIG());
    expect(lineSays(TOO_LARGE)).toBe(true);

    await submit();
    expect(lineSays(UNTOUCHED_SUBMIT_MESSAGE)).toBe(true);
    expect(offersWithout()).toBe(false);
    expect(lineSays(TOO_LARGE)).toBe(true);
    expect(calls).not.toContain("/api/posts");

    // A second press changes nothing either.
    await submit();
    expect(lineSays(TOO_LARGE)).toBe(true);
    expect(calls).not.toContain("/api/posts");
  });

  it("text page with no platform that takes text: the normal refusal, and no toast offers to post without the file", async () => {
    conn.platforms = ["instagram"];
    await mount();
    await typeCaption("Surf lesson today");
    await pick(BIG());

    await submit();
    expect(lineSays("None of your connected platforms can publish a post without a photo or video.")).toBe(true);
    expect(offersWithout()).toBe(false);
    expect(lineSays(TOO_LARGE)).toBe(true);
    expect(dialogShown()).toBe(false);
    expect(calls).not.toContain("/api/posts");
  });

  it.each([
    ["Publish now", "Publish without a photo"],
    ["Schedule", "Schedule without a photo"],
  ])("%s: the first press opens the confirm dialog, and confirming posts text only", async (mode, label) => {
    await typeCaption("Surf lesson today");
    await chooseMode(mode);
    if (mode === "Schedule") await run(() => props(byId("post-schedule")).onChange({ target: { value: tomorrowNoon() } }));
    await pick(BIG());
    expect(button(label)).toBeTruthy();

    await submit();
    expect(offersWithout()).toBe(false);
    expect(dialogShown()).toBe(true);
    await run(() => props(dialogButton(label)).onClick());
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].textOnly).toBe(true);
    expect(postBodies[0].blobUrl).toBeUndefined();
    // A saved post clears the line.
    expect(lineSays(TOO_LARGE)).toBe(false);
  });

  it("Draft: the first press saves text only", async () => {
    await typeCaption("Surf lesson today");
    await chooseMode("Save draft");
    await pick(BIG());
    expect(button("Save draft without a photo")).toBeTruthy();

    await submit();
    expect(offersWithout()).toBe(false);
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].textOnly).toBe(true);
  });

  it("Improve caption keeps the refusal line", async () => {
    await typeCaption("Surf lesson today");
    await pick(BIG());
    await run(() => props(button("Improve caption")).onClick());
    expect(calls.some((url) => url.startsWith("/api/posts/enhance-caption"))).toBe(true);
    expect(lineSays(TOO_LARGE)).toBe(true);
  });

  it("picking a file that can be added clears it", async () => {
    await typeCaption("Surf lesson today");
    await pick(BIG());
    expect(lineSays(TOO_LARGE)).toBe(true);
    await pick(sized("beach.mp4", "video/mp4", 1024));
    expect(lineSays(TOO_LARGE)).toBe(false);
  });

  it("a newer refusal replaces it", async () => {
    await typeCaption("Surf lesson today");
    await pick(BIG());
    await pick(new File([], "placeholder.jpg", { type: "image/jpeg" }));
    expect(lineSays(EMPTY)).toBe(true);
    expect(lineSays(TOO_LARGE)).toBe(false);
  });

  it("a network failure, then a 600 MB pick: the refusal replaces the notice", async () => {
    await typeCaption("Surf lesson today");
    prep.network = true;
    await pick(new File(["a"], "beach.heic", { type: "image/heic" }));
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);

    prep.network = false;
    await pick(BIG());
    expect(lineSays(TOO_LARGE)).toBe(true);
    expect(pageSays("Add it again")).toBe(false);

    await submit();
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(false);
    expect(offersWithout()).toBe(false);
    expect(dialogShown()).toBe(true);
  });

  it("a network failure in preparing keeps the lost-file notice, its press toast and its stop", async () => {
    prep.network = true;
    await typeCaption("Surf lesson today");
    await pick(new File(["a"], "beach.heic", { type: "image/heic" }));

    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);

    await submit();
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(true);
    expect(dialogShown()).toBe(false);
    expect(calls).not.toContain("/api/posts");

    // The second press goes on to the confirm dialog, as before.
    await submit();
    expect(dialogShown()).toBe(true);
  });
});

// R52 publishing-flow L2: a library item that fails to load on an empty page
// leaves nothing that could be posted, so no press may offer to post without it.
describe("R52: the lost-file stop only when something else can be sent", () => {
  async function openWithItem(id: string) {
    await act(async () => root.unmount());
    nav.params = new URLSearchParams(`mediaItemId=${id}`);
    root = createRoot(container as unknown as HTMLElement);
    await mount();
  }

  it("a ?mediaItemId load failure on an empty page: the press gives the untouched sentence, no toast offers to post without it", async () => {
    await openWithItem("media-gone");
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);

    await submit();
    expect(lineSays(UNTOUCHED_SUBMIT_MESSAGE)).toBe(true);
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(false);
    expect(offersWithout()).toBe(false);
    expect(calls).not.toContain("/api/posts");
  });

  it("then text is typed: the next press gets the lost-file stop, now true", async () => {
    await openWithItem("media-gone");
    await submit();
    await typeCaption("Surf lesson today");

    await submit();
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(true);
    expect(dialogShown()).toBe(false);
    expect(calls).not.toContain("/api/posts");
  });
});

// R53 publishing-flow L1: with only Instagram connected nothing can go without
// the file, so neither the notice nor the press may offer to post without it.
describe("R53: the lost-file stop only when a post without the file could go", () => {
  it("only Instagram, text typed, a ?mediaItemId load failure: the press gives the refusal, no toast offers to post without it", async () => {
    await act(async () => root.unmount());
    conn.platforms = ["instagram"];
    nav.params = new URLSearchParams("mediaItemId=media-gone");
    root = createRoot(container as unknown as HTMLElement);
    await mount();
    await typeCaption("Surf lesson today");
    expect(lineSays(FILE_LOST_FILE_ONLY_MESSAGE)).toBe(true);
    expect(lineSays("continue without one")).toBe(false);
    // R54 new-customer L1: nor may the Media field call the file optional.
    expect(lineSays("Optional: without a file")).toBe(false);

    await submit();
    expect(lineSays("None of your connected platforms can publish a post without a photo or video.")).toBe(true);
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(false);
    expect(offersWithout()).toBe(false);
    expect(dialogShown()).toBe(false);
    expect(calls).not.toContain("/api/posts");
    // The notice stays as it was.
    expect(lineSays(FILE_LOST_FILE_ONLY_MESSAGE)).toBe(true);
  });
});

// R52 fix review: a several-photo pick where one photo fails on an empty page
// leaves the lost-file notice and that photo's own line. The line belongs to
// the notice: it clears exactly when the notice does (attach, Dismiss, a saved
// post, a newer refusal or loss). A press, Improve caption or another refusal
// sets the form's own line without touching it.
describe("R52 fix review: the failed photo's line belongs to the lost-file notice", () => {
  const placeholder = () => new File([], "IMG_0042.jpg", { type: "image/jpeg" });
  const good = (name: string) => new File(["x"], name, { type: "image/jpeg" });
  const PHOTO_LINE = `IMG_0042.jpg wasn't added. ${EMPTY}`;
  /** Times the page (outside the toasts) says the photo's line. */
  const photoLines = () => textOutsideToasts(body).split(PHOTO_LINE).length - 1;
  async function failedPick() {
    await pick(good("a.jpg"), placeholder(), good("b.jpg"));
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);
    expect(lineSays(PHOTO_LINE)).toBe(true);
  }

  it("empty page: press, press, Improve caption, text and press (the stop), press again (posts, the line clears)", async () => {
    await failedPick();
    await submit();
    await submit();
    expect(lineSays(UNTOUCHED_SUBMIT_MESSAGE)).toBe(true);
    expect(lineSays(PHOTO_LINE)).toBe(true);

    // Improve with no text refuses with its own line; the photo's stays beside it.
    await run(() => props(button("Improve caption")).onClick());
    expect(lineSays("Please enter some text first to enhance.")).toBe(true);
    expect(lineSays(PHOTO_LINE)).toBe(true);

    await typeCaption("Surf lesson today");
    await submit();
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(true);
    expect(dialogShown()).toBe(false);
    expect(lineSays(PHOTO_LINE)).toBe(true);

    await submit();
    expect(dialogShown()).toBe(true);
    await run(() => props(dialogButton("Publish without a photo")).onClick());
    expect(postBodies).toHaveLength(1);
    expect(lineSays(PHOTO_LINE)).toBe(false);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
  });

  it("Improve caption with text keeps the line", async () => {
    await failedPick();
    await typeCaption("Surf lesson today");
    await run(() => props(button("Improve caption")).onClick());
    expect(lineSays(PHOTO_LINE)).toBe(true);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);
  });

  it("attaching a new file clears the line and the notice", async () => {
    await failedPick();
    await pick(good("c.jpg"));
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
    expect(lineSays(PHOTO_LINE)).toBe(false);
  });

  it("Dismiss clears both", async () => {
    await failedPick();
    await run(() => props(button("Dismiss")).onClick());
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
    expect(lineSays(PHOTO_LINE)).toBe(false);
  });

  it("a press refused for another reason: its sentence shows, and the photo's line stays, once", async () => {
    await failedPick();
    await typeCaption("Surf lesson today");
    await chooseMode("Schedule");
    await submit(); // the file-lost stop
    await submit(); // refused: no time chosen
    expect(lineSays("Please choose a valid date and time to schedule this post.")).toBe(true);
    expect(lineSays(PHOTO_LINE)).toBe(true);
    expect(photoLines()).toBe(1);
    expect(calls).not.toContain("/api/posts");
  });

  it("unchanged: a ?mediaItemId load failure is a notice with no file line", async () => {
    await act(async () => root.unmount());
    nav.params = new URLSearchParams("mediaItemId=media-gone");
    root = createRoot(container as unknown as HTMLElement);
    await mount();
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);
    expect(lineSays("wasn't added")).toBe(false);
  });

  it("unchanged: no notice, a press clears a stale line as before", async () => {
    await typeCaption("Surf lesson today");
    // A pick that breaks a rule says why and attaches nothing: no notice.
    await pick(new File(["x"], "notes.pdf", { type: "application/pdf" }), good("d.jpg"));
    expect(lineSays("notes.pdf")).toBe(true);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
    await submit();
    expect(lineSays("notes.pdf")).toBe(false);
  });
});

// Lead review notes 1-2: the phone's bar names the refused file, and the line
// goes for every way a file arrives, on the mounted page.
describe("R51 review: the refused file on the phone's bar, and what clears it", () => {
  const barReason = () => {
    const hit = find(container, (n) => n.attributes?.id === "publish-bar-reason");
    return hit ? String(hit.textContent) : null;
  };

  it("the phone's publish bar names the refusal after a 600 MB pick", async () => {
    await typeCaption("Surf lesson today");
    await pick(BIG());
    expect(barReason()).toContain(TOO_LARGE);
    expect(barReason()).toContain("long.mp4");
  });

  it("a library item arriving clears it", async () => {
    await typeCaption("Surf lesson today");
    await pick(BIG());
    expect(lineSays(TOO_LARGE)).toBe(true);

    nav.params = new URLSearchParams("mediaItemId=media-1");
    await mount();
    expect(calls.some((url) => url.startsWith("/api/media/media-1"))).toBe(true);
    expect(lineSays(TOO_LARGE)).toBe(false);
    expect(barReason() ?? "").not.toContain(TOO_LARGE);
  });

  it("photos attaching clear it", async () => {
    await typeCaption("Surf lesson today");
    await pick(BIG());
    expect(lineSays(TOO_LARGE)).toBe(true);

    await pick(sized("one.png", "image/png", 1024), sized("two.png", "image/png", 1024));
    expect(lineSays(TOO_LARGE)).toBe(false);
  });

  // With two or more photos the main input is hidden, so the line can't show
  // while Remove all is on screen; Remove all must not bring it back either.
  it("Remove all after photos leaves no refused line", async () => {
    await typeCaption("Surf lesson today");
    await pick(BIG());
    await pick(sized("one.png", "image/png", 1024), sized("two.png", "image/png", 1024));
    await run(() => props(button("Remove all")).onClick());
    await run(() => props(dialogButton("Remove all")).onClick());
    expect(find(container, (n) => n.attributes?.id === "post-media")).not.toBeNull();
    expect(lineSays(TOO_LARGE)).toBe(false);
  });
});

// R54 client-journey: a share to the Android app that brought no file (none
// stored, or stale) opened Create with no word, and a caption then posted as
// text. It is a file the person meant to attach that didn't arrive: the
// lost-file notice and its stop. ?shared is removed once the take settles.
describe("R54: a shared file that didn't arrive", () => {
  const replaced: string[] = [];
  function share(stored: Response | null) {
    const entries = new Map<string, Response>();
    if (stored) entries.set("/shared-file", stored);
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (key: string) => entries.get(key),
        delete: async (key: string) => entries.delete(key),
      }),
    });
  }
  const storedAt = (at: number) =>
    new Response("photo", { headers: { "Content-Type": "image/jpeg", "X-File-Name": "wave.jpg", "X-Shared-At": String(at) } });
  async function openShared(platforms: string[], params = "shared=1") {
    await act(async () => root.unmount());
    conn.platforms = platforms;
    nav.params = new URLSearchParams(params);
    replaced.length = 0;
    Object.assign(window as object, {
      location: { href: `http://localhost/posts/new${params ? `?${params}` : ""}` },
      history: { state: null, replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) },
    });
    root = createRoot(container as unknown as HTMLElement);
    await mount();
    await settle();
  }

  it("a fresh file: attached, no notice, ?shared removed", async () => {
    share(storedAt(Date.now() - 1000));
    await openShared(["x"]);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
    expect(pageSays("wave.jpg")).toBe(true);
    expect(replaced).toEqual(["/posts/new"]);
  });

  it("no file in the cache: the notice, ?shared removed, and the press is stopped", async () => {
    share(null);
    await openShared(["x"]);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);
    expect(replaced).toEqual(["/posts/new"]);
    await typeCaption("Surf lesson today");
    await submit();
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(true);
    expect(calls).not.toContain("/api/posts");
  });

  it("a stale file: the same notice and stop", async () => {
    share(storedAt(Date.now() - 2 * 60 * 60 * 1000));
    await openShared(["x"]);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);
    expect(replaced).toEqual(["/posts/new"]);
    await typeCaption("Surf lesson today");
    await submit();
    expect(pageSays(FILE_LOST_PRESS_TOAST)).toBe(true);
    expect(calls).not.toContain("/api/posts");
  });

  it("no file, only Instagram connected: the notice offers no going on without it", async () => {
    share(null);
    await openShared(["instagram"]);
    expect(lineSays(FILE_LOST_FILE_ONLY_MESSAGE)).toBe(true);
  });

  it("nothing connected yet: nothing taken, ?shared kept", async () => {
    share(storedAt(Date.now() - 1000));
    await openShared([]);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
    expect(replaced).toEqual([]);
  });

  it("no shared parameter: nothing", async () => {
    share(null);
    await openShared(["x"], "");
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
    expect(replaced).toEqual([]);
  });
});

// R55 new-customer L2, publishing-flow L1: a share that brought no file was
// told only by the notice far below the form; on a phone the person saw an
// empty Media field and no word. It is said at once in a toast, as a library
// load that fails is, and the notice and its stop stay.
describe("R55: a shared file that didn't arrive is said at once", () => {
  function share(stored: Response | null) {
    const entries = new Map<string, Response>();
    if (stored) entries.set("/shared-file", stored);
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async (key: string) => entries.get(key),
        delete: async (key: string) => entries.delete(key),
      }),
    });
  }
  const storedAt = (at: number) =>
    new Response("photo", { headers: { "Content-Type": "image/jpeg", "X-File-Name": "wave.jpg", "X-Shared-At": String(at) } });
  async function openShared(platforms: string[]) {
    await act(async () => root.unmount());
    conn.platforms = platforms;
    nav.params = new URLSearchParams("shared=1");
    Object.assign(window as object, {
      location: { href: "http://localhost/posts/new?shared=1" },
      history: { state: null, replaceState: () => {} },
    });
    root = createRoot(container as unknown as HTMLElement);
    await mount();
    await settle();
  }

  it("the sentence", () => {
    expect(SHARE_LOST_TOAST).toBe("The shared photo or video didn't arrive. Add it again.");
  });

  it("no file: the toast plus the notice", async () => {
    share(null);
    await openShared(["x"]);
    expect(toastSays(SHARE_LOST_TOAST)).toBe(true);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);
  });

  it("a stale file: the toast plus the notice", async () => {
    share(storedAt(Date.now() - 2 * 60 * 60 * 1000));
    await openShared(["x"]);
    expect(toastSays(SHARE_LOST_TOAST)).toBe(true);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(true);
  });

  it("a fresh file: no toast, attached", async () => {
    share(storedAt(Date.now() - 1000));
    await openShared(["x"]);
    expect(pageSays(SHARE_LOST_TOAST)).toBe(false);
    expect(pageSays("wave.jpg")).toBe(true);
  });

  it("the form not shown yet: nothing", async () => {
    share(null);
    await openShared([]);
    expect(pageSays(SHARE_LOST_TOAST)).toBe(false);
    expect(lineSays(FILE_LOST_MESSAGE)).toBe(false);
  });
});

describe("TikTok video duration before publish", () => {
  async function selectTikTokVideo() {
    conn.platforms = ["tiktok"];
    await mount();
    await typeCaption("Surf lesson today");
    await pick(new File(["video"], "lesson.mp4", { type: "video/mp4" }));
    await run(() => props(byId("tiktok-privacy")).onChange({ target: { value: "SELF_ONLY" } }));
    await chooseMode("Publish now");
  }

  function video() {
    const preview = find(container, (node) => node.nodeName === "VIDEO" && "onLoadedMetadata" in props(node));
    if (!preview) throw new Error("No video preview");
    return preview;
  }

  it("waits for each video's duration and refuses a replacement over the creator's limit", async () => {
    await selectTikTokVideo();
    await submit();
    expect(dialogShown()).toBe(false);
    await run(() => props(video()).onLoadedMetadata({ currentTarget: { duration: 12 } }));
    await pick(new File(["video"], "long.mp4", { type: "video/mp4" }));
    await submit();
    expect(dialogShown()).toBe(false);
    await run(() => props(video()).onLoadedMetadata({ currentTarget: { duration: 90 } }));
    await submit();
    expect(pageSays("TikTok allows up to 1:00")).toBe(true);
    expect(dialogShown()).toBe(false);
    expect(postBodies).toHaveLength(0);
  });

  it("rechecks the duration in an open confirmation and allows a valid duration", async () => {
    await selectTikTokVideo();
    await run(() => props(video()).onLoadedMetadata({ currentTarget: { duration: 12 } }));
    await submit();
    expect(dialogShown()).toBe(true);
    await run(() => props(video()).onDurationChange({ currentTarget: { duration: 90 } }));
    expect(dialogButton("Publish now").attributes.disabled).toBeDefined();
    expect(postBodies).toHaveLength(0);
    await run(() => props(video()).onDurationChange({ currentTarget: { duration: 12 } }));
    expect(dialogButton("Publish now").attributes.disabled).toBeUndefined();
    await run(() => props(dialogButton("Publish now")).onClick());
    expect(postBodies).toHaveLength(1);
  });
});

// R71 new-customer L1, pages-b L1, publishing-flow L1: a video's length is
// known, waiting (before its metadata) or unreadable. A screen-recorder WebM
// reports Infinity until the browser is asked for its real length; a file the
// browser cannot decode fires error. Neither may leave the post stuck, and the
// line says how to send it to the other platforms.
describe("R71: a video whose length never arrives", () => {
  // R71 BG1 review F1: the wait before the metadata has a next step (a browser that
  // waits for a tap loads on play), and names TikTok itself, since the button's
  // hover text carries no "TikTok:" prefix.
  const WAITING =
    "Waiting for the video length. If it doesn't appear, play the preview once, or untick TikTok to post to the other platforms.";
  const OLD_WAITING_ADVICE = "If the preview cannot play, choose another video.";
  const UNREADABLE =
    "This browser couldn't read this video's length, so it can't be checked against TikTok's limit. Untick TikTok to post it to the other platforms, or choose another video.";

  /** A stand-in for the preview element: its length, and every seek asked of it. */
  function element(duration: number) {
    const seeks: number[] = [];
    return {
      duration,
      seeks,
      get currentTime() {
        return seeks.length > 0 ? seeks[seeks.length - 1] : 0;
      },
      set currentTime(value: number) {
        seeks.push(value);
      },
    };
  }

  function video() {
    const preview = find(container, (node) => node.nodeName === "VIDEO" && "onLoadedMetadata" in props(node));
    if (!preview) throw new Error("No video preview");
    return preview;
  }
  const fire = (name: string, target: unknown) => run(() => props(video())[name]({ currentTarget: target }));

  function submitButtons(): FakeNode[] {
    const hits: FakeNode[] = [];
    (function walk(node: FakeNode) {
      if (node.nodeName === "BUTTON" && node.attributes?.type === "submit") hits.push(node);
      node.childNodes.forEach(walk);
    })(container);
    if (hits.length === 0) throw new Error("no submit button");
    return hits;
  }
  const sendDisabled = () => submitButtons().every((b) => b.attributes.disabled !== undefined);
  const sendEnabled = () => submitButtons().every((b) => b.attributes.disabled === undefined);

  function platformBox(label: string): FakeNode {
    const hit = find(
      container,
      (n) =>
        n.nodeName === "LABEL" &&
        (n.textContent as string).trim().startsWith(label) &&
        find(n, (c) => c.nodeName === "INPUT") !== null,
    );
    const box = hit && find(hit, (c) => c.nodeName === "INPUT");
    if (!box) throw new Error(`no ${label} box`);
    return box;
  }
  const tick = (label: string, checked: boolean) =>
    run(() => props(platformBox(label)).onChange({ target: { checked } }));

  async function tiktokAndX() {
    conn.platforms = ["tiktok", "x"];
    await mount();
    await typeCaption("Surf lesson today");
  }
  async function pickVideo(name = "lesson.webm") {
    await pick(new File(["video"], name, { type: name.endsWith(".webm") ? "video/webm" : "video/mp4" }));
    await run(() => props(byId("tiktok-privacy")).onChange({ target: { value: "SELF_ONLY" } }));
    await chooseMode("Publish now");
  }

  it("1. a finite length: no block, as before", async () => {
    await tiktokAndX();
    await pickVideo("lesson.mp4");
    await fire("onLoadedMetadata", element(12));
    expect(lineSays(WAITING)).toBe(false);
    expect(lineSays(UNREADABLE)).toBe(false);
    expect(sendEnabled()).toBe(true);
  });

  it("2. before metadata: waiting, with the short line", async () => {
    await tiktokAndX();
    await pickVideo();
    expect(lineSays(WAITING)).toBe(true);
    expect(pageSays(OLD_WAITING_ADVICE)).toBe(false);
    expect(lineSays(UNREADABLE)).toBe(false);
    expect(sendDisabled()).toBe(true);
  });

  it("3. Infinity at loadedmetadata, then a real length after the seek: known, and the preview is back at 0", async () => {
    await tiktokAndX();
    await pickVideo();
    const target = element(Infinity);
    await fire("onLoadedMetadata", target);
    expect(target.seeks).toHaveLength(1);
    expect(target.seeks[0]).toBeGreaterThan(1e9);
    expect(lineSays(WAITING)).toBe(true);
    expect(sendDisabled()).toBe(true);
    target.duration = 34.5;
    await fire("onDurationChange", target);
    expect(target.seeks[target.seeks.length - 1]).toBe(0);
    // The seek back to 0 finishing is not a second probe.
    await fire("onSeeked", target);
    await fire("onTimeUpdate", target);
    expect(lineSays(WAITING)).toBe(false);
    expect(lineSays(UNREADABLE)).toBe(false);
    expect(sendEnabled()).toBe(true);
  });

  it.each([["onSeeked"], ["onTimeUpdate"]])(
    "4. Infinity that the seek does not resolve (%s): unreadable, and Publish, Schedule and Save draft stay off",
    async (doneEvent) => {
      await tiktokAndX();
      await pickVideo();
      const target = element(Infinity);
      await fire("onLoadedMetadata", target);
      await fire("onDurationChange", target);
      expect(lineSays(WAITING)).toBe(true);
      await fire(doneEvent, target);
      expect(lineSays(UNREADABLE)).toBe(true);
      expect(lineSays(WAITING)).toBe(false);
      expect(target.seeks[target.seeks.length - 1]).toBe(0);
      expect(sendDisabled()).toBe(true);
      await chooseMode("Schedule");
      expect(sendDisabled()).toBe(true);
      await chooseMode("Save draft");
      expect(sendDisabled()).toBe(true);
    },
  );

  it("4b. a zero length is probed the same way, and unreadable when the seek gives nothing", async () => {
    await tiktokAndX();
    await pickVideo();
    const target = element(0);
    await fire("onLoadedMetadata", target);
    expect(target.seeks).toHaveLength(1);
    await fire("onSeeked", target);
    expect(lineSays(UNREADABLE)).toBe(true);
  });

  it("5. the error event: unreadable", async () => {
    await tiktokAndX();
    await pickVideo("lesson.mp4");
    await fire("onError", element(NaN));
    expect(lineSays(UNREADABLE)).toBe(true);
    expect(lineSays(WAITING)).toBe(false);
    expect(sendDisabled()).toBe(true);
  });

  it("6. unticking TikTok while unreadable enables the buttons; ticking it again blocks again", async () => {
    await tiktokAndX();
    await pickVideo("lesson.mp4");
    await fire("onError", element(NaN));
    expect(sendDisabled()).toBe(true);
    await tick("TikTok", false);
    expect(lineSays(UNREADABLE)).toBe(false);
    expect(sendEnabled()).toBe(true);
    await tick("TikTok", true);
    expect(lineSays(UNREADABLE)).toBe(true);
    expect(sendDisabled()).toBe(true);
  });

  it("7. unreadable, then another video: waiting, then known for the new one", async () => {
    await tiktokAndX();
    await pickVideo("broken.mp4");
    await fire("onError", element(NaN));
    expect(lineSays(UNREADABLE)).toBe(true);
    await pick(new File(["video"], "good.mp4", { type: "video/mp4" }));
    expect(lineSays(UNREADABLE)).toBe(false);
    expect(lineSays(WAITING)).toBe(true);
    await fire("onLoadedMetadata", element(20));
    expect(lineSays(WAITING)).toBe(false);
    expect(sendEnabled()).toBe(true);
  });

  it("7b. known, then another video: waiting again, not the old length", async () => {
    await tiktokAndX();
    await pickVideo("short.mp4");
    await fire("onLoadedMetadata", element(20));
    expect(sendEnabled()).toBe(true);
    await pick(new File(["video"], "next.mp4", { type: "video/mp4" }));
    expect(lineSays(WAITING)).toBe(true);
    expect(sendDisabled()).toBe(true);
  });

  describe("8. the Media reuse preview behaves the same", () => {
    async function reuseVideo() {
      conn.platforms = ["tiktok", "x"];
      nav.params = new URLSearchParams("mediaItemId=media-video");
      await mount();
      await typeCaption("Surf lesson today");
      await run(() => props(byId("tiktok-privacy")).onChange({ target: { value: "SELF_ONLY" } }));
      await chooseMode("Publish now");
    }

    it("waiting before its metadata", async () => {
      await reuseVideo();
      expect(lineSays(WAITING)).toBe(true);
      expect(sendDisabled()).toBe(true);
    });

    it("Infinity the seek does not resolve: unreadable", async () => {
      await reuseVideo();
      const target = element(Infinity);
      await fire("onLoadedMetadata", target);
      expect(target.seeks).toHaveLength(1);
      await fire("onSeeked", target);
      expect(lineSays(UNREADABLE)).toBe(true);
      expect(target.seeks[target.seeks.length - 1]).toBe(0);
      expect(sendDisabled()).toBe(true);
    });

    it("Infinity, then a real length: known", async () => {
      await reuseVideo();
      const target = element(Infinity);
      await fire("onLoadedMetadata", target);
      target.duration = 15;
      await fire("onDurationChange", target);
      expect(lineSays(WAITING)).toBe(false);
      expect(sendEnabled()).toBe(true);
    });

    it("the error event: unreadable", async () => {
      await reuseVideo();
      await fire("onError", element(NaN));
      expect(lineSays(UNREADABLE)).toBe(true);
      expect(sendDisabled()).toBe(true);
    });
  });

  it("9. a photo never waits and is never unreadable", async () => {
    await tiktokAndX();
    await pick(new File(["photo"], "beach.jpg", { type: "image/jpeg" }));
    expect(lineSays(WAITING)).toBe(false);
    expect(lineSays(UNREADABLE)).toBe(false);
  });

  // Fix round 1, F2: an error after the length was read (a network or decode
  // error during playback) doesn't make the length unreadable.
  it("10. an error after the length is known changes nothing: no block, and the open confirmation stays enabled", async () => {
    await tiktokAndX();
    await pickVideo("lesson.mp4");
    await fire("onLoadedMetadata", element(12));
    await submit();
    expect(dialogShown()).toBe(true);
    expect(dialogButton("Publish now").attributes.disabled).toBeUndefined();
    await fire("onError", element(12));
    expect(lineSays(UNREADABLE)).toBe(false);
    expect(dialogButton("Publish now").attributes.disabled).toBeUndefined();
    await run(() => props(dialogButton("Publish now")).onClick());
    expect(postBodies).toHaveLength(1);
  });

  it("10b. an error after the length is known, with no dialog open: still known, the buttons stay on", async () => {
    await tiktokAndX();
    await pickVideo("lesson.mp4");
    await fire("onLoadedMetadata", element(12));
    await fire("onError", element(12));
    expect(lineSays(UNREADABLE)).toBe(false);
    expect(lineSays(WAITING)).toBe(false);
    expect(sendEnabled()).toBe(true);
  });

  it("10c. an error during the probe: unreadable", async () => {
    await tiktokAndX();
    await pickVideo();
    const target = element(Infinity);
    await fire("onLoadedMetadata", target);
    expect(lineSays(WAITING)).toBe(true);
    await fire("onError", target);
    expect(lineSays(UNREADABLE)).toBe(true);
    expect(sendDisabled()).toBe(true);
    // The probe is over: its seek's end no longer decides anything.
    target.duration = 30;
    await fire("onSeeked", target);
    expect(lineSays(UNREADABLE)).toBe(true);
  });
});

// R55 new-customer-2 L2: the publish confirmation showed YouTube privacy as
// its raw value ("unlisted"); the select above says "Unlisted". One label map
// feeds both.
describe("R55: the publish confirmation names YouTube privacy as the select does", () => {
  async function openYouTube() {
    await act(async () => root.unmount());
    conn.platforms = ["youtube"];
    root = createRoot(container as unknown as HTMLElement);
    await mount();
  }
  const dialogText = () => String(find(body, (n) => n.attributes?.role === "dialog")?.textContent ?? "");

  it.each([
    ["public", "Public"],
    ["unlisted", "Unlisted"],
    ["private", "Private"],
  ])("%s shows as %s in the dialog", async (value, label) => {
    await openYouTube();
    await typeCaption("Surf lesson today");
    await pick(new File(["x"], "clip.mp4", { type: "video/mp4" }));
    await run(() => props(byId("youtube-privacy")).onChange({ target: { value } }));
    await chooseMode("Publish now");
    await submit();
    expect(dialogShown()).toBe(true);
    expect(dialogText()).toContain(`YouTube privacy: ${label}`);
  });

  // R85 fix 3: the confirmation names made for kids only when Yes is chosen.
  it.each([
    ["yes", true],
    ["no", false],
  ])("made for kids %s: the line shows %s", async (value, shown) => {
    await openYouTube();
    await typeCaption("Kids surf camp");
    await pick(new File(["x"], "clip.mp4", { type: "video/mp4" }));
    await run(() => props(byId("youtube-made-for-kids")).onChange({ target: { value } }));
    await chooseMode("Publish now");
    await submit();
    expect(dialogShown()).toBe(true);
    expect(dialogText().includes("YouTube: made for kids")).toBe(shown);
  });

  it("the select's option texts are unchanged", async () => {
    await openYouTube();
    await pick(new File(["x"], "clip.mp4", { type: "video/mp4" }));
    const select = byId("youtube-privacy");
    const options = select.childNodes.filter((n) => n.nodeName === "OPTION");
    expect(options.map((n) => [n.attributes.value, n.textContent])).toEqual([
      ["public", "Public"],
      ["unlisted", "Unlisted"],
      ["private", "Private"],
    ]);
  });
});

