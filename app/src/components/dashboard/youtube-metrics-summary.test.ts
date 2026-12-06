import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_ORDER } from "@/lib/platforms";
import type { PostJobDTO } from "@/lib/postsDto";

import { YouTubeMetricsSummary } from "./youtube-metrics-summary";

const JOBS = [
  {
    id: "job",
    results: [
      {
        platform: "youtube",
        status: "success",
        externalPostId: "v1",
        metric: { views: 10, likes: 2, comments: 1 },
      },
    ],
  },
] as unknown as PostJobDTO[];

const render = (availablePlatforms: readonly (typeof PLATFORM_ORDER)[number][]) =>
  renderToStaticMarkup(createElement(YouTubeMetricsSummary, { jobs: JOBS, availablePlatforms }));

// Go-live check 2026-11-11: the card named Pinterest on a site that does not offer it.
describe("YouTubeMetricsSummary — the daily platforms it names", () => {
  it("names Pinterest when the site offers it", () => {
    expect(render(PLATFORM_ORDER)).toContain("Instagram, Facebook, LinkedIn and Pinterest numbers update once a day for a post&#x27;s first 7 days, then about once a week until it is 60 days old,");
  });

  it("does not name Pinterest when it is not configured", () => {
    const html = render(PLATFORM_ORDER.filter((platform) => platform !== "pinterest"));
    expect(html).toContain("Instagram, Facebook and LinkedIn numbers update once a day for a post&#x27;s first 7 days, then about once a week until it is 60 days old,");
    expect(html).not.toContain("Pinterest");
  });
});

// A German browser: toLocaleString() with no locale given formats as de-DE.
function asGermanBrowser() {
  const original = Number.prototype.toLocaleString;
  return vi.spyOn(Number.prototype, "toLocaleString").mockImplementation(function (
    this: number,
    locales?: Intl.LocalesArgument,
    options?: Intl.NumberFormatOptions,
  ) {
    return original.call(this, locales ?? "de-DE", options);
  });
}

// F1 round 2: the card's totals followed the browser's locale (1.238 in German).
describe("YouTubeMetricsSummary — the app's number format, whatever the browser's locale", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [999, "999"],
    [1000, "1,000"],
    [1238, "1,238"],
  ])("%i reads %s", (value, shown) => {
    asGermanBrowser();
    const jobs = [
      {
        id: "job",
        results: [
          { platform: "youtube", status: "success", externalPostId: "v1", metric: { views: value, likes: 0, comments: 0 } },
        ],
      },
    ] as unknown as PostJobDTO[];
    const html = renderToStaticMarkup(createElement(YouTubeMetricsSummary, { jobs, availablePlatforms: PLATFORM_ORDER }));
    expect(html).toContain(`>${shown}</dd>`);
  });
});

// R78-W: three fixed columns left about 82 px each on a 360 px phone, and a
// 7-digit total in text-2xl ran into the next column. The columns are now at
// least 8rem wide and wrap onto a new row when three do not fit, and a number
// never breaks across lines.
describe("YouTubeMetricsSummary — big totals on a phone", () => {
  const BIG = [
    {
      id: "job",
      results: [
        {
          platform: "youtube",
          status: "success",
          externalPostId: "v1",
          metric: { views: 9_999_999, likes: 9_999_999, comments: 9_999_999 },
        },
      ],
    },
  ] as unknown as PostJobDTO[];
  const html = renderToStaticMarkup(createElement(YouTubeMetricsSummary, { jobs: BIG, availablePlatforms: PLATFORM_ORDER }));

  it("wraps the columns instead of fixing three", () => {
    expect(html).toContain('<dl class="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-4">');
    expect(html).not.toContain("grid-cols-3");
  });

  it("keeps each number on one line", () => {
    expect(html.match(/<dd class="[^"]*\bwhitespace-nowrap\b[^"]*">9,999,999<\/dd>/g)).toHaveLength(3);
  });
});
