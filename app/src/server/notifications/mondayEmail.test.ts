import { describe, expect, it } from "vitest";

import type { LastWeek } from "@/server/mondayEmail/lastWeek";

import { goTarget } from "./links";
import { htmlToPlainText } from "./plainText";
import { buildMondayEmail } from "./mondayEmail";

const exactly = (count: number) => ({ count, atLeast: false });
const orMore = (count: number) => ({ count, atLeast: true });
type Read<K extends "reviews" | "calls"> = Extract<LastWeek[K], { state: "read" }>;
const reviews = (over: Partial<Read<"reviews">> = {}): LastWeek["reviews"] => ({
  state: "read",
  failed: 0,
  omitted: 0,
  week: exactly(2),
  before: exactly(1),
  toAnswer: exactly(1),
  answerAt: "accounts/1/locations/2",
  ...over,
});
const calls = (over: Partial<Read<"calls">> = {}): LastWeek["calls"] => ({
  state: "read",
  title: "Vibe Surf School",
  firstDay: "2026-12-17",
  lastDay: "2026-12-23",
  count: 9,
  before: 7,
  ...over,
});
const NONE = { state: "none" } as const;
const problem = (kind: "connection" | "try-later") => ({ state: "problem", problem: kind }) as const;

const WEEK: LastWeek = {
  firstDay: "2026-12-21",
  lastDay: "2026-12-27",
  posts: 5,
  reviews: reviews(),
  calls: calls(),
  hasLocation: true,
};

function build(over: Partial<LastWeek> = {}, name = "Vibe Surf School", appBaseUrl: string | null = "https://app.example.com") {
  return buildMondayEmail({ week: { ...WEEK, ...over }, workspaceName: name, workspaceId: "ws-1", appBaseUrl });
}
const text = (...args: Parameters<typeof build>) => htmlToPlainText(build(...args)!.html);
const subject = (...args: Parameters<typeof build>) => build(...args)!.subject;

