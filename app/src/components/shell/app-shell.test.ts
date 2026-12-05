import { createElement, useContext } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const { path } = vi.hoisted(() => ({ path: { value: "/" } }));

vi.mock("next/navigation", () => ({ usePathname: () => path.value }));
vi.mock("next-auth/react", async () => {
  const { createContext } = await import("react");
  const SessionContext = createContext<unknown>(undefined);
  return { SessionContext, useSession: () => useContext(SessionContext) };
});
vi.mock("./sidebar", () => ({ Sidebar: () => createElement("nav", null, "SIDEBAR") }));
vi.mock("./top-bar", () => ({ TopBar: () => createElement("header", null, "TOPBAR") }));
vi.mock("./mobile-drawer", () => ({ MobileDrawer: () => null }));
vi.mock("./time-zone-sync", () => ({ TimeZoneSync: () => null }));
vi.mock("./verify-email-banner", () => ({ VerifyEmailBanner: () => null }));
vi.mock("./workspace-paused-banner", () => ({ WorkspacePausedBanner: () => null }));

import { SessionContext } from "next-auth/react";

import { AppShell } from "./app-shell";

const OWNER = { name: "Owner", email: "owner@example.com" };
const ENDED = { status: "authenticated", data: { expires: "1970-01-01T00:00:00.000Z" } };
const SIGNED_IN = { status: "authenticated", data: { user: OWNER, expires: "2099-01-01T00:00:00Z" } };

/** The page bare, as the server rendered it (the toast region follows it). */
const BARE = /^<p>PAGE<\/p><div aria-live/;

/**
 * R96-K: everything but the toast region sits in the app's content root, which
 * an open Dialog makes inert. It is always there; the checks below read inside it.
 */
const APP_ROOT = '<div data-app-root="" class="contents">';

function render(pathname: string, session: unknown): string {
  path.value = pathname;
  const html = renderToStaticMarkup(
    createElement(
      SessionContext.Provider as never,
      { value: session } as never,
      createElement(AppShell, null, createElement("p", null, "PAGE")),
    ),
  );
  expect(html.startsWith(APP_ROOT)).toBe(true);
  const end = html.lastIndexOf("</div><div aria-live");
  expect(end).toBeGreaterThan(0);
  return html.slice(APP_ROOT.length, end) + html.slice(end + "</div>".length);
}

// R19 new-customer L1 (= pages L1): a session the server ended answers
// {"expires":"1970-..."} with no user, which next-auth still calls
// "authenticated". The app frame follows the same rule as the header: signed
// in means the session names someone.
describe("AppShell: who gets the app frame", () => {
  it("a cached session with no user gets no frame around the Landing", () => {
    expect(render("/", ENDED)).toMatch(BARE);
  });

  // R20 new-customer L1: an app route keeps its frame once this tab's session
  // named someone (app-shell.live.test.ts). R70 new-customer L1: a tab whose
  // first session already names nobody keeps the frame too, until the server
  // itself says nobody (a failed first read is not a stranger); the visitor on
  // a missing /logo.png ends bare then, in app-shell.live.test.ts. Never a line
  // before that answer.
  it("a session naming nobody from the start on an app route: the frame, no line, until the server answers", () => {
    for (const session of [
      ENDED,
      { status: "authenticated", data: { user: {}, expires: "2099-01-01T00:00:00Z" } },
      { status: "unauthenticated", data: null },
    ]) {
      for (const pathname of ["/queue", "/logo.png"]) {
        const html = render(pathname, session);
        expect(html).toContain("SIDEBAR");
        expect(html).toContain("<p>PAGE</p>");
        expect(html).not.toContain("You were signed out");
      }
    }
  });

  it("a session naming nobody on a public page: no frame, no line, as today", () => {
    expect(render("/login", ENDED)).toMatch(BARE);
    expect(render("/help", { status: "unauthenticated", data: null })).toMatch(BARE);
  });

  it("while the session loads on an app route, the frame shows as today", () => {
    const html = render("/queue", { status: "loading", data: undefined });
    expect(html).toContain("SIDEBAR");
    expect(html).toContain("TOPBAR");
    expect(html).toContain("<p>PAGE</p>");
  });

  it("while the session loads on / or a public page, no frame, as today", () => {
    expect(render("/", { status: "loading", data: undefined })).toMatch(BARE);
    expect(render("/login", { status: "loading", data: undefined })).toMatch(BARE);
  });

  it("a signed-in person gets the frame on the dashboard and app routes, unchanged", () => {
    for (const pathname of ["/", "/queue"]) {
      const html = render(pathname, SIGNED_IN);
      expect(html).toContain("SIDEBAR");
      expect(html).toContain('<main id="main-content"');
    }
    expect(render("/login", SIGNED_IN)).toMatch(BARE);
  });

  it("signed out: no frame", () => {
    expect(render("/", { status: "unauthenticated", data: null })).toMatch(BARE);
  });
});
