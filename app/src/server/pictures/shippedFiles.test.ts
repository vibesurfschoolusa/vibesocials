import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The drawing library reads its own files from disk when it starts, so a
 * deployed function without them can draw nothing. The build writes down which
 * files each function gets. Only CI has a build to read: it builds before it
 * runs the tests.
 */
const ROUTES = ["api/auto-fill/picture-examples", "api/inngest"];
const NEEDED = ["index.node.js", "resvg.wasm", "Geist-Regular.ttf"];

describe.runIf(process.env.CI)("the functions that draw pictures", () => {
  it.each(ROUTES)("%s is deployed with the drawing library's files", (route) => {
    const list = fileURLToPath(new URL(`../../../.next/server/app/${route}/route.js.nft.json`, import.meta.url));
    const { files } = JSON.parse(readFileSync(list, "utf8")) as { files: string[] };
    const library = files.flatMap((file) => file.replace(/\\/g, "/").split("/@vercel/og/").slice(1));
    expect(library).toEqual(expect.arrayContaining(NEEDED));
  });
});
