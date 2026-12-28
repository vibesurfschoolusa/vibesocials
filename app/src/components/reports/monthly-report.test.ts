import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { summarizePostNumbers, type MonthlyReport, type ReportPost } from "@/lib/monthlyReport";

import { MonthlyReportView, ReportMonthPicker } from "./monthly-report";

function report(overrides: Partial<MonthlyReport> = {}): MonthlyReport {
  return {
    month: "2026-10",
    workspaceName: "Surf & Co",
    logoUrl: null,
    inProgress: false,
    postCount: 2,
    posts: [
      {
        publishedAt: "2026-10-12T10:00:00.000Z",
        caption: "Dawn patrol",
        media: { url: "https://blob.example/a.jpg", mimeType: "image/jpeg" },
        mediaCount: 3,
        platforms: [
          { platform: "Instagram", story: true, url: "https://www.instagram.com/stories/x/1/", numbers: {} },
          { platform: "X", story: false, url: null, numbers: { likes: 4, views: 0 } },
        ],
      },
      {
        publishedAt: "2026-10-02T10:00:00.000Z",
        caption: "Old one",
        media: null,
        mediaCount: 1,
        platforms: [{ platform: "LinkedIn", story: false, url: "https://www.linkedin.com/feed/update/urn:li:share:1", numbers: {} }],
      },
    ],
    totals: {
      resultsByPlatform: [
        { platform: "Instagram", count: 1 },
        { platform: "X", count: 1 },
      ],
      numbers: [{ key: "likes", label: "Likes", sum: 4, posts: 1 }],
    },
    listing: null,
    listingProblem: null,
    failed: [],
    ...overrides,
  };
}

function render(r: MonthlyReport, activityHref?: string): string {
  return renderToStaticMarkup(createElement(MonthlyReportView, { report: r, activityHref }));
}

