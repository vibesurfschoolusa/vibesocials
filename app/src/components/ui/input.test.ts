import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { cn } from "@/lib/cn";

import { fieldBaseClasses, Input } from "./input";
import { Select } from "./select";
import { Textarea } from "./textarea";

// R77-U 2: a field under 16 px makes iPhone Safari zoom the page on focus. Fields
// are 16 px on a phone and keep 14 px from `sm` up.
function classOf(html: string, tag: string): string[] {
  return (html.match(new RegExp(`<${tag}[^>]*class="([^"]*)"`))?.[1] ?? "").split(" ");
}

describe("field text size", () => {
  it("the shared field classes are 16 px on a phone and 14 px from sm up", () => {
    const list = fieldBaseClasses.split(" ");
    expect(list).toContain("text-base");
    expect(list).toContain("sm:text-sm");
    expect(list).not.toContain("text-sm");
  });

  it.each([
    ["Input", "input", createElement(Input)],
    ["Textarea", "textarea", createElement(Textarea)],
    ["Select", "select", createElement(Select, null, createElement("option", null, "One"))],
  ])("%s renders them", (_name, tag, element) => {
    const list = classOf(renderToStaticMarkup(element), tag);
    expect(list).toContain("text-base");
    expect(list).toContain("sm:text-sm");
    expect(list).not.toContain("text-sm");
  });

  it("/u keeps 16 px at every width, without repeating the phone size", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../../app/u/[token]/upload-link-form.tsx", import.meta.url)),
      "utf8",
    );
    expect(source).not.toContain('className="text-base"');
    expect(source.match(/className="sm:text-base"/g)).toHaveLength(2);
    const list = cn(fieldBaseClasses, "sm:text-base").split(" ");
    expect(list).toContain("text-base");
    expect(list).toContain("sm:text-base");
    expect(list).not.toContain("sm:text-sm");
  });
});
