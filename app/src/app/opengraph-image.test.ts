import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The picture a link preview shows for any vibesocials.wtf page. Next serves
// it at /opengraph-image.png and adds og:image with its size and type, plus
// og:image:alt from opengraph-image.alt.txt (lib/linkPreview.ts).
const png = readFileSync(path.join(__dirname, "opengraph-image.png"));
const alt = readFileSync(path.join(__dirname, "opengraph-image.alt.txt"), "utf8");

describe("the link preview picture", () => {
  it("is a PNG of 1200 by 630 pixels, the size Facebook, LinkedIn, X and iMessage show large", () => {
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
  });

  // WhatsApp leaves out a preview picture much over 300 KB.
  it("is under 300 KB", () => {
    expect(png.length).toBeLessThan(300 * 1024);
  });

  // Next copies the file into og:image:alt exactly, so the file has no final
  // line break (seen on the preview build: the alt text ended in one).
  it("has alt text: one line with no line break after it, at most 420 characters (X's limit)", () => {
    expect(alt.length).toBeGreaterThan(20);
    expect(alt.length).toBeLessThanOrEqual(420);
    expect(alt).not.toMatch(/[\r\n]/);
    expect(alt).toBe(alt.trim());
  });
});
