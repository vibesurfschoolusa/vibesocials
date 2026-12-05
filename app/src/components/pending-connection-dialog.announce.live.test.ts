import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R96-K 3: the account chooser opens on a loading line with only Close, and
 * the list replaces both when it loads. Focus now goes to the dialog's title
 * (lib/focusKeeper.ts); the list's arrival is said once, with what to do.
 */

const { announced } = vi.hoisted(() => ({ announced: [] as string[] }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams("choose=pc-1"),
  usePathname: () => "/settings",
}));
vi.mock("@/lib/announcer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/announcer")>()),
  createAnnouncer: () => (text: string) => {
    announced.push(text);
  },
}));
// The dialog's portal and focus trap need a browser; its parts pass through.
vi.mock("@/components/ui/dialog", () => {
  const pass = ({ children }: { children?: ReactNode }) => children ?? null;
  return { Dialog: pass, DialogBody: pass, DialogDescription: pass, DialogFooter: pass, DialogHeader: pass, DialogTitle: pass };
});

import { makeDocument } from "@/components/shell/fakeDom.testkit";
import { AnnouncerProvider } from "@/components/ui/announcer";

import { PendingConnectionDialog } from "./pending-connection-dialog";

let root: Root;
const READY = { platform: "facebook_page", candidates: [{ id: "a", name: "Surf Shop" }, { id: "b", name: "Surf Club" }] };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  announced.length = 0;
  const made = makeDocument();
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(READY)));
  root = createRoot(made.container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("PendingConnectionDialog: the list loading", () => {
  it("is said once, with how many there are and what to do", async () => {
    await act(async () => {
      root.render(createElement(AnnouncerProvider, null, createElement(PendingConnectionDialog, { workspaceId: "ws-1" })));
    });
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(announced).toEqual(["The list has loaded: 2 to choose from. Choose one, then press Connect."]);
  }, 5_000);
});
