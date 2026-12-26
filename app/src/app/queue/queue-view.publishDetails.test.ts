import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PublishDetails } from "./queue-view";

const render = (props: Parameters<typeof PublishDetails>[0]) => renderToStaticMarkup(createElement(PublishDetails, props));

// Red team follow-up 2026-12-24: the approver reads the address before approving.
describe("PublishDetails", () => {
  it("shows a Google button's whole address as text, not a link, and escapes it", () => {
    const url = `https://example.com/${"a".repeat(200)}?x=1&y=<b>`;
    const html = render({ google: [{ label: "Book button opens", text: url }] });
    expect(html).toContain("Google post");
    expect(html).toContain("Book button opens:");
    expect(html).toContain(url.replace("&", "&amp;").replace("<b>", "&lt;b&gt;"));
    expect(html).not.toContain("<a");
  });

  it("shows the photo descriptions", () => {
    const html = render({ altTexts: [{ label: "Photo 2 description", text: "A dog." }] });
    expect(html).toContain("Photo descriptions (alt text)");
    expect(html).toContain("Photo 2 description:");
    expect(html).toContain("A dog.");
    expect(html).not.toContain("Google post");
  });

  it("shows nothing for a post with neither", () => {
    expect(render({})).toBe("");
    expect(render({ google: [], altTexts: [] })).toBe("");
  });
});
