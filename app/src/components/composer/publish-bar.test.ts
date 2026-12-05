import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  barTikTokDeclaration,
  composerPageView,
  FILE_LOST_PRESS_TOAST,
  submitButtonLabel,
  submitControl,
  UNTOUCHED_SUBMIT_MESSAGE,
} from "../create-post-form";
import { TikTokConsentDeclaration } from "../tiktok-post-settings";
import { ToastProvider } from "../ui/toast";
import { AI_CAPTION_WAIT_MESSAGE, AI_DESCRIPTION_WAIT_MESSAGE } from "./useCaptionBox";
import { PUBLISH_BAR_OFFSET_VAR, PUBLISH_BAR_SCROLL_PADDING, PublishBar, publishBarOffset } from "./publish-bar";

const base = {
  loading: false,
  caption: "hello",
  tiktokBlock: null,
  fileBlock: null,
  untouchedMessage: null,
  platformAlert: null,
  pageError: null,
  aiWait: null,
};

const render = (
  control: ReturnType<typeof submitControl>,
  dialogOpen = false,
  tiktokDeclaration: { brandedContent: boolean } | null = null,
) => renderToStaticMarkup(createElement(PublishBar, { formId: "create-post", control, dialogOpen, tiktokDeclaration }));

describe("submitControl: the one source for the form's button and the bar", () => {
  it("every page state and publish mode: the label is the page's own", () => {
    for (const pageState of ["untouched", "text", "file"] as const) {
      for (const mode of ["now", "schedule", "draft"] as const) {
        for (const loading of [false, true]) {
          const view = composerPageView({
            pageState,
            connected: ["instagram", "x"],
            deselected: new Set(),
            mimeType: pageState === "file" ? "image/jpeg" : null,
            mode,
            loading,
            triedSend: false,
          });
          const control = submitControl({ ...base, buttonLabel: view.buttonLabel, loading });
          expect(control.label).toBe(submitButtonLabel({ mode, noFile: pageState === "text", loading }));
          expect(control.loading).toBe(loading);
          const html = render(control);
          expect(html).toContain(control.label);
          if (loading) expect(html).toContain('aria-disabled="true"');
        }
      }
    }
  });

  it("disabled exactly when the form's button was: caption over the cap, TikTok blocked, a file not ready", () => {
    const control = (fields: Partial<Parameters<typeof submitControl>[0]>) =>
      submitControl({ ...base, buttonLabel: "Publish post", ...fields });
    expect(control({}).disabled).toBe(false);
    expect(control({ caption: "a".repeat(10_000) }).disabled).toBe(false);
    expect(control({ caption: "a".repeat(10_001) }).disabled).toBe(true);
    expect(control({ tiktokBlock: "Choose who can see this video." }).disabled).toBe(true);
    expect(control({ fileBlock: "Wait until the file is ready, then press the button again." }).disabled).toBe(true);
    // A sentence that only explains a press does not disable the button.
    expect(control({ untouchedMessage: UNTOUCHED_SUBMIT_MESSAGE }).disabled).toBe(false);
    expect(control({ platformAlert: "Select at least one platform." }).disabled).toBe(false);
  });

  it("the reason line for each blocking cause", () => {
    const reason = (fields: Partial<Parameters<typeof submitControl>[0]>) =>
      submitControl({ ...base, buttonLabel: "Publish post", ...fields }).reason;
    expect(reason({})).toBeNull();
    expect(reason({ untouchedMessage: UNTOUCHED_SUBMIT_MESSAGE })).toBe(UNTOUCHED_SUBMIT_MESSAGE);
    expect(reason({ platformAlert: "Select at least one platform." })).toBe("Select at least one platform.");
    expect(reason({ caption: "a".repeat(10_050) })).toBe(
      "Caption is too long: 10,050 / 10,000 characters.",
    );
    expect(reason({ tiktokBlock: "Choose who can see this video." })).toBe("TikTok: Choose who can see this video.");
    expect(reason({ fileBlock: "Wait until the file is ready, then press the button again." })).toBe(
      "Wait until the file is ready, then press the button again.",
    );
    expect(reason({ aiWait: AI_CAPTION_WAIT_MESSAGE })).toBe(AI_CAPTION_WAIT_MESSAGE);
    expect(reason({ aiWait: AI_DESCRIPTION_WAIT_MESSAGE })).toBe(AI_DESCRIPTION_WAIT_MESSAGE);
  });

  // R39 new-customer M1: an AI answer could land behind the confirmation.
  it("an AI request writing into the post disables the form's button and the bar, with the reason", () => {
    const control = submitControl({ ...base, buttonLabel: "Publish post", aiWait: AI_CAPTION_WAIT_MESSAGE });
    expect(control.disabled).toBe(true);
    expect(control.reason).toBe("Wait until the AI caption is ready.");
    const html = render(control);
    expect(html).toMatch(/<button[^>]*disabled=""/);
    expect(html).toContain("Wait until the AI caption is ready.");
  });
});

