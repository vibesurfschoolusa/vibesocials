import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ListingMetricsResponse } from "@/app/api/insights/listing-metrics/route";
import type { ListingProblem } from "@/lib/listingMetrics";

import { ListingMetricsCardView } from "./listing-metrics-card";

type Listing = NonNullable<ListingMetricsResponse["listing"]>;

const LISTING: Listing = {
  title: "Surf Co",
  windowDays: 28,
  endDay: "2026-11-06",
  current: { views: 1240, calls: 30, directionRequests: 5, websiteClicks: 9 },
  previous: { views: 1240, calls: 18, directionRequests: 8, websiteClicks: 9 },
};
const TODAY = new Date("2026-11-10T15:00:00.000Z");

const render = (listing: Listing | null, today: Date = TODAY) =>
  renderToStaticMarkup(createElement(ListingMetricsCardView, { listing, today }));
const renderProblem = (problem: ListingProblem, viewerRole: "owner" | "member" | null = "owner") =>
  renderToStaticMarkup(createElement(ListingMetricsCardView, { listing: null, problem, today: TODAY, viewerRole }));
const words = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");

describe("ListingMetricsCardView", () => {
  it("shows the four numbers, each with its change against the 28 days before, and where they come from", () => {
    const html = render(LISTING);

    expect(html).toContain("Google listing, 28 days to 6 November");
    for (const label of ["Views", "Calls", "Direction requests", "Website clicks"]) expect(html).toContain(label);
    expect(html).toContain("1,240");
    expect(html).toContain("up 12");
    expect(html).toContain("down 3");
    expect(html).toContain("no change");
    expect(html).toContain("From Google, for Surf Co. Google&#x27;s numbers arrive two to three days late.");
    expect(html).not.toContain("no new numbers");
  });

  // The numbers are read from Google as the card shows, so an old end means
  // Google itself has nothing newer: reconnecting would change nothing.
  it("says Google sent nothing new when the window ends more than 10 days before today, and advises nothing", () => {
    expect(render(LISTING, new Date("2026-11-16T12:00:00.000Z"))).not.toContain("no new numbers");
    const html = render(LISTING, new Date("2026-11-17T12:00:00.000Z"));
    expect(html).toContain("Google listing, 28 days to 6 November");
    expect(words(html)).toContain("Google has sent no new numbers since 6 November.");
    expect(html).not.toContain("Settings");
    expect(html).toContain("two to three days late");
  });

  it("the dashboard passes the role it knows, or null when setup could not be read", () => {
    const home = readFileSync(join(__dirname, "dashboard-home.tsx"), "utf8");
    expect(home).toContain("<ListingMetricsCard workspaceId={workspaceId} viewerRole={setup?.role ?? null} />");
  });

  it("names the year when the window ends in another year", () => {
    expect(render({ ...LISTING, endDay: "2025-12-30" })).toContain("28 days to 30 December 2025");
  });

  it("shows no change line without earlier data", () => {
    const html = render({ ...LISTING, previous: null });
    expect(html).not.toContain("up ");
    expect(html).not.toContain("down ");
    expect(html).not.toContain("no change");
  });

  it("renders nothing without a listing or a day at Google", () => {
    expect(render(null)).toBe("");
  });
});

describe("ListingMetricsCardView when the numbers didn't load", () => {
  it.each([
    ["owner", "Check Google Business Profile under Connections in Settings."],
    ["member", "The workspace owner can check Google Business Profile under Connections in Settings."],
    // Lead review (R35): the dashboard's setup can fail to load, and then the
    // role is unknown: a sentence true for an owner and a member alike.
    [null, "An owner can check Google Business Profile under Connections in Settings."],
  ] as const)("sends whoever can fix the connection to Settings (%s)", (role, advice) => {
    const html = renderProblem("connection", role);
    expect(words(html)).toBe(`Google listingCouldn't load this listing's numbers from Google. ${advice}`);
    expect(html).toContain('href="/settings#connections"');
    expect(html).not.toContain('href="/connections"');
  });

  it("says to try again when Google didn't answer, with no word about the connection", () => {
    const html = renderProblem("try-later");
    // Not "reload": over the limit of reads, a reload can't help for some minutes.
    expect(words(html)).toBe(
      "Google listingCouldn't load this listing's numbers from Google. Try again in a few minutes.",
    );
    expect(html).not.toContain("href");
  });

  it("says when Google has none for the listing, with nothing to do about it", () => {
    const html = renderProblem("no-numbers");
    expect(words(html)).toBe("Google listingGoogle has no recent numbers for this listing.");
    expect(html).not.toContain("href");
  });
});

// Go-live check 2026-11-11: a number beside a counted word takes the singular for 1.
describe("ListingMetricsCardView — the window's days", () => {
  it("reads 1 day for a one-day window and 28 days otherwise", () => {
    expect(render({ ...LISTING, windowDays: 1 })).toContain("1 day to");
    expect(render(LISTING)).toContain("28 days to");
  });
});

// R35 new-customer L3: /connections only redirects old bookmarks to the top of
// Settings; every link in the app goes to the Connections section itself.
describe("no internal link to /connections", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  }

  it("names /settings#connections, never /connections", () => {
    const src = join(__dirname, "../..");
    // A path literal, or an address built on the app's URL; robots.ts keeps it
    // off search engines, which is not a link.
    const offenders = files(src)
      .filter((path) => !path.endsWith(join("app", "robots.ts")))
      .filter((path) => /(?:["'`]|\})\/connections(?:["'`#?]|\/(?!api))/.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
    // The redirect for old bookmarks stays.
    expect(readFileSync(join(src, "app/connections/page.tsx"), "utf8")).toMatch(/redirect\(/);
  });
});
