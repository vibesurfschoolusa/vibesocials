import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Found in the live test of 18 Dec 2026: saving posting times on Settings
 * refreshes the page's server data, but the auto-fill card kept the answer it
 * was first drawn with and went on saying "Add posting times first." The card
 * now takes each fresh answer from the server, and the owner's unsaved ticks
 * stay as they were.
 */

const { guards } = vi.hoisted(() => ({ guards: new Set<string>() }));

vi.mock("@/hooks/useLeaveWarning", async () => {
  const { useEffect } = await import("react");
  return {
    useLeaveWarning: (level: string | boolean) => {
      const shown = level === true ? "all" : level === false ? "none" : level;
      useEffect(() => {
        if (shown === "none") return;
        guards.add(shown);
        return () => {
          guards.delete(shown);
        };
      }, [shown]);
    },
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";
import type { AutoFillSettingsAnswer } from "@/server/autoFill/settingsAnswer";

import { AutoFillForm } from "./auto-fill-form";

const ANSWER: AutoFillSettingsAnswer = {
  enabled: false,
  platforms: ["instagram", "facebook_page", "google_business_profile", "youtube"],
  includeChildren: false,
  picturePosts: false,
  brandColor: null,
  hasLogo: false,
  timeZone: null,
  postingTimes: 0,
  usablePlatforms: ["instagram", "facebook_page", "google_business_profile", "youtube", "x"],
  stoppedBecauseOwnerLeft: false,
  lastRun: null,
};

let root: Root;
let container: FakeNode;

function all(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) all(child, test, hits);
  return hits;
}
function props(node: FakeNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key as string] as Record<string, unknown>;
}
function checkbox(platform: string): FakeNode {
  const hit = all(container, (n) => n.nodeName === "INPUT" && props(n)?.value === platform)[0];
  if (!hit) throw new Error(`no checkbox ${platform}`);
  return hit;
}
const pageText = () => String(container.textContent).replace(/\s+/g, " ");

async function draw(initial: AutoFillSettingsAnswer) {
  await act(async () => {
    root.render(createElement(AutoFillForm, { workspaceId: "ws-1", role: "owner", initial }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  guards.clear();
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("AutoFillForm after the page's server data is refreshed", () => {
  it("shows the posting times saved since it was first drawn", async () => {
    await draw(ANSWER);
    expect(pageText()).toContain("Add posting times first.");

    // What router.refresh() hands the card once posting times are saved.
    await draw({ ...ANSWER, postingTimes: 7 });

    expect(pageText()).toContain("7 a week");
    expect(pageText()).not.toContain("Add posting times first.");
  }, 5_000);

  it("keeps the owner's unsaved platform ticks through the refresh", async () => {
    await draw(ANSWER);
    await act(async () => {
      (props(checkbox("x")).onChange as () => void)();
    });
    expect(props(checkbox("x")).checked).toBe(true);
    expect([...guards]).toEqual(["all"]);

    await draw({ ...ANSWER, postingTimes: 7 });

    expect(props(checkbox("x")).checked).toBe(true);
    expect([...guards]).toEqual(["all"]);
  }, 5_000);
});
