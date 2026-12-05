import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-K 4: Settings opened with a connect result (back from a platform's
 * sign-in) showed it, but the announcer leaves what is in a page's first
 * render unread, so it was never spoken. AnnounceOnPageLoad says such a
 * text once; one added later is said by its own Alert, so it stays quiet.
 */

const { announced } = vi.hoisted(() => ({ announced: [] as string[] }));

vi.mock("next/navigation", () => ({ usePathname: () => "/settings" }));
vi.mock("@/lib/announcer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/announcer")>()),
  createAnnouncer: () => (text: string) => {
    announced.push(text);
  },
}));

import { makeDocument } from "@/components/shell/fakeDom.testkit";

import { AnnounceOnPageLoad, AnnouncerProvider } from "./announcer";

let root: Root;
const RESULT = "Instagram connected. Your posts can go there now.";

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  announced.length = 0;
  const made = makeDocument();
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  root = createRoot(made.container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function show(withResult: boolean, other = "") {
  await act(async () => {
    root.render(
      createElement(AnnouncerProvider, null, createElement("p", null, other), withResult ? createElement(AnnounceOnPageLoad, { text: RESULT }) : null),
    );
  });
}

describe("AnnounceOnPageLoad", () => {
  it("says a result the page was opened with, once", async () => {
    await show(true);
    await show(true, "rendered again");
    expect(announced).toEqual([RESULT]);
  });

  it("says nothing for one added after the page's first render (its Alert says that one)", async () => {
    await show(false);
    await show(true);
    expect(announced).toEqual([]);
  });
});