describe("buildMondayEmail", () => {
  it("the whole email", () => {
    expect(subject()).toBe("Vibe Surf School last week: 5 posts, 2 new reviews");
    const go = "https://app.example.com/go?w=ws-1&to=";
    expect(text()).toBe(
      [
        "Last week at Vibe Surf School, 21 to 27 December:",
        "",
        "- 5 posts published",
        "- 2 new Google reviews (1 the week before)",
        "- 9 calls from Google from 17 to 23 December (7 the week before). Google sends these numbers a few days late.",
        "- 1 Google review to answer",
        "",
        `Answer your reviews: ${go}%2Freviews%3Flocation%3Daccounts%252F1%252Flocations%252F2`,
        "",
        `To stop these emails, turn off "Email me on Mondays what last week brought" in Settings, Posts and emails: ${go}%2Fsettings%23post-defaults.`,
        "",
        "— Vibe Socials",
      ].join("\n"),
    );
    expect(build()!.html).toContain("Last week at <b>Vibe Surf School</b>, 21 to 27 December:");
  });

  it("the subject names only what is above zero, one in the singular", () => {
    expect(subject({ posts: 1, reviews: reviews({ week: exactly(1) }) })).toBe("Vibe Surf School last week: 1 post, 1 new review");
    expect(subject({ posts: 0 })).toBe("Vibe Surf School last week: 2 new reviews");
    expect(subject({ reviews: NONE })).toBe("Vibe Surf School last week: 5 posts");
    expect(subject({ reviews: reviews({ week: orMore(50) }) })).toBe("Vibe Surf School last week: 5 posts, 50 or more new reviews");
    expect(subject({ posts: 0, reviews: NONE })).toBe("Vibe Surf School: last week, 21 to 27 December");
  });

  it("a week across two months, and across the year", () => {
    expect(text({ firstDay: "2026-12-28", lastDay: "2027-01-03" })).toContain(", 28 December to 3 January:");
    expect(text({ calls: calls({ firstDay: "2026-11-28", lastDay: "2026-12-04" }) })).toContain("from 28 November to 4 December (");
  });

  it("posts", () => {
    expect(text({ posts: 1 })).toContain("- 1 post published\n");
    expect(text({ posts: 0 })).toContain("- No posts published\n");
  });

  it.each([
    [exactly(1), exactly(0), "1 new Google review (none the week before)"],
    [exactly(0), exactly(3), "No new Google reviews (3 the week before)"],
    [orMore(50), exactly(12), "50 or more new Google reviews (12 the week before)"],
    [exactly(4), orMore(12), "4 new Google reviews (12 or more the week before)"],
    [exactly(0), exactly(0), "No new Google reviews"],
    // Google has more than was read and none of it was seen: a zero would be a guess.
    [orMore(50), orMore(0), "50 or more new Google reviews"],
    [exactly(2), orMore(0), "2 new Google reviews"],
  ])("new reviews %o, the week before %o: %s", (week, before, line) => {
    expect(text({ reviews: reviews({ week, before }) }).split("\n")).toContain(`- ${line}`);
  });

  it("none seen but Google has more: no line, never a zero for unknown", () => {
    expect(text({ reviews: reviews({ week: orMore(0), before: orMore(0) }) })).not.toContain("new Google review");
  });

  it("to answer, one and more", () => {
    expect(text({ reviews: reviews({ toAnswer: exactly(3) }) })).toContain("- 3 Google reviews to answer");
    expect(text({ reviews: reviews({ toAnswer: orMore(50) }) })).toContain("- 50 or more Google reviews to answer");
    expect(text({ reviews: reviews({ toAnswer: exactly(50) }) })).toContain("- 50 Google reviews to answer");
    expect(text({ reviews: reviews({ toAnswer: exactly(0) }) })).not.toContain("to answer");
  });

  it("the answer button opens the location with one waiting, by a link /go accepts; its name is nowhere else", () => {
    const { html } = build()!;
    const href = /href="([^"]*)"[^>]*>Answer your reviews</.exec(html)![1].replace(/&amp;/g, "&");
    const link = new URL(href);
    expect([link.pathname, link.searchParams.get("w")]).toEqual(["/go", "ws-1"]);
    expect(goTarget(link.searchParams.get("to"))).toBe("/reviews?location=accounts%2F1%2Flocations%2F2");
    expect(html.replace(/href="[^"]*"/g, "")).not.toContain("locations");
  });

  it.each([
    [{ count: 1, before: 0 }, "1 call from Google from 17 to 23 December (none the week before). Google"],
    [{ count: 0, before: 7 }, "No calls from Google from 17 to 23 December (7 the week before). Google"],
    [{ count: 9, before: null }, "9 calls from Google from 17 to 23 December. Google"],
  ])("calls %o", (over, line) => {
    expect(text({ calls: calls(over) })).toContain(`- ${line} sends these numbers a few days late.`);
  });

  it("no calls line for two weeks of zero, or zero without a comparison", () => {
    expect(text({ calls: calls({ count: 0, before: 0 }) })).not.toContain("calls");
    expect(text({ calls: calls({ count: 0, before: null }) })).not.toContain("calls");
  });

  it("the calls name the listing they are for, unless it has the business's own name", () => {
    const named = { calls: calls({ title: "Main Street" }) };
    const line = "- 9 calls from Google for Main Street from 17 to 23 December (";
    expect(text(named)).toContain(line);
    expect(text({ ...named, reviews: reviews({ failed: 1 }) })).toContain(line);
    expect(text({ ...named, reviews: problem("try-later") })).toContain(line);
    for (const title of ["Vibe Surf School", null]) {
      expect(text({ calls: calls({ title }) })).toContain("9 calls from Google from 17");
    }
  });

  it("some locations failed", () => {
    expect(text({ reviews: reviews({ failed: 1 }) })).toContain(
      "Couldn't read the reviews of 1 location this time, so they aren't counted here.",
    );
    expect(text({ reviews: reviews({ failed: 2 }) })).toContain("the reviews of 2 locations this time");
  });

  it("locations past the limit: none, one, several, and beside failed ones", () => {
    const one = "1 more location wasn't checked, so its reviews aren't counted here.";
    expect(text()).not.toContain("checked");
    expect(text({ reviews: reviews({ omitted: 1 }) }).split("\n")).toContain(one);
    expect(text({ reviews: reviews({ omitted: 4 }) }).split("\n")).toContain(
      "4 more locations weren't checked, so their reviews aren't counted here.",
    );
    const both = text({ reviews: reviews({ omitted: 1, failed: 1 }) }).split("\n");
    expect(both).toContain(one);
    expect(both).toContain("Couldn't read the reviews of 1 location this time, so they aren't counted here.");
  });

  const CHECK = "Check Google Business Profile under Connections in Settings.";
  it.each([
    ["both", { reviews: problem("try-later"), calls: problem("try-later") }, "Your Google reviews and calls couldn't be loaded this time."],
    ["both, one the connection", { reviews: problem("connection"), calls: problem("try-later") }, `Your Google reviews and calls couldn't be loaded this time. ${CHECK}`],
    ["reviews", { reviews: problem("connection") }, `Your Google reviews couldn't be loaded this time. ${CHECK}`],
    ["calls", { calls: problem("try-later") }, "Your Google calls couldn't be loaded this time."],
  ])("couldn't be loaded: %s, in one line and never as a zero", (_label, over, line) => {
    const lines = text(over).split("\n");
    expect(lines).toContain(line);
    expect(lines.filter((each) => each.includes("couldn't be loaded"))).toHaveLength(1);
    expect(lines.join("\n")).not.toMatch(/No (new Google reviews|calls)/);
  });

  it("the button: answer, else ask, else open; none without an address", () => {
    const quiet = reviews({ toAnswer: exactly(0), answerAt: null });
    expect(text({ reviews: quiet })).toContain("Ask for a review: https://app.example.com/go?w=ws-1&to=%2Freviews%2Fask");
    expect(text({ reviews: quiet, hasLocation: false })).toContain("Open Vibe Socials: https://app.example.com/go?w=ws-1&to=%2F\n");
    const bare = build({}, "Shop", null)!.html;
    expect(bare).not.toContain("href");
    expect(bare).not.toContain("Answer your reviews");
  });

  it("a name with &, < and quotes: as typed in the subject, escaped in the body", () => {
    const name = `Tom & "Jo's" <Café>`;
    expect(subject({}, name)).toBe(`${name} last week: 5 posts, 2 new reviews`);
    const { html } = build({ calls: calls({ title: `${name} 2` }) }, name)!;
    expect(html).not.toContain("<Café>");
    expect(html).toContain("<b>Tom &amp; &quot;Jo&#39;s&quot; &lt;Café&gt;</b>");
    expect(html).toContain("for Tom &amp; &quot;Jo&#39;s&quot; &lt;Café&gt; 2 from 17");
  });
});