describe("PublishBar", () => {
  const control = submitControl({ ...base, buttonLabel: "Publish post" });

  it("a submit button for the form, in a bar fixed to the bottom above the safe area, below md only", () => {
    const html = render(control);
    const bar = html.match(/^<div[^>]*>/)?.[0] ?? "";
    expect(bar).toContain("fixed");
    expect(bar).toContain("bottom-0");
    expect(bar).toContain("md:hidden");
    expect(bar).toContain("bg-background");
    expect(bar).toContain("border-t");
    expect(bar).toContain("env(safe-area-inset-bottom)");
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*form="create-post"|<button[^>]*form="create-post"[^>]*type="submit"/);
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it("the button disabled with the form's button", () => {
    const html = render(submitControl({ ...base, buttonLabel: "Publish post", caption: "a".repeat(10_001) }));
    expect(html).toMatch(/<button[^>]*disabled=""/);
    expect(render(control)).not.toMatch(/<button[^>]*disabled=""/);
  });

  it("the reason line under the button, tied to it", () => {
    const html = render(submitControl({ ...base, buttonLabel: "Publish post", platformAlert: "Select at least one platform." }));
    expect(html).toContain("Select at least one platform.");
    expect(html).toContain('aria-describedby="publish-bar-reason"');
    expect(html).toContain('id="publish-bar-reason"');
    expect(render(control)).not.toContain("publish-bar-reason");
  });

  // R27 MM4 item 9: hidden, not removed, so the dialog's trigger is still on
  // the page when it closes and focus goes back to the bar's button.
  it("hidden while a confirm dialog is open, but still mounted", () => {
    const html = render(control, true);
    expect(html).toMatch(/^<div hidden=""/);
    expect(html).toContain('type="submit"');
  });
});

// Fix round 1, item 1: TikTok's declaration must sit right before the button
// the person presses, and on a phone that is the bar's.
describe("PublishBar: TikTok's consent declaration", () => {
  const declaration = (brandedContent: boolean) =>
    renderToStaticMarkup(createElement(TikTokConsentDeclaration, { brandedContent }));
  const viewFor = (pageState: "text" | "file", mode: "now" | "schedule" | "draft") =>
    composerPageView({
      pageState,
      connected: ["tiktok", "instagram", "x"],
      deselected: new Set(),
      mimeType: pageState === "file" ? "video/mp4" : null,
      mode,
      loading: false,
      triedSend: false,
    });

  it("TikTok selected with a video: the same declaration, directly above the button, in every publish mode", () => {
    for (const mode of ["now", "schedule", "draft"] as const) {
      const view = viewFor("file", mode);
      expect(view.selected).toContain("tiktok");
      const control = submitControl({ ...base, buttonLabel: view.buttonLabel });
      for (const brandedContent of [false, true]) {
        const html = render(control, false, barTikTokDeclaration({ selected: view.selected, brandedContent }));
        const text = declaration(brandedContent);
        expect(html, mode).toContain(text);
        // Nothing between the declaration and the button but the end of its wrapper.
        expect(html.slice(html.indexOf(text) + text.length, html.indexOf("<button"))).toBe("</div>");
      }
    }
  });

  it("TikTok not selected: no line", () => {
    const control = submitControl({ ...base, buttonLabel: "Publish post" });
    expect(barTikTokDeclaration({ selected: ["instagram", "x"], brandedContent: false })).toBeNull();
    expect(render(control, false, null)).not.toContain("By posting, you agree to TikTok");
  });

  it("text only: TikTok cannot be selected, so no line", () => {
    const view = viewFor("text", "now");
    expect(view.selected).not.toContain("tiktok");
    expect(barTikTokDeclaration({ selected: view.selected, brandedContent: false })).toBeNull();
  });

  it("the bar, and so its line, is absent at md and up: the form's own line stays the one there", () => {
    const html = render(submitControl({ ...base, buttonLabel: "Publish post" }), false, { brandedContent: false });
    expect(html.match(/^<div[^>]*>/)?.[0]).toContain("md:hidden");
  });
});

// Fix round 1, item 3: the bar sat over the account menu (the header's sticky z-20 layer).
describe("PublishBar: what stays above it", () => {
  const zOf = (classes: string) => Number(classes.match(/(?:^|\s)z-\[?(\d+)\]?/)?.[1]);
  const bar = render(submitControl({ ...base, buttonLabel: "Publish post" })).match(/^<div[^>]*class="([^"]*)"/)?.[1] ?? "";
  const source = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");

  it("the bar is on layer 10, under the header (20), dialogs and the mobile drawer (50) and toasts (60)", () => {
    expect(zOf(bar)).toBe(10);
    expect(source("shell/top-bar.tsx")).toContain("sticky top-0 z-20");
    expect(source("ui/dialog.tsx")).toContain("fixed inset-0 z-50");
    expect(source("shell/mobile-drawer.tsx")).toContain("fixed inset-0 z-50");
    expect(source("ui/toast.tsx")).toContain("z-[60]");
  });
});