describe("MonthlyReportView", () => {
  it("names the workspace and the month, and says months are UTC", () => {
    const html = render(report());
    expect(html).toContain("Surf &amp; Co");
    expect(html).toContain("October 2026");
    expect(html).toContain("Months are counted in UTC.");
  });

  it("shows the workspace's logo beside its name, at most 48 pixels high, and nothing without one", () => {
    const logo = "https://abc.public.blob.vercel-storage.com/logos/ws-1/0123456789abcdef.png";
    const html = render(report({ logoUrl: logo }));
    const img = html.match(/<img[^>]*data-report-logo[^>]*>/)?.[0] ?? "";
    expect(img).toContain(`src="${logo}"`);
    expect(img).toContain("max-h-12");
    // The logo sits in the same block as the heading, before it.
    expect(html.indexOf(img)).toBeLessThan(html.indexOf("Surf &amp; Co: October 2026"));
    expect(render(report())).not.toMatch(/<img[^>]*data-report-logo/);
  });

  // R109 screens L2: a dark logo with a transparent background vanished on the
  // dark theme. On screen it sits on a light backing; print drops the padding
  // (the print sheet already clears every background).
  it("shows the logo on a light backing on screen, with no padding in print", () => {
    const html = render(report({ logoUrl: "https://abc.public.blob.vercel-storage.com/logos/ws-1/0123456789abcdef.png" }));
    const img = html.match(/<img[^>]*data-report-logo[^>]*>/)?.[0] ?? "";
    expect(img).toMatch(/class="[^"]*\bbg-white\b[^"]*"/);
    expect(img).toMatch(/class="[^"]*\bp-1\b[^"]*"/);
    expect(img).toMatch(/class="[^"]*\bprint:p-0\b[^"]*"/);
  });

  it("keeps the logo's own shape in print, at most 48 pixels high", () => {
    const block = printBlock();
    expect(block).toMatch(/\[data-report\] img\[data-report-logo\][^{]*\{[^}]*height: auto !important[^}]*max-height: 48px !important/);
    expect(block).toMatch(/\[data-report\] img\[data-report-logo\][^{]*\{[^}]*width: auto !important/);
  });

  it("shows each post with its platforms, Stories, links and numbers", () => {
    const html = render(report());
    expect(html).toContain("Dawn patrol");
    expect(html).toContain("Oct 12, 2026");
    expect(html).toContain("3 photos");
    expect(html).toContain("Story");
    expect(html).toContain('href="https://www.instagram.com/stories/x/1/"');
    // The link's address is printed as text beside its label.
    expect(html).toContain(">https://www.instagram.com/stories/x/1/<");
    expect(html).toContain("Likes 4");
    expect(html).toContain("Views 0");
    expect(html).not.toContain("Comments");
  });

  it("shows a neutral placeholder, not an image, for a removed file", () => {
    const html = render(report({ posts: [report().posts[1]] }));
    expect(html).not.toContain("<img");
    expect(html).toContain("File removed");
  });

  it("states totals with the posts each number covers", () => {
    const html = render(report());
    expect(html).toContain("Posts published");
    expect(totalCards(html)).toContainEqual(["Likes", "4", "across 1 post"]);
  });

  it("R85: shows Views for YouTube only and Impressions for LinkedIn and Pinterest, as tiles and on rows", () => {
    const one = (platform: string, numbers: ReportPost["platforms"][number]["numbers"]): ReportPost => ({
      ...report().posts[1],
      platforms: [{ platform, story: false, url: null, numbers }],
    });
    const posts = [one("YouTube", { views: 500 }), one("LinkedIn", { impressions: 300 }), one("Pinterest", { impressions: 40 })];
    const html = render(report({ posts, postCount: 3, totals: { resultsByPlatform: [], numbers: summarizePostNumbers(posts) } }));
    expect(totalCards(html)).toContainEqual(["Views", "500", "across 1 post"]);
    expect(totalCards(html)).toContainEqual(["Impressions", "340", "across 2 posts"]);
    expect(html).toContain("Views 500");
    expect(html).toContain("Impressions 300");
    expect(html).toContain("Impressions 40");

    const noYouTube = posts.slice(1);
    const cards = totalCards(
      render(report({ posts: noYouTube, totals: { resultsByPlatform: [], numbers: summarizePostNumbers(noYouTube) } })),
    );
    expect(cards.map((card) => card[0])).toEqual(["Posts published", "Impressions"]);
  });

  it("says when only the 200 most recent are shown", () => {
    expect(render(report({ postCount: 245 }))).toContain("Showing the 2 most recent of 245.");
    expect(render(report())).not.toContain("Showing the");
  });

  it("leaves the listing out when there is none", () => {
    expect(render(report())).not.toContain("Google listing");
  });

  // On paper and on the client's page only the fact stands: what to do about it
  // is the workspace's, on its own screen.
  it.each([
    ["try-later", "Try again in a few minutes."],
    ["connection", "An owner can check Google Business Profile under Connections in Settings."],
  ] as const)("says when the listing's numbers didn't load (%s), with what to do only on the workspace's screen", (listingProblem, advice) => {
    const fact = "Couldn&#x27;t load this listing&#x27;s numbers from Google.";
    const own = render(report({ listingProblem }), "/activity");
    expect(own).toContain("Google listing");
    expect(own).toContain(fact);
    const unprinted = own.match(/<span data-report-noprint="[^"]*">(.*?)<\/span>/)?.[1] ?? "";
    expect(unprinted.replace(/<[^>]+>/g, "").trim()).toBe(advice);
    expect(own.includes('href="/settings#connections"')).toBe(listingProblem === "connection");

    const client = render(report({ listingProblem }));
    expect(client).toContain("Google listing");
    expect(client).toContain(fact);
    expect(client).not.toContain(advice);
    expect(client).not.toContain("/settings");
  });

  it.each([
    ["the workspace's page", "/activity"],
    ["the client's page", undefined],
  ])("says when Google has none for the month, with nothing to do about it: %s", (_label, activityHref) => {
    const html = render(report({ listingProblem: "no-numbers" }), activityHref);
    expect(html).toContain("Google listing");
    expect(html).toContain("Google has no numbers for this month.");
    expect(html).not.toContain("Couldn&#x27;t load");
    expect(html).not.toContain("Try again");
    // The first days of a month: they are on their way.
    expect(render(report({ listingProblem: "no-numbers", inProgress: true }), activityHref)).toContain(
      "Google has no numbers for this month yet.",
    );
  });

  // The numbers are read for the location chosen now, whatever was chosen in
  // that month, so an older report has to say whose they are.
  it("names the location the numbers are for", () => {
    const listing = {
      title: "Surf & Co, Main Street",
      daysCovered: 31,
      daysCounted: 31,
      partial: false,
      totals: { views: 120, calls: 5, directionRequests: 7, websiteClicks: 9 },
      previous: null,
    };
    expect(render(report({ listing }))).toContain("From Google, for Surf &amp; Co, Main Street. Numbers for 31 of 31 days.");
    // A location saved before its name was: nothing is made up.
    const unnamed = render(report({ listing: { ...listing, title: null } }));
    expect(unnamed).toContain(">Numbers for 31 of 31 days.");
    expect(unnamed).not.toContain("From Google");
  });

  it("states the listing's coverage and gives the change only with the month before", () => {
    const listing = {
      title: "Surf & Co",
      daysCovered: 27,
      daysCounted: 31,
      partial: false,
      totals: { views: 120, calls: 5, directionRequests: 7, websiteClicks: 9 },
      previous: null,
    };
    const without = render(report({ listing }));
    expect(without).toContain("Google listing");
    expect(without).toContain("Numbers for 27 of 31 days");
    expect(without).not.toContain(" up ");

    const withPrevious = render(
      report({
        listing: { ...listing, daysCovered: 31, previous: { views: 100, calls: 5, directionRequests: 9, websiteClicks: 9 } },
      }),
    );
    expect(withPrevious).toContain("up 20");
    expect(withPrevious).toContain("down 2");
    expect(withPrevious).toContain("no change");
  });

  it("says the month in progress is partial", () => {
    const html = render(
      report({
        inProgress: true,
        listing: {
          title: "Surf & Co",
          daysCovered: 5,
          daysCounted: 10,
          partial: true,
          totals: { views: 1, calls: 1, directionRequests: 1, websiteClicks: 1 },
          previous: null,
        },
      }),
    );
    expect(html).toContain("This month is not over yet");
  });

  it("shows the failures, linked to Activity, on the workspace's page only: the client's page leaves them out", () => {
    const failed = [{ platform: "Instagram", count: 2 }];
    const own = render(report({ failed }), "/activity");
    expect(own).toContain("Did not publish");
    expect(own).toContain("2 posts did not publish on Instagram");
    expect(own).toContain('href="/activity"');

    const client = render(report({ failed }));
    expect(client).not.toContain("Did not publish");
    expect(client).not.toContain("did not publish");
    expect(client).not.toContain("/activity");
  });

  it("carries a print stylesheet: no navigation or controls, posts kept whole, dark on white", () => {
    const html = render(report());
    expect(html).toContain("@media print");
    expect(html).toContain("break-inside: avoid");
    expect(html).toContain("[data-report-noprint]");
    expect(html).toContain("aside");
    // The sheet hides header and nav elements, so the report itself uses neither.
    expect(html).not.toMatch(/<(header|nav|aside)[\s>]/);
  });
});

/** The text of the report's @media print block, as rendered. */
function printBlock(): string {
  const html = render(report());
  const css = html.slice(html.indexOf("@media print"));
  return css.slice(0, css.indexOf("</style>"));
}

/** Every selector in globals.css that sets the theme's text colour (--foreground). */
function themeSelectors(): string[] {
  const css = readFileSync(fileURLToPath(new URL("../../app/globals.css", import.meta.url)), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const selectors = new Set<string>();
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/--foreground\s*:/.test(match[2])) continue;
    // Only the selector list: drop any statement (an @import) before it.
    const list = match[1].split(";").pop() ?? "";
    for (const selector of list.split(",")) selectors.add(selector.trim());
  }
  return [...selectors];
}

