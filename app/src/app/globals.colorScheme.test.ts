import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * R109 screens L1: with no `color-scheme`, Chrome and Edge drew date and time
 * pickers and scrollbars in the light style on the dark theme, so the
 * calendar and clock buttons were black on a dark field. Each theme block
 * names its scheme.
 */

const css = readFileSync(fileURLToPath(new URL("./globals.css", import.meta.url)), "utf8");

/** The body of the first block that opens with `selector {` (after `from`). */
function block(selector: string, from = 0): string {
  const start = css.indexOf(`${selector} {`, from);
  expect(start, selector).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("}", start));
}

describe("globals.css color-scheme", () => {
  it("the light default says light", () => {
    expect(block(":root")).toMatch(/\bcolor-scheme:\s*light;/);
  });

  it("the system-dark block says dark", () => {
    const media = css.indexOf("@media (prefers-color-scheme: dark)");
    expect(media).toBeGreaterThan(-1);
    expect(block(":root:not(.light)", media)).toMatch(/\bcolor-scheme:\s*dark;/);
  });

  it("the in-app dark toggle says dark", () => {
    expect(block(":root.dark")).toMatch(/\bcolor-scheme:\s*dark;/);
  });
});
