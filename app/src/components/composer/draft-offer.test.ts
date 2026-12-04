import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { DraftOffer } from "./draft-offer";

describe("DraftOffer", () => {
  it("shows the line with Restore and Discard", () => {
    const html = renderToStaticMarkup(
      createElement(DraftOffer, { text: "You have an unsent post from 9:05 AM: \"Hi\"", onRestore() {}, onDiscard() {} }),
    );
    expect(html).toContain("You have an unsent post from 9:05 AM: &quot;Hi&quot;");
    expect(html).toContain(">Restore</button>");
    expect(html).toContain(">Discard</button>");
  });

  it("renders the kept caption as text, never as HTML", () => {
    const html = renderToStaticMarkup(createElement(DraftOffer, { text: "<img src=x onerror=alert(1)>" }));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("without handlers: only the line, no buttons", () => {
    const html = renderToStaticMarkup(createElement(DraftOffer, { text: "Your caption is back." }));
    expect(html).toContain("Your caption is back.");
    expect(html).not.toContain("<button");
  });

  // R73-C B7: the line asking for the file again can be dismissed.
  it("with onDismiss: a Dismiss button with its own name, and no Restore or Discard", () => {
    const html = renderToStaticMarkup(
      createElement(DraftOffer, { text: "Choose lesson.mp4 again to attach it.", onDismiss() {} }),
    );
    expect(html).toContain('aria-label="Dismiss this reminder"');
    expect(html).toContain(">Dismiss</button>");
    expect(html).not.toContain(">Restore</button>");
  });
});
