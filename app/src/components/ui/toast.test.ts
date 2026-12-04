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