describe("nothing to tell: no email", () => {
  const quietReviews = reviews({ week: exactly(0), before: exactly(0), toAnswer: exactly(0), answerAt: null });
  const quiet = { posts: 0, reviews: quietReviews, calls: calls({ count: 0, before: 0 }) };

  it("nothing anywhere, with or without Google, and a problem alone", () => {
    expect(build(quiet)).toBeNull();
    expect(build({ posts: 0, reviews: NONE, calls: NONE })).toBeNull();
    expect(build({ posts: 0, reviews: problem("connection"), calls: problem("connection") })).toBeNull();
    expect(build({ ...quiet, reviews: { ...quietReviews, failed: 1 } as LastWeek["reviews"] })).toBeNull();
    expect(build({ ...quiet, reviews: { ...quietReviews, omitted: 4 } as LastWeek["reviews"] })).toBeNull();
  });

  it("any one of them is enough", () => {
    expect(build({ ...quiet, posts: 1 })).not.toBeNull();
    expect(build({ ...quiet, reviews: reviews({ week: exactly(0), before: exactly(1), toAnswer: exactly(0) }) })).not.toBeNull();
    expect(build({ ...quiet, reviews: reviews({ week: exactly(0), before: exactly(0), toAnswer: exactly(1) }) })).not.toBeNull();
    expect(build({ ...quiet, calls: calls({ count: 0, before: 1 }) })).not.toBeNull();
  });
});
