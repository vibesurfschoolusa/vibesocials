import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// R111 "names" polish: in the flex-wrap row a link without min-w-0 never
// shrinks, so a long workspace name ran past the card instead of truncating.
describe("/admin workspace link", () => {
  it("can shrink, so truncate works", () => {
    const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
    const at = source.indexOf("href={`/admin/workspaces/${encodeURIComponent(row.id)}`}");
    expect(at).toBeGreaterThan(-1);
    const cls = source.slice(at).match(/className="([^"]*)"/)![1].split(/\s+/);
    for (const name of ["min-w-0", "max-w-full", "truncate"]) expect(cls).toContain(name);
  });
});
