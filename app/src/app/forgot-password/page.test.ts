import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import Page, { metadata } from "./page";

// R5 pages L11 and L13.
describe("/forgot-password", () => {
  it("names the tab with the product", () => {
    expect(metadata.title).toBe("Reset your password | Vibe Socials");
  });

  it("sits in a main landmark", async () => {
    expect(await render()).toMatch(/<main[ >]/);
  });
});

async function render(searchParams: Record<string, string | string[]> = {}): Promise<string> {
  return renderToStaticMarkup((await Page({ searchParams: Promise.resolve(searchParams) })) as ReactElement);
}

// R73-T item 17: "Log in" goes back with the callbackUrl the login page sent, if it is a safe same-site path.
describe("/forgot-password: Log in keeps the way back", () => {
  const logIn = (html: string) => html.match(/<a [^>]*href="([^"]*)"[^>]*>Log in<\/a>/)?.[1];

  it("carries a safe callbackUrl", async () => {
    expect(logIn(await render({ callbackUrl: "/join/abc" }))).toBe("/login?callbackUrl=%2Fjoin%2Fabc");
  });

  it("is plain without one", async () => {
    expect(logIn(await render())).toBe("/login");
  });

  it("drops an unsafe one", async () => {
    for (const unsafe of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
      expect(logIn(await render({ callbackUrl: unsafe })), unsafe).toBe("/login");
    }
    expect(logIn(await render({ callbackUrl: ["/a", "/b"] }))).toBe("/login");
  });
});
