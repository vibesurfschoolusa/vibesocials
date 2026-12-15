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

// Link previews: one shared setting for every page, in lib/linkPreview.ts.
describe("link previews", () => {
  it("the root metadata takes the shared link preview", () => {
    expect(source).toContain('import { siteLinkPreview } from "@/lib/linkPreview";');
    expect(source).toMatch(/export const metadata: Metadata = \{\n(?:  \/\/[^\n]*\n)*  \.\.\.siteLinkPreview\(\),\n/);
  });
});
