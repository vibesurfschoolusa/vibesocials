import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// R73-T item 16: each variant's tint is 10% opacity (bg-success/10 and the
// like), so a toast was see-through: page text showed through it. The tint
// now sits on a solid card layer, in both themes (bg-card is a theme token).
const source = readFileSync(fileURLToPath(new URL("./toast.tsx", import.meta.url)), "utf8");

describe("a toast is opaque", () => {
  it("each toast has the solid card background under its tint", () => {
    const toast = source.match(/className=\{`pointer-events-auto[^`]*`\}/)?.[0] ?? "";
    expect(toast).toContain(" bg-card ");
  });

  it("the tint is a layer over it, not the toast's own background", () => {
    for (const tint of ["bg-success/10", "bg-destructive/10", "bg-primary/10"]) {
      expect(source).toContain(tint);
      expect(source).not.toMatch(new RegExp(`container: "[^"]*${tint.replace("/", "\/")}`));
    }
  });
});

// R78-W: a long file name with no spaces made the text as wide as the name,
// which pushed the dismiss button out of the toast. The text may now shrink.
describe("a toast's text", () => {
  it("may shrink below its longest word", () => {
    expect(source).toContain('<p className="min-w-0 flex-1 text-sm font-medium">{toast.message}</p>');
  });
});

// R77-U 5: the dismiss button was 20 px; a target is at least 24 px. The icon stays 16 px.
describe("the dismiss button", () => {
  it("is at least 24 px and keeps its 16 px icon", () => {
    const button = source.slice(source.indexOf('aria-label="Dismiss notification"'), source.indexOf("</button>", source.indexOf('aria-label="Dismiss notification"')));
    expect(button).toMatch(/className="[^"]*\bh-6 w-6\b[^"]*"/);
    expect(button).not.toContain("p-0.5");
    expect(button).toContain('<X className="h-4 w-4" />');
  });
});
