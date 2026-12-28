import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { GEIST_REGULAR_BASE64 } from "./geistFont";

describe("the font in the code", () => {
  it("is the file Next.js ships: after an upgrade that changes it, look at some pictures and write the new bytes", () => {
    const installed = readFileSync(
      fileURLToPath(new URL("../../../node_modules/next/dist/compiled/@vercel/og/Geist-Regular.ttf", import.meta.url)),
    );
    expect(Buffer.from(GEIST_REGULAR_BASE64, "base64").equals(installed)).toBe(true);
  });
});
