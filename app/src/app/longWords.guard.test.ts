import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * R78-W: a string with no break points (a file name, a URL, an email address,
 * a Google resource name) ran out of its box on a 360 px phone and made the
 * page scroll sideways; five lines were patched one at a time. Text now wraps
 * inside its box for the whole app, and the flex rows that would still refuse
 * to shrink below their longest word let it shrink.
 */

function read(path: string): string {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
}

/** The class attribute of the nearest element opened before `anchor`. */
function openingTagBefore(source: string, anchor: string): string {
  const at = source.indexOf(anchor);
  expect(at, anchor).toBeGreaterThan(-1);
  const open = source.lastIndexOf("<", source.lastIndexOf(">", at));
  return source.slice(open, source.indexOf(">", open) + 1);
}

describe("the app's default: a word that cannot fit breaks inside its box", () => {
  const css = read("./globals.css");
  const body = css.match(/\nbody \{[^}]*\}/)?.[0] ?? "";

  it("body sets overflow-wrap: break-word, which every element inherits", () => {
    expect(body).toContain("overflow-wrap: break-word;");
  });

  it("does not break every word anywhere (that would split ordinary words at line ends)", () => {
    expect(css).not.toMatch(/word-break:\s*break-all/);
  });
});

// Each place a review found, with the text it shows. None may opt out of
// wrapping (nowrap or truncate), so the body rule reaches it.
const PLACES: [file: string, anchor: string][] = [
  ["../components/create-post-form.tsx", "{refusedFileLine(refusedFile)}"],
  ["../components/create-post-form.tsx", "{lostFileLine(lostFile)}"],
  ["./u/[token]/upload-link-form.tsx", '<p className="mt-1 text-sm">{uncertainText(failures)}</p>'],
  ["./u/[token]/upload-link-form.tsx", "? `${sentCount} of ${total} files arrived. ${uncertainText(failures)}`"],
  ["../components/settings-form.tsx", '{companyWebsite || "Not set."}'],
  ["../components/settings-form.tsx", "{previewCaption()}"],
  ["../components/google-business-location-form.tsx", "{savedLocationLine(savedTitle, savedName)}"],
  ["../components/account-section.tsx", "{email}</p>"],
  ["../components/ui/toast.tsx", "{toast.message}"],
];

describe("each place a long word was found can wrap", () => {
  it.each(PLACES)("%s: %s", (file, anchor) => {
    const tag = openingTagBefore(read(file), anchor);
    expect(tag).not.toMatch(/\b(truncate|whitespace-nowrap|text-nowrap|break-normal)\b/);
  });
});

// overflow-wrap: break-word does not lower a box's min-content width, so a
// flex child still grows to its longest word unless it may shrink (min-w-0).
describe("flex children that hold a long word may shrink", () => {
  it("the toast's text, beside its icon and dismiss button", () => {
    expect(openingTagBefore(read("../components/ui/toast.tsx"), "{toast.message}")).toMatch(/className="[^"]*\bmin-w-0\b[^"]*"/);
  });

  it("the Alert's body, beside its icon", () => {
    expect(read("../components/ui/alert.tsx")).toContain('<div className="flex min-w-0 flex-col gap-1">');
  });

  it("the saved Maps location, beside its button on wider screens", () => {
    const source = read("../components/google-business-location-form.tsx");
    const at = source.indexOf("{savedLocationLine(savedTitle, savedName)}");
    const box = source.lastIndexOf('<div className="min-w-0">', at);
    expect(box).toBeGreaterThan(-1);
    expect(source.slice(box, at)).not.toContain("</div>");
  });
});

// R79: break-word only helps a box whose width is already set. A box that takes
// its width from its content (a child of an items-start or items-center column,
// or a flex child with no min-w-0) is still as wide as its longest word. Each
// such place a review found carries the stronger rule itself.
const SELF_SIZED: [file: string, anchor: string][] = [
  ["../components/composer/draft-offer.tsx", "{text}</p>"],
  ["./join/[token]/join-view.tsx", "You&apos;re already in {workspaceName}"],
  ["./join/[token]/join-view.tsx", "Join {preview.workspaceName}?"],
  ["./reviews/print-card/print-card.tsx", "{businessName}</h1>"],
  ["./c/[token]/page.tsx", "{connection.ended"],
  ["./settings/page.tsx", "<p>{oauthResult.message}</p>"],
  ["../components/google-business-location-form.tsx", "{[location.title || location.resourceName, location.address]"],
];

describe("a box sized by its content still breaks a long word", () => {
  it.each(SELF_SIZED)("%s: %s", (file, anchor) => {
    const source = read(file);
    const at = source.indexOf(anchor);
    expect(at, anchor).toBeGreaterThan(-1);
    // The nearest opening tag at or before the text (the text's own element, or its wrapper).
    const before = source.slice(0, at + anchor.length);
    const tags = [...before.matchAll(/<[a-zA-Z][^<>]*className="[^"]*"/g)].slice(-2).map((m) => m[0]);
    expect(tags.some((tag) => tag.includes("[overflow-wrap:anywhere]")), tags.join(" | ")).toBe(true);
  });
});
