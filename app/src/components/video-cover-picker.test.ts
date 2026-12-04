import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { CoverChoice } from "@/lib/videoCover";

import { VideoCoverPicker } from "./video-cover-picker";

// R65 review L1: Create locks the cover during a waiting send through this
// prop, on the picker's own fieldset, so nothing wraps it.
describe("VideoCoverPicker - disabled", () => {
  const html = (value: CoverChoice, disabled?: boolean) =>
    renderToStaticMarkup(
      createElement(VideoCoverPicker, {
        videoUrl: "https://blob.example/v.mp4",
        durationSec: 10,
        value,
        onChange: () => {},
        ...(disabled === undefined ? {} : { disabled }),
      }),
    );
  const fieldsets = (markup: string) => markup.match(/<fieldset[^>]*>/g) ?? [];
  const FRAME: CoverChoice = { kind: "frame", timeMs: 0 };

  it("with disabled: its one fieldset is disabled, so the choices and the frame slider are", () => {
    const markup = html(FRAME, true);
    expect(fieldsets(markup)).toHaveLength(1);
    expect(fieldsets(markup)[0]).toContain('disabled=""');
    expect(markup.startsWith("<fieldset")).toBe(true);
  });

  it("without disabled: as now", () => {
    for (const markup of [html(FRAME), html(FRAME, false)]) {
      expect(fieldsets(markup)).toHaveLength(1);
      expect(fieldsets(markup)[0]).not.toContain(" disabled=\"\"");
      expect(markup.match(/<input[^>]*id="video-cover-frame"[^>]*>/)?.[0]).not.toContain(" disabled=\"\"");
    }
  });
});

// R73-T item 7: Google Business Profile gets no cover from us (the video goes to
// the location's photos and videos as uploaded bytes, googleBusinessProfileClient.ts),
// so Google picks its own, as X, TikTok and Pinterest do.
describe("VideoCoverPicker - where a cover is used", () => {
  it("names Google Business Profile among the platforms that pick their own", () => {
    const markup = renderToStaticMarkup(
      createElement(VideoCoverPicker, {
        videoUrl: "https://blob.example/v.mp4",
        durationSec: 10,
        value: { kind: "frame", timeMs: 0 },
        onChange: () => {},
      }),
    );
    expect(markup).toContain(
      "Used on YouTube, Instagram Reels, Facebook and LinkedIn. YouTube shows a custom cover only on verified channels. X, TikTok, Pinterest and Google Business Profile pick their own.",
    );
  });
});
