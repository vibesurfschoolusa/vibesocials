import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { YouTubePostSettings } from "./youtube-post-settings";

// R65 review L1: Create locks YouTube's settings during a waiting send through
// this prop, with no wrapper around the card.
describe("YouTubePostSettings - disabled", () => {
  const html = (disabled?: boolean) =>
    renderToStaticMarkup(
      createElement(YouTubePostSettings, {
        metadata: { privacyStatus: "unlisted" },
        onChange: () => {},
        ...(disabled === undefined ? {} : { disabled }),
      } as Parameters<typeof YouTubePostSettings>[0]),
    );
  const select = (markup: string) => markup.match(/<select[^>]*>/)?.[0] ?? "";

  it("with disabled: the privacy select is disabled", () => {
    expect(select(html(true))).toContain('id="youtube-privacy"');
    expect(select(html(true))).toContain('disabled=""');
  });

  it("without disabled: as now", () => {
    for (const markup of [html(), html(false)]) {
      expect(select(markup)).toContain('id="youtube-privacy"');
      expect(select(markup)).not.toContain(" disabled=\"\"");
    }
  });
});

// 2026-11-30: Unlisted is no longer "recommended"; the line says what each choice does.
describe("YouTubePostSettings - help line", () => {
  const markup = renderToStaticMarkup(
    createElement(YouTubePostSettings, { metadata: { privacyStatus: "public" }, onChange: () => {} }),
  );

  it("no longer recommends Unlisted", () => {
    expect(markup).not.toMatch(/recommended/i);
  });

  it("names all three options in one line", () => {
    expect(markup).toContain(
      "Public: anyone can find it on your channel and in search. Unlisted: only people with the link. Private: only you.",
    );
  });
});
