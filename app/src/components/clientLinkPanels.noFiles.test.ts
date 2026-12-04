import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { UploadLinkPanelView } from "./media-library";

// R86-A fix round 1: the Media panel shows the server's sentence when the link takes no files.
const LINK = { id: "link-1", url: "https://app.example/u/T", uploadCount: 0, lastUsedAt: null, createdAt: "2026-12-04T10:00:00.000Z" };
const handlers = { busy: false, onCreate: () => {}, onCopy: () => {}, onReplace: () => {}, onTurnOff: () => {} };
const NOTICE = "Your client upload link takes no files until an owner of this workspace confirms their email address.";

describe("UploadLinkPanelView: a link that takes no files", () => {
  it("shows the sentence with the link", () => {
    const html = renderToStaticMarkup(createElement(UploadLinkPanelView, { link: LINK, ...handlers, noFilesNotice: NOTICE }));
    expect(html).toContain(NOTICE);
    expect(html).toContain("https://app.example/u/T");
  });

  it("says nothing without it", () => {
    const html = renderToStaticMarkup(createElement(UploadLinkPanelView, { link: LINK, ...handlers }));
    expect(html).not.toContain("takes no files");
  });
});
