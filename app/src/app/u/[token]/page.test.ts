import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findActiveUploadLinkMock, formPropsMock, findLogoMock, linkTakesFilesMock } = vi.hoisted(() => ({
  linkTakesFilesMock: vi.fn(),
  findLogoMock: vi.fn(),
  findActiveUploadLinkMock: vi.fn(),
  formPropsMock: vi.fn(),
}));

vi.mock("@/lib/clientPageLogo", () => ({ findClientPageLogo: findLogoMock }));
vi.mock("@/server/uploadLink", () => ({ findActiveUploadLink: findActiveUploadLinkMock }));
vi.mock("@/app/api/upload/uploadBudget", () => ({ linkTakesFiles: linkTakesFilesMock }));
// The form is a client component; what the page hands it is what matters here.
vi.mock("./upload-link-form", () => ({
  UploadLinkForm: (props: Record<string, unknown>) => {
    formPropsMock(props);
    return createElement("form", null, "form");
  },
}));

import { UPLOAD_LINK_INACTIVE_MESSAGE } from "@/lib/uploadLink";

import UploadLinkPage, { metadata } from "./page";
import { CLIENT_LINK_PREVIEW } from "@/lib/linkPreview";

const TOKEN = "T".repeat(43);

async function render(token = TOKEN): Promise<string> {
  return renderToStaticMarkup(
    (await UploadLinkPage({ params: Promise.resolve({ token }) })) as ReactElement,
  );
}

beforeEach(() => {
  findActiveUploadLinkMock.mockReset();
  formPropsMock.mockReset();
  findLogoMock.mockReset();
  findLogoMock.mockResolvedValue(null);
  linkTakesFilesMock.mockReset();
  linkTakesFilesMock.mockResolvedValue(true);
});

describe("the upload link page", () => {
  it("shows an unknown and a revoked link identically, with only the sentence", async () => {
    // findActiveUploadLink gives null for both (src/server/uploadLink.test.ts).
    findActiveUploadLinkMock.mockResolvedValue(null);
    const unknown = await render("unknown");
    const revoked = await render(TOKEN);

    expect(unknown).toBe(revoked);
    expect(unknown).toContain(UPLOAD_LINK_INACTIVE_MESSAGE);
    // R11-pages L5: the h1 says what happened.
    expect(unknown).toMatch(/<h1[^>]*>This link is not active<\/h1>/);
    expect(unknown).not.toContain("<form");
    expect(formPropsMock).not.toHaveBeenCalled();
  });

  it("names the workspace and hands the form only the token and the name", async () => {
    findActiveUploadLinkMock.mockResolvedValue({
      id: "link-1",
      workspaceId: "ws-1",
      createdById: "owner-1",
      workspaceName: "Surf & Co",
    });

    const html = await render();

    expect(findActiveUploadLinkMock).toHaveBeenCalledWith(TOKEN);
    expect(html).toContain("Surf &amp; Co");
    expect(html).toMatch(/<h1[^>]*>Send photos and videos<\/h1>/);
    expect(findLogoMock).toHaveBeenCalledWith("ws-1");
    expect(formPropsMock).toHaveBeenCalledWith({ token: TOKEN });
    expect(html).not.toContain("ws-1");
    expect(html).not.toContain("link-1");
    expect(html).not.toContain("owner-1");
  });

  it("shows the workspace logo, and the product name on an inactive link", async () => {
    findLogoMock.mockResolvedValue("https://x.example/logos/ws-1/a.png");
    findActiveUploadLinkMock.mockResolvedValue({ id: "l", workspaceId: "ws-1", createdById: "o", workspaceName: "Surf" });
    expect(await render()).toContain('src="https://x.example/logos/ws-1/a.png"');
    findActiveUploadLinkMock.mockResolvedValue(null);
    expect(await render()).toContain("Vibe Socials");
  });
});

// F7 (R1 L8): a client sending files can read what happens to them.
describe("the upload link page: Terms and Privacy", () => {
  it("links to both under the form", async () => {
    findActiveUploadLinkMock.mockResolvedValue({
      id: "link-1",
      workspaceId: "ws-1",
      createdById: "owner-1",
      workspaceName: "Surf & Co",
    });
    const html = await render();
    expect(html).toMatch(/<a [^>]*href="\/terms"[^>]*>Terms<\/a>/);
    expect(html).toMatch(/<a [^>]*href="\/privacy"[^>]*>Privacy Policy<\/a>/);
    expect(html.indexOf('href="/privacy"')).toBeGreaterThan(html.indexOf("<form"));
  });

  it("links to both on the inactive-link sentence too", async () => {
    findActiveUploadLinkMock.mockResolvedValue(null);
    const html = await render("unknown");
    expect(html).toContain('href="/terms"');
    expect(html).toContain('href="/privacy"');
  });
});

// R86-A fix round 1: a link of a workspace with no confirmed owner takes no
// files, so the client is told before filling in the form.
describe("the upload link page when the link takes no files", () => {
  const LINK_ROW = { id: "link-1", workspaceId: "ws-1", createdById: "owner-1", workspaceName: "Surf Co" };
  const REFUSED = "This upload link can&#x27;t take files right now. Ask the business that sent it.";

  it("shows the sentence and no form", async () => {
    findActiveUploadLinkMock.mockResolvedValue(LINK_ROW);
    linkTakesFilesMock.mockResolvedValue(false);
    const html = await render();
    expect(html).toContain(REFUSED);
    expect(html).toContain("Surf Co");
    expect(html).not.toContain("<form");
    expect(formPropsMock).not.toHaveBeenCalled();
    expect(linkTakesFilesMock).toHaveBeenCalledWith("ws-1");
  });

  it("shows the form when it takes files, or when that can't be read (the upload still decides)", async () => {
    findActiveUploadLinkMock.mockResolvedValue(LINK_ROW);
    for (const answer of [true, "unknown"]) {
      formPropsMock.mockReset();
      linkTakesFilesMock.mockResolvedValue(answer);
      const html = await render();
      expect(html).toContain("<form");
      expect(html).not.toContain("can&#x27;t take files");
    }
  });
});

// R124-K: a parent sending photos of their child must know they may be posted.
describe("the upload link page: what the business may do with the files", () => {
  const LINK_ROW = { id: "link-1", workspaceId: "ws-1", createdById: "owner-1", workspaceName: "Surf & Co" };
  const NOTICE =
    "Surf &amp; Co may post what you send on its social media pages and Google listing. Send only photos and videos of people who agreed to be shown. For a child, ask a parent or guardian first.";

  it("says so with the business's name, above the form", async () => {
    findActiveUploadLinkMock.mockResolvedValue(LINK_ROW);
    const html = await render();
    expect(html).toContain(NOTICE);
    expect(html.indexOf(NOTICE)).toBeLessThan(html.indexOf("<form"));
    // A long business name breaks inside the line instead of widening the page.
    expect(html).toMatch(/<p class="[^"]*break-words[^"]*">Surf &amp; Co may post/);
  });

  it("says nothing of it when the link takes no files or is not active", async () => {
    findActiveUploadLinkMock.mockResolvedValue(LINK_ROW);
    linkTakesFilesMock.mockResolvedValue(false);
    expect(await render()).not.toContain("may post what you send");
    findActiveUploadLinkMock.mockResolvedValue(null);
    expect(await render()).not.toContain("may post what you send");
  });
});

describe("the upload link page's link preview", () => {
  it("tells the client what the link is for", () => {
    expect(metadata.description).toBe(CLIENT_LINK_PREVIEW.upload);
  });
});
