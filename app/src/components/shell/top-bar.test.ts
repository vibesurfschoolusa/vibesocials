import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const path = vi.hoisted(() => ({ value: "/posts/bulk" }));
vi.mock("next/navigation", () => ({ usePathname: () => path.value }));
vi.mock("./account-menu", () => ({ AccountMenu: () => createElement("button", null, "ACCOUNT") }));

import { Brand } from "./brand";
import { TopBar } from "./top-bar";

const classOf = (html: string, marker: string) => {
  const at = html.indexOf(marker);
  const open = html.lastIndexOf("<", at);
  return /class="([^"]*)"/.exec(html.slice(open, html.indexOf(">", open)))?.[1].split(" ") ?? [];
};

/*
 * R82-T item 3: on a phone the bar holds on one line. Widths reasoned (px-4
 * sides 32, three gap-3 gaps 36, menu button 36, mark 32, account button below
 * sm about 70: 206 fixed):
 * - 360: 154 left for the title; "Add many posts", the longest app title, is
 *   about 105 at text-sm semibold. With the wordmark (+~105) only ~49 were
 *   left, which cut "Dashboa…".
 * - 390: 184; 430: 224 (wordmark still hidden: it would leave ~119, too tight).
 * - 640 to 767 (sm, wordmark and account name shown): about 145 left.
 * - 768 (md) and up: the brand is in the sidebar, the bar is as before.
 */
describe("TopBar on a phone", () => {
  const html = renderToStaticMarkup(createElement(TopBar, { onMenuClick: () => {} }));

  it("shows only the mark below sm; the words stay for screen readers and never wrap", () => {
    expect(classOf(html, "Vibe Socials")).toEqual(expect.arrayContaining(["whitespace-nowrap", "sr-only", "sm:not-sr-only"]));
  });

  it("keeps the menu button, the brand and the account button at their size, so only the title gives way", () => {
    expect(classOf(html, 'aria-label="Open navigation"')).toContain("shrink-0");
    expect(/<div class="([^"]*)"><a /.exec(html)?.[1].split(" ")).toEqual(expect.arrayContaining(["md:hidden", "shrink-0"]));
    expect(/<div class="([^"]*)"><button>ACCOUNT/.exec(html)?.[1].split(" ")).toEqual(expect.arrayContaining(["ml-auto", "shrink-0"]));
  });

  it("gives the title the rest of the line, truncating only what still does not fit", () => {
    expect(classOf(html, "Add many posts")).toEqual(
      expect.arrayContaining(["min-w-0", "flex-1", "truncate"]),
    );
  });
});

describe("Brand elsewhere (sidebar, drawer)", () => {
  it("shows its words on one line", () => {
    const html = renderToStaticMarkup(createElement(Brand));
    const cls = classOf(html, "Vibe Socials");
    expect(cls).toContain("whitespace-nowrap");
    expect(cls).not.toContain("sr-only");
  });
});