describe("the print sheet beats every theme state", () => {
  it("finds the theme selectors globals.css uses, including the system dark mode one", () => {
    expect(themeSelectors()).toEqual(expect.arrayContaining([":root", ":root:not(.light)", ":root.dark"]));
  });

  it("names each theme selector and sets every colour variable it sets with !important", () => {
    const block = printBlock();
    const rule = block.match(/([^{}]*):root[^{}]*\{([^{}]*--foreground[^{}]*)\}/);
    expect(rule, "a :root rule in the print block").not.toBeNull();
    const selectorList = rule![0].slice(0, rule![0].indexOf("{")).split(",").map((s) => s.trim());
    for (const selector of themeSelectors()) expect(selectorList, selector).toContain(selector);

    const declarations = rule![2].split(";").map((d) => d.trim()).filter((d) => d.startsWith("--"));
    expect(declarations.length).toBeGreaterThan(0);
    for (const declaration of declarations) expect(declaration, declaration).toMatch(/!important$/);
  });

  it("forces every text in the report to dark on white, not only the page", () => {
    const block = printBlock();
    expect(block).toMatch(/\[data-report\] \*[^{]*\{[^}]*color: #000000 !important/);
    expect(block).toMatch(/\[data-report\] \*[^{]*\{[^}]*background: transparent !important/);
  });
});

describe("ReportMonthPicker", () => {
  it("lists the months by name, selects the chosen one, and is left out of print", () => {
    const html = renderToStaticMarkup(
      createElement(ReportMonthPicker, { months: ["2026-11", "2026-10", "2026-09"], selected: "2026-10" }),
    );
    expect(html).toContain('name="month"');
    expect(html).toContain("November 2026 (so far)");
    expect(html).toMatch(/<option value="2026-10" selected="">October 2026<\/option>/);
    expect(html).toContain("data-report-noprint");
    expect(html).toContain('method="get"');
  });
});

describe("MonthlyReportView - a post without a file", () => {
  it("shows no picture and no removed-file placeholder", () => {
    const text = { ...report().posts[1], caption: "Wind is onshore", media: null, mediaCount: 0 };
    const html = render(report({ posts: [text] }));
    expect(html).toContain("Wind is onshore");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("File removed");
  });
});

// Go-live check 2026-11-11: on the first of a month the coverage read "1 of 1 days".
describe("MonthlyReportView — counted words", () => {
  it("reads 1 day when one day is counted", () => {
    const listing = {
      title: null,
      daysCovered: 1,
      daysCounted: 1,
      partial: true,
      totals: { views: 1, calls: 0, directionRequests: 0, websiteClicks: 0 },
      previous: null,
    };
    expect(render(report({ inProgress: true, listing }))).toContain("Numbers for 1 of 1 day so far");
  });
});

// Go-live check 2026-11-11: the report printed 1388 where the dashboard printed 1,238.
describe("MonthlyReportView — thousands separators", () => {
  it("formats every number a person reads", () => {
    const base = report();
    const html = render(
      report({
        postCount: 1388,
        posts: [{ ...base.posts[0], mediaCount: 1000, platforms: [{ platform: "X", story: false, url: null, numbers: { views: 1234567 } }] }],
        totals: {
          resultsByPlatform: [{ platform: "Instagram", count: 1388 }],
          numbers: [{ key: "views", label: "Views", sum: 1234567, posts: 1000 }],
        },
        listing: {
          title: null,
          daysCovered: 30,
          daysCounted: 30,
          partial: false,
          totals: { views: 1388, calls: 1000, directionRequests: 999, websiteClicks: 1234567 },
          previous: { views: 1000, calls: 1000, directionRequests: 999, websiteClicks: 1234567 },
        },
        failed: [{ platform: "X", count: 1000 }],
      }),
      // The workspace's own page: only it lists the failures.
      "/activity",
    );
    expect(totalCards(html)).toContainEqual(["Posts published", "1,388"]);
    expect(html).toContain("Instagram: 1,388");
    expect(totalCards(html)).toContainEqual(["Views", "1,234,567", "across 1,000 posts"]);
    expect(html).toContain("1,000 photos");
    expect(html).toContain("Views 1,234,567");
    expect(html).toContain(">1,388<");
    expect(html).toContain(">1,234,567<");
    expect(html).toContain("up 388");
    expect(html).toContain("1,000 posts did not publish on X");
    expect(html).toContain("Showing the 1 most recent of 1,388.");
  });
});

/** Each Totals card's texts, in order: label, number and, for a number, "across N posts". */
function totalCards(html: string): string[][] {
  const list = html.match(/<ul[^>]*data-report-totals[^>]*>([\s\S]*?)<\/ul>/)?.[1] ?? "";
  return [...list.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((card) =>
    [...card[1].matchAll(/<span[^>]*>([^<]*)<\/span>/g)].map((span) => span[1]),
  );
}

// Go-live check F2 item 3: the Totals are cards like the listing numbers.
describe("MonthlyReportView — totals as cards", () => {
  it("shows posts published first, then each number with the posts it covers", () => {
    const html = render(
      report({
        totals: {
          resultsByPlatform: [{ platform: "Instagram", count: 1 }],
          numbers: [
            { key: "views", label: "Views", sum: 4821, posts: 1 },
            { key: "likes", label: "Likes", sum: 12, posts: 2 },
          ],
        },
      }),
    );
    expect(totalCards(html)).toEqual([
      ["Posts published", "2"],
      ["Views", "4,821", "across 1 post"],
      ["Likes", "12", "across 2 posts"],
    ]);
  });

  it("puts the per-platform counts on one line under the cards", () => {
    const html = render(report());
    const cardsEnd = html.indexOf("</ul>", html.indexOf("data-report-totals"));
    expect(html.indexOf("Instagram: 1 · X: 1")).toBeGreaterThan(cardsEnd);
  });

  // R73-T item 9: the line says what its numbers count.
  it("labels the per-platform line", () => {
    expect(render(report())).toContain("<p>Posts per platform: Instagram: 1 · X: 1</p>");
  });

  it("uses the listing cards' look, two per row on a phone", () => {
    const html = render(report());
    const list = html.match(/<ul[^>]*data-report-totals[^>]*>/)?.[0] ?? "";
    expect(list).toContain("grid-cols-2");
    const card = html.match(/<ul[^>]*data-report-totals[^>]*><li[^>]*>/)?.[0] ?? "";
    expect(card).toContain("rounded-[var(--radius)] border border-border p-3");
    // A long number wraps inside its card instead of pushing it wider.
    expect(card).toContain("min-w-0");
  });

  it("a month with nothing published: only the posts published card, no empty ones", () => {
    const html = render(report({ postCount: 0, posts: [], totals: { resultsByPlatform: [], numbers: [] } }));
    expect(totalCards(html)).toEqual([["Posts published", "0"]]);
    expect(html).toContain("Nothing was published this month.");
  });

  it("only the kinds of number present get a card", () => {
    const html = render(report());
    expect(totalCards(html).map((card) => card[0])).toEqual(["Posts published", "Likes"]);
  });
});

// The client report page shows the logo in its header (hidden in print), so the
// report's own logo is on paper only there; the workspace's Reports page and the
// email keep it on screen.
describe("MonthlyReportView - logoPrintOnly", () => {
  const logo = "https://example.com/logo.png";
  it("keeps the logo on screen by default", () => {
    const html = render(report({ logoUrl: logo }));
    expect(html).toMatch(/<img data-report-logo="true" src="https:\/\/example\.com\/logo\.png" alt="" class="[^"]*"/);
    expect(html).not.toContain("hidden print:block");
  });
  it("shows it on paper only when asked", () => {
    const html = renderToStaticMarkup(createElement(MonthlyReportView, { report: report({ logoUrl: logo }), logoPrintOnly: true }));
    expect(html).toMatch(/<img data-report-logo="true" [^>]*class="[^"]*\bhidden print:block\b/);
  });
  it("renders nothing for a report without a logo either way", () => {
    const html = renderToStaticMarkup(createElement(MonthlyReportView, { report: report(), logoPrintOnly: true }));
    expect(html).not.toContain("<img data-report-logo");
  });
});


// F6: a Feed and Story post is listed once, with both of its placements.
describe("MonthlyReportView - a Feed and Story post", () => {
  const pairPost = {
    publishedAt: "2026-10-12T10:01:00.000Z",
    caption: "Pair",
    media: null,
    mediaCount: 1,
    platforms: [
      { platform: "Instagram", story: false, url: "https://www.instagram.com/p/abc/", numbers: {} },
      { platform: "Instagram", story: true, url: "https://www.instagram.com/stories/x/1/", numbers: {} },
    ],
  };

  it("shows Feed and Story for it, and both Instagram rows", () => {
    const html = render(report({ postCount: 1, posts: [{ ...pairPost, feedAndStory: true }] }));
    expect(html).toContain("Feed and Story");
    expect(html.match(/<span class="font-medium">Instagram<\/span>/g)).toHaveLength(2);
  });

  it("follows the pair link, not the platforms: a pair with no Instagram feed row is still tagged", () => {
    const html = render(
      report({
        postCount: 1,
        posts: [
          {
            ...pairPost,
            feedAndStory: true,
            platforms: [
              { platform: "Instagram", story: true, url: null, numbers: {} },
              { platform: "Facebook Page", story: false, url: null, numbers: {} },
            ],
          },
        ],
      }),
    );
    expect(html).toContain("Feed and Story");
  });

  it("does not tag a post without the link, whatever its platforms", () => {
    expect(render(report({ postCount: 1, posts: [pairPost] }))).not.toContain("Feed and Story");
  });

  it("shows no such label on any other post", () => {
    expect(render(report())).not.toContain("Feed and Story");
  });
});

// R57 pages-b sweep (#282's rule): every post repeats View post, so each
// link's name starts with its text and names the platform and the post.
describe("MonthlyReportView: View post names its post", () => {
  it("names its place in the list, the platform, the Story and the caption, then the new-tab hint", () => {
    const html = render(report());
    expect(html).toContain('aria-label="View post 1 on Instagram Story &quot;Dawn patrol&quot; (opens in a new tab)"');
    expect(html).toContain('aria-label="View post 2 on LinkedIn &quot;Old one&quot; (opens in a new tab)"');
  });

  // R58 client-journey L1: a Repeat series publishes one caption many times,
  // so each link names its post's place in the list as shown. Not a day: the
  // server's UTC day can differ from the local date the page shows.
  it("two posts with the same caption have different names, by their place in the list", () => {
    const post = (publishedAt: string) => ({
      publishedAt,
      caption: "Dawn patrol",
      media: null,
      mediaCount: 1,
      platforms: [{ platform: "LinkedIn", story: false, url: "https://www.linkedin.com/feed/update/urn:li:share:1", numbers: {} }],
    });
    const html = render(report({ postCount: 2, posts: [post("2026-10-19T10:00:00.000Z"), post("2026-10-12T10:00:00.000Z")] }));
    const names = [...html.matchAll(/aria-label="(View post [^"]*)"[^>]*>View post/g)].map((m) => m[1]);
    expect(names).toEqual([
      "View post 1 on LinkedIn &quot;Dawn patrol&quot; (opens in a new tab)",
      "View post 2 on LinkedIn &quot;Dawn patrol&quot; (opens in a new tab)",
    ]);
  });

  it("both links of one post share its number", () => {
    const html = render(
      report({
        postCount: 1,
        posts: [
          {
            publishedAt: "2026-10-12T10:00:00.000Z",
            caption: "",
            media: null,
            mediaCount: 1,
            platforms: [
              { platform: "Instagram", story: false, url: "https://www.instagram.com/p/1/", numbers: {} },
              { platform: "Instagram", story: true, url: "https://www.instagram.com/stories/x/1/", numbers: {} },
            ],
          },
        ],
      }),
    );
    expect(html).toContain('aria-label="View post 1 on Instagram &quot;Untitled post&quot; (opens in a new tab)"');
    expect(html).toContain('aria-label="View post 1 on Instagram Story &quot;Untitled post&quot; (opens in a new tab)"');
  });
});

// R82-T item 4, fix round 1: the report is the page people print, and a lazy
// image that never scrolled into view prints blank in some browsers (Ctrl+P
// gives no time to load it first), so its thumbnails load eagerly.
describe("the report's thumbnails load eagerly, for printing", () => {
  it("no thumbnail is lazy", () => {
    const html = render(report());
    expect(html).toContain('src="https://blob.example/a.jpg"');
    expect(html).not.toContain('loading="lazy"');
  });
});
