import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// The layout loads next/font, so its source is read rather than imported.
const source = readFileSync(fileURLToPath(new URL("./layout.tsx", import.meta.url)), "utf8");

// R73-T item 5: the default description said "sync", which the app does not do.
describe("the default page description", () => {
  it("says what the app does: publish and schedule", () => {
    expect(source).toContain(
      'description: "Upload once, post everywhere. Publish and schedule one photo or video to all your social media accounts at once.",',
    );
    expect(source).not.toMatch(/\bsync\b/);
  });
});
