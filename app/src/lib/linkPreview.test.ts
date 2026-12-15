import { describe, expect, it } from "vitest";

import { CLIENT_LINK_PREVIEW, siteLinkPreview } from "./linkPreview";

describe("siteLinkPreview: the link preview every page shares", () => {
  it("marks the site as a website named Vibe Socials, in US English", () => {
    const { openGraph } = siteLinkPreview({ NEXTAUTH_URL: "https://vibesocials.wtf" });
    expect(openGraph).toMatchObject({ type: "website", siteName: "Vibe Socials", locale: "en_US" });
  });

  it("asks for the large picture card on X", () => {
    expect(siteLinkPreview({}).twitter).toEqual({ card: "summary_large_image" });
  });

  // Next fills og:title and og:description from each page's own title and
  // description only when openGraph leaves them out, and the X card from
  // those. A title here would give every page the home page's preview.
  it("leaves the title and description to each page", () => {
    const { openGraph, twitter } = siteLinkPreview({});
    for (const part of [openGraph, twitter] as Record<string, unknown>[]) {
      expect(part).not.toHaveProperty("title");
      expect(part).not.toHaveProperty("description");
    }
  });

  // The picture itself is app/opengraph-image.png, which Next adds with its
  // size and type; images set here would replace it.
  it("names no picture of its own", () => {
    const { openGraph, twitter } = siteLinkPreview({});
    expect(openGraph).not.toHaveProperty("images");
    expect(twitter).not.toHaveProperty("images");
  });

  it("makes the picture's address absolute from NEXTAUTH_URL, without its trailing slash", () => {
    expect(siteLinkPreview({ NEXTAUTH_URL: " https://vibesocials.wtf/ " }).metadataBase?.toString()).toBe(
      "https://vibesocials.wtf/",
    );
    expect(siteLinkPreview({ NEXTAUTH_URL: "https://staging.example.test" }).metadataBase?.toString()).toBe(
      "https://staging.example.test/",
    );
  });

  // The root layout calls this for every page: a bad setting must cost the
  // preview its absolute address at most, never the page.
  it("falls back to https://vibesocials.wtf when NEXTAUTH_URL is unset or not an address", () => {
    for (const value of [undefined, "", "   ", "vibesocials.wtf", "not a url"]) {
      expect(siteLinkPreview({ NEXTAUTH_URL: value }).metadataBase?.toString(), String(value)).toBe(
        "https://vibesocials.wtf/",
      );
    }
  });
});

describe("CLIENT_LINK_PREVIEW: what a client sees when an operator texts them a link", () => {
  it("has a line for each kind of client link", () => {
    expect(Object.keys(CLIENT_LINK_PREVIEW).sort()).toEqual(["connect", "report", "review", "upload"]);
  });

  it("each line is one plain sentence or two, short enough for a chat preview", () => {
    for (const [kind, line] of Object.entries(CLIENT_LINK_PREVIEW)) {
      expect(line, kind).toMatch(/^[A-Z][^\n]*\.$/);
      expect(line.length, kind).toBeLessThanOrEqual(110);
    }
  });

  // The pages are reached by anyone holding the link; the preview is built
  // without a request, so it can never name the business or the person.
  it("is the same for every link: no business, person or address in it", () => {
    for (const [kind, line] of Object.entries(CLIENT_LINK_PREVIEW)) {
      expect(line, kind).not.toMatch(/https?:|@|\$\{/);
    }
  });

  it("the three pages a client needs no account for say so", () => {
    for (const kind of ["upload", "review", "connect"] as const) {
      expect(CLIENT_LINK_PREVIEW[kind], kind).toContain("No Vibe Socials account needed.");
    }
  });
});
