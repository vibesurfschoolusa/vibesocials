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

// R85: the creator declares whether the video is made for kids; No by default.
describe("YouTubePostSettings - made for kids", () => {
  const render = (metadata: Parameters<typeof YouTubePostSettings>[0]["metadata"], onChange = () => {}) =>
    renderToStaticMarkup(createElement(YouTubePostSettings, { metadata, onChange })).replace(/&#x27;/g, "'");
  const kidsSelect = (markup: string) => markup.match(/<select[^>]*id="youtube-made-for-kids"[\s\S]*?<\/select>/)?.[0] ?? "";

  it("offers YouTube's two answers, with No chosen when nothing was chosen", () => {
    const select = kidsSelect(render({ privacyStatus: "public" }));
    expect(select).toContain("Yes, it's made for kids");
    expect(select).toContain("No, it's not made for kids");
    expect(select).toMatch(/<option value="no" selected="">/);
  });

  it("shows Yes when the post says so", () => {
    expect(kidsSelect(render({ privacyStatus: "public", madeForKids: true }))).toMatch(/<option value="yes" selected="">/);
  });

  it("links to YouTube's explanation", () => {
    expect(render({ privacyStatus: "public" })).toContain('href="https://support.google.com/youtube/answer/9528076"');
  });

  it("a choice is passed on with the other settings", () => {
    const changes: unknown[] = [];
    const element = YouTubePostSettings({ metadata: { privacyStatus: "private" }, onChange: (m) => changes.push(m) });
    const find = (node: unknown): { props: { onChange: (e: unknown) => void } } | null => {
      if (!node || typeof node !== "object") return null;
      const n = node as { props?: { id?: string; children?: unknown } };
      if (n.props?.id === "youtube-made-for-kids") return n as { props: { onChange: (e: unknown) => void } };
      const kids = n.props?.children;
      for (const child of Array.isArray(kids) ? kids : [kids]) {
        const found = find(child);
        if (found) return found;
      }
      return null;
    };
    find(element)!.props.onChange({ target: { value: "yes" } });
    find(element)!.props.onChange({ target: { value: "no" } });
    expect(changes).toEqual([
      { privacyStatus: "private", madeForKids: true },
      { privacyStatus: "private", madeForKids: false },
    ]);
  });
});