// Fix round 1, item 4a: toasts sat over the bar's button for 8 seconds.
describe("toasts sit above the bar", () => {
  it("the bar publishes its height as a CSS variable: its own height while shown, 0 when hidden (md and up)", () => {
    expect(PUBLISH_BAR_OFFSET_VAR).toBe("--publish-bar-offset");
    expect(publishBarOffset(97)).toBe("97px");
  });

  it("the toast container's bottom offset adds that variable, and nothing else changed", () => {
    const html = renderToStaticMarkup(createElement(ToastProvider, null, "page"));
    const container = html.match(/<div aria-live="polite"[^>]*class="([^"]*)"/)?.[1] ?? "";
    expect(container).toBe(
      "pointer-events-none fixed bottom-[calc(1rem+var(--publish-bar-offset,0px))] left-4 right-4 sm:left-auto sm:w-full sm:max-w-sm z-[60] flex flex-col gap-2",
    );
  });

  it("the lost-file toast says what to do, true on a phone and a desktop", () => {
    expect(FILE_LOST_PRESS_TOAST).toBe(
      "Nothing was sent: the photo or video could not be added. Add it again, or press the button again to post without it.",
    );
    expect(FILE_LOST_PRESS_TOAST).not.toContain("above");
  });
});

// Fix round 1, item 4b: a long reason wraps to two lines instead of being cut at one.
describe("PublishBar: the reason line", () => {
  it("may wrap to two lines", () => {
    const html = render(submitControl({ ...base, buttonLabel: "Publish post", platformAlert: "Select at least one platform." }));
    const line = html.match(/<p id="publish-bar-reason" class="([^"]*)"/)?.[1] ?? "";
    expect(line).toContain("line-clamp-2");
    expect(line).not.toContain("truncate");
  });
});

describe("the room left under the form", () => {
  it("follows the bar's measured height, so a taller bar (TikTok's line, two reason lines) never covers the last control", () => {
    const form = readFileSync(path.join(__dirname, "..", "create-post-form.tsx"), "utf8");
    expect(form).toContain('<div aria-hidden className="h-[var(--publish-bar-offset,7rem)] md:hidden" />');
  });
});

// Fix round 1, item 4e: hidden while any of the page's dialogs is open, not
// only the publish confirm ("Remove all photos" keeps its open state inside
// AttachedPhotos, so the bar reads it from the page itself).
describe("PublishBar: hidden while any dialog is open", () => {
  it("hides itself whenever the page holds an open modal dialog", () => {
    const bar = render(submitControl({ ...base, buttonLabel: "Publish post" })).match(/^<div[^>]*class="([^"]*)"/)?.[1] ?? "";
    // R96-K: the shared Dialog's own marker (it has no aria-modal: dialog.tsx inertOutside).
    expect(bar.replaceAll("&amp;", "&").split(" ")).toContain("[body:has([data-modal-dialog])_&]:hidden");
  });

  it("every dialog on the page is one: the shared Dialog (publish confirm, Remove all photos) is a modal dialog", () => {
    const dialog = readFileSync(path.join(__dirname, "..", "ui/dialog.tsx"), "utf8");
    expect(dialog).toMatch(/role="dialog"\s+data-modal-dialog=""/);
    const photos = readFileSync(path.join(__dirname, "attached-photos.tsx"), "utf8");
    expect(photos).toContain("<ConfirmDialog");
    expect(dialog).toMatch(/export function ConfirmDialog[\s\S]*?<Dialog open=/);
  });

  // R27 MM4 item 9: hidden (display none, out of the accessibility tree), not
  // removed, so focus can go back to its button when the confirm closes.
  it("the publish confirm hides it with the hidden attribute", () => {
    expect(render(submitControl({ ...base, buttonLabel: "Publish post" }), true)).toMatch(/^<div hidden=""/);
  });
});

