import { readFileSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { SUPPORT_EMAIL } from "@/lib/siteInfo";

import ErrorPage from "./error";
import GlobalError from "./global-error";

// R82-OP: a page that fails shows a plain page of ours, not Next's stock one.
// It renders with no session and no database: nothing it imports reads either.
const SENTENCE = `Something went wrong on our side. Try again in a minute. If it keeps happening, write to ${SUPPORT_EMAIL}.`;

function render(component: typeof ErrorPage) {
  return renderToStaticMarkup(createElement(component, { error: new Error("boom"), reset: vi.fn() }));
}

describe.each([
  ["error.tsx", ErrorPage],
  ["global-error.tsx", GlobalError],
] as const)("%s", (file, component) => {
  it("says what happened and what to do, with Try again and a way home", () => {
    const html = render(component).replace(/<!-- -->/g, "");
    expect(html).toMatch(/<h1[^>]*>Something went wrong<\/h1>/);
    expect(html).toContain(SENTENCE.replace(SUPPORT_EMAIL, `<a href="mailto:${SUPPORT_EMAIL}"`).split("<a")[0]);
    expect(html).toContain(`href="mailto:${SUPPORT_EMAIL}"`);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>Try again<\/button>/);
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Go to Vibe Socials<\/a>/);
    expect(html).not.toContain("boom");
  });

  it("is a client component that imports nothing that reads the session or the database", () => {
    const source = readFileSync(path.join(__dirname, file), "utf8");
    expect(source.trimStart().startsWith('"use client";')).toBe(true);
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
    for (const spec of imports) {
      expect(spec).not.toMatch(/^@\/server\/|^@\/lib\/(db|auth|workspace|operator)$|next-auth|server-only|@prisma/);
    }
  });
});

describe("global-error.tsx", () => {
  it("brings its own html and body, with the site's styles", () => {
    const html = render(GlobalError);
    expect(html).toMatch(/^<html lang="en"/);
    expect(html).toContain("<body");
    const source = readFileSync(path.join(__dirname, "global-error.tsx"), "utf8");
    expect(source).toContain('import "./globals.css";');
  });
});
