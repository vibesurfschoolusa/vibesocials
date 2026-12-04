import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// R77-U 3: Tailwind v4's `dark:` follows the phone's setting, not the app's
// theme, so a pill could be dark-mode text on a light page. Colours come from
// the theme tokens instead, as the Badge's do.
const SRC = fileURLToPath(new URL("../../../", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.ts$|\.testkit\.ts$/.test(name) ? [path] : [];
  });
}

describe("no dark: variants", () => {
  it("no non-test file in src uses a dark: class", () => {
    const hits = sourceFiles(SRC).filter((path) => /(^|[\s"'`])dark:/m.test(readFileSync(path, "utf8")));
    expect(hits).toEqual([]);
  });

  it("the review pill uses the Badge's theme tokens", () => {
    const source = readFileSync(fileURLToPath(new URL("./review-link-view.tsx", import.meta.url)), "utf8");
    expect(source).toMatch(/"inline-flex items-center gap-1\.5 rounded-full [^"]*bg-success\/10 [^"]*text-success-ontint"/);
    expect(source).toMatch(/"inline-flex items-center gap-1\.5 rounded-full [^"]*bg-warning\/10 [^"]*text-warning-ontint"/);
    expect(source).not.toMatch(/text-(emerald|amber)-/);
  });
});