// Fix round 2, item 1: one declaration at every width, right above the one visible submit control.
describe("the form's own TikTok declaration", () => {
  const form = readFileSync(path.join(__dirname, "..", "create-post-form.tsx"), "utf8");

  it("is hidden below md exactly as the form's button is, so a phone has only the bar's", () => {
    expect(form).toMatch(
      /\{tiktokSelected \? \(\s*<div className="hidden md:block">\s*<TikTokConsentDeclaration brandedContent=\{tiktokMetadata\.brandedContent === true\} \/>\s*<\/div>\s*\) : null\}/,
    );
    expect(form).toContain('<span title={tiktokBlock ?? undefined} className="hidden md:inline">');
  });

  it("phone with TikTok: the bar's line (shown below md); desktop: the bar is gone, the form's line stays", () => {
    const html = render(submitControl({ ...base, buttonLabel: "Publish post" }), false, { brandedContent: false });
    expect(html.match(/By posting, you agree to TikTok/g)).toHaveLength(1);
    expect(html.match(/^<div[^>]*>/)?.[0]).toContain("md:hidden");
  });

  it("TikTok not selected: none in the bar, and the form's line is behind tiktokSelected", () => {
    expect(render(submitControl({ ...base, buttonLabel: "Publish post" }), false, null)).not.toContain("By posting");
  });
});

// Fix round 2, item 2: a bar hidden by a dialog measured 0, the spacer
// collapsed, and after the dialog closed the last controls sat under the bar.
describe("the bar's offset keeps its last real height", () => {
  it("first render: nothing written yet, so the toast and spacer fallbacks apply", () => {
    const form = readFileSync(path.join(__dirname, "..", "create-post-form.tsx"), "utf8");
    expect(form).toContain("h-[var(--publish-bar-offset,7rem)]");
  });

  it("a bar that grows (TikTok's line) is followed", () => {
    expect(publishBarOffset(97)).toBe("97px");
    expect(publishBarOffset(141)).toBe("141px");
  });

  it("a hidden bar (a dialog open, or md and up) measures 0 and writes nothing, so the offset stays", () => {
    expect(publishBarOffset(0)).toBeNull();
  });

  it("only a non-zero height is written, and unmounting still removes the variable", () => {
    const bar = readFileSync(path.join(__dirname, "publish-bar.tsx"), "utf8");
    expect(bar).toMatch(/const offset = publishBarOffset\(bar\.offsetHeight\);\s*if \(offset !== null\) root\.setProperty\(PUBLISH_BAR_OFFSET_VAR, offset\);/);
    expect(bar).toContain("root.removeProperty(PUBLISH_BAR_OFFSET_VAR);");
  });
});

// A control scrolled into view by the browser (Tab, a field focused by an
// error, scrollIntoView) could land under the bar (WCAG 2.4.11).
describe("the page's scroll padding keeps focused controls clear of the bar", () => {
  const bar = readFileSync(path.join(__dirname, "publish-bar.tsx"), "utf8");

  it("follows the bar's height variable, with no fallback: absent, the padding is auto (desktop unchanged)", () => {
    expect(PUBLISH_BAR_SCROLL_PADDING).toBe("var(--publish-bar-offset)");
    expect(PUBLISH_BAR_SCROLL_PADDING).not.toContain(",");
  });

  it("is set on the root, where the variable is written, and removed on unmount as the variable is", () => {
    expect(bar).toContain('root.setProperty("scroll-padding-bottom", PUBLISH_BAR_SCROLL_PADDING);');
    expect(bar).toMatch(/root\.removeProperty\(PUBLISH_BAR_OFFSET_VAR\);\s*root\.removeProperty\("scroll-padding-bottom"\);/);
  });
});

// R31 pages A1: a press the form refused said why only at the top of the form;
// the bar now carries the same line, without disabling the button.
describe("submitControl: the form's refusal line", () => {
  const control = (fields: Partial<Parameters<typeof submitControl>[0]>) =>
    submitControl({ ...base, buttonLabel: "Schedule post", ...fields });
  const refusal = "Please choose a valid date and time to schedule this post.";

  it("is the bar's reason and does not disable the button", () => {
    expect(control({ pageError: refusal }).reason).toBe(refusal);
    expect(control({ pageError: refusal }).disabled).toBe(false);
    expect(render(control({ pageError: refusal }))).toContain(refusal);
  });

  // R31 lead review: an old line must not hide what disables the button now.
  it("while the button is disabled, its disabling reason wins over an old line", () => {
    const old = "Please enter a caption for this post.";
    const tiktok = control({ pageError: old, tiktokBlock: "Choose who can see this video." });
    expect(tiktok.disabled).toBe(true);
    expect(tiktok.reason).toBe("TikTok: Choose who can see this video.");
    expect(control({ pageError: old, caption: "a".repeat(10_050) }).reason).toBe(
      "Caption is too long: 10,050 / 10,000 characters.",
    );
    const wait = "Wait until the file from your library has loaded, then press the button again.";
    expect(control({ pageError: old, fileBlock: wait }).reason).toBe(wait);
  });

  it("the untouched sentence still comes first; the refusal comes before standing reasons", () => {
    expect(control({ pageError: refusal, untouchedMessage: UNTOUCHED_SUBMIT_MESSAGE }).reason).toBe(UNTOUCHED_SUBMIT_MESSAGE);
    expect(control({ pageError: refusal, platformAlert: "Select at least one platform." }).reason).toBe(refusal);
  });
});
