import { describe, expect, it } from "vitest";

import { SUPPORT_EMAIL } from "@/lib/siteInfo";

import { xMonthlyLimitMessage } from "@/lib/usageLimits";

import { buildLimitReachedEmail } from "./limitReachedEmail";

describe("buildLimitReachedEmail", () => {
  it("names the workspace in the subject", () => {
    const email = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind: "postsPerDay",
      limit: 20,
      day: new Date("2026-11-12T00:00:00Z"),
      resetsAt: null,
    });
    expect(email.subject).toBe("Surf Co reached a Vibe Socials limit");
  });

  it("posts per day: names the full day, says only that other days are not affected, and gives the support address", () => {
    const { html } = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind: "postsPerDay",
      limit: 20,
      day: new Date("2026-11-12T15:00:00Z"),
      resetsAt: null,
    });
    expect(html).toContain(
      "<p><strong>Surf Co</strong> reached its limit of 20 posts for November 12, 2026 (UTC). Posts on other days are not affected.</p>",
    );
    expect(html).not.toContain("possible again");
    expect(html).toContain(`write to ${SUPPORT_EMAIL}`);
  });

  // R10-pages L2: the day as the app writes its dates (utcDisplayDate), still the UTC date late in it.
  it("posts per day: the UTC date in the app's date style, also just before midnight UTC", () => {
    const { html } = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind: "postsPerDay",
      limit: 20,
      day: new Date("2026-11-15T23:59:00Z"),
      resetsAt: null,
    });
    expect(html).toContain("reached its limit of 20 posts for November 15, 2026 (UTC).");
  });

  it("X per month names the first of the next month", () => {
    const { html } = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind: "xPostsPerMonth",
      limit: 30,
      resetsAt: new Date("2027-01-01T00:00:00Z"),
    });
    expect(html).toContain(
      "<p>The X account connected to <strong>Surf Co</strong> has used its 30 X posts for December, counted across every workspace it posts from.</p>",
    );
    expect(html).toContain("Posts to every other platform still go out.");
    expect(html).toContain("X posts start again on Fri, Jan 1, 2027, 12:00 AM UTC.");
  });

  // R2-pages L4: the moment X starts again, in the recipient's own zone when known.
  it("X per month names the restart in the recipient's zone", () => {
    const { html } = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind: "xPostsPerMonth",
      limit: 30,
      resetsAt: new Date("2027-01-01T00:00:00Z"),
      timeZone: "America/New_York",
    });
    expect(html).toContain("X posts start again on Thu, Dec 31, 2026, 7:00 PM EST.");
  });

  it("YouTube per day starts again at midnight Pacific time", () => {
    const { html } = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind: "youtubeUploadsPerDay",
      limit: 10,
      resetsAt: new Date("2026-11-11T08:00:00Z"),
    });
    expect(html).toContain("has reached its limit of 10 YouTube uploads a day.");
    expect(html).toContain("Posts to every other platform still go out.");
    expect(html).toContain("YouTube uploads start again at midnight Pacific time.");
  });

  it("storage frees up when media is deleted", () => {
    const { html } = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind: "storage",
      limit: 5120 * 1024 * 1024,
      resetsAt: null,
    });
    expect(html).toContain("has used all of its 5.0 GB of media storage.");
    expect(html).toContain("Posting with media already in the library still works.");
    expect(html).toContain("Uploads work again as soon as media is deleted on the Media page.");
  });

  it("escapes the workspace name in the body", () => {
    const { html } = buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "<b>x</b>",
      planInSettings: false,
      appBaseUrl: null,
      kind: "storage",
      limit: 0,
      resetsAt: null,
    });
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
  });
});

// S1 fix round 2: "its limit of 1 YouTube uploads a day" read wrong with the plans' small limits.
describe("buildLimitReachedEmail counts agree with their number", () => {
  function html(kind: "postsPerDay" | "xPostsPerMonth" | "youtubeUploadsPerDay", limit: number): string {
    return buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName: "Surf Co",
      planInSettings: false,
      appBaseUrl: null,
      kind,
      limit,
      day: new Date("2026-11-12T00:00:00Z"),
      resetsAt: null,
    }).html;
  }

  it.each([
    [1, "post"],
    [2, "posts"],
    [10, "posts"],
  ])("posts per day: %i %s", (n, word) => {
    expect(html("postsPerDay", n)).toContain(`reached its limit of ${n} ${word} for November 12, 2026 (UTC).`);
  });

  it.each([
    [1, "X post"],
    [2, "X posts"],
    [10, "X posts"],
  ])("X posts: %i %s", (n, words) => {
    expect(html("xPostsPerMonth", n)).toContain(
      `has used its ${n} ${words} for this month, counted across every workspace it posts from.`,
    );
  });

  it.each([
    [1, "YouTube upload"],
    [2, "YouTube uploads"],
    [10, "YouTube uploads"],
  ])("YouTube uploads: %i %s", (n, words) => {
    expect(html("youtubeUploadsPerDay", n)).toContain(`has reached its limit of ${n} ${words} a day.`);
  });
});

// F4: with billing on, an owner raises the limit by changing the plan, not by writing in.
describe("buildLimitReachedEmail - where a higher limit comes from", () => {
  const base = {
    workspaceId: "ws_1",
    workspaceName: "Surf Co",
    kind: "postsPerDay" as const,
    limit: 20,
    day: new Date("2026-11-12T00:00:00Z"),
    resetsAt: null,
  };

  it("billing on: points to Settings, Plan through /go and not to writing in", () => {
    const { html } = buildLimitReachedEmail({ ...base, planInSettings: true, appBaseUrl: "https://vibesocials.wtf" });
    expect(html).toContain(
      `<p>For a higher limit, change this workspace's plan in <a href="https://vibesocials.wtf/go?w=ws_1&amp;to=%2Fsettings%23plan">Settings, Plan</a>.</p>`,
    );
    expect(html).not.toContain(SUPPORT_EMAIL);
  });

  it("billing on without a base URL names Settings, Plan without a link", () => {
    const { html } = buildLimitReachedEmail({ ...base, planInSettings: true, appBaseUrl: null });
    expect(html).toContain("<p>For a higher limit, change this workspace's plan in Settings, Plan.</p>");
  });

  it("billing off: the support address, exactly as before", () => {
    const { html } = buildLimitReachedEmail({ ...base, planInSettings: false, appBaseUrl: "https://vibesocials.wtf" });
    expect(html).toContain(`<p>If you need a higher limit, write to ${SUPPORT_EMAIL} and we will raise it.</p>`);
    expect(html).not.toContain("/go?");
  });
});

// R71 pubflow-newcust-2 L1: the X count is the X account's, across every
// workspace that posts from it, so the email says so instead of blaming the workspace.
describe("buildLimitReachedEmail - the X monthly limit names the X account", () => {
  const x = (limit: number, resetsAt: Date | null, workspaceName = "Surf Co") =>
    buildLimitReachedEmail({
      workspaceId: "ws_1",
      workspaceName,
      planInSettings: false,
      appBaseUrl: null,
      kind: "xPostsPerMonth",
      limit,
      resetsAt,
    });

  it("the exact first line, with the workspace name and the UTC month the count is for", () => {
    // The count's window ends 00:00 UTC on 1 December: the month is November.
    const { html } = x(30, new Date("2026-12-01T00:00:00Z"), "Surf & Co");
    expect(html.split("\n")[0]).toBe(
      "<p>The X account connected to <strong>Surf &amp; Co</strong> has used its 30 X posts for November, counted across every workspace it posts from.</p>",
    );
    expect(html).toContain("<p>Posts to every other platform still go out.</p>");
    expect(html).toContain("<p>X posts start again on Tue, Dec 1, 2026, 12:00 AM UTC.</p>");
    expect(html).not.toContain("<p><strong>Surf &amp; Co</strong> has used");
  });

  it("names the month as the stored refusal does", () => {
    const now = new Date("2026-11-20T10:00:00Z");
    expect(xMonthlyLimitMessage(30, now)).toContain("for November, counted across every workspace it posts from.");
    expect(x(30, new Date("2026-12-01T00:00:00Z")).html).toContain("for November, counted across every workspace it posts from.");
  });

  it("N = 1 reads 1 X post", () => {
    expect(x(1, new Date("2027-01-01T00:00:00Z")).html).toContain(
      "has used its 1 X post for December, counted across every workspace it posts from.",
    );
  });

  it("the subject is unchanged and names no limit", () => {
    expect(x(30, new Date("2026-12-01T00:00:00Z")).subject).toBe("Surf Co reached a Vibe Socials limit");
  });

  it("every other limit kind keeps its first line", () => {
    const other = (kind: "postsPerDay" | "youtubeUploadsPerDay" | "storage", limit: number) =>
      buildLimitReachedEmail({
        workspaceId: "ws_1",
        workspaceName: "Surf Co",
        planInSettings: false,
        appBaseUrl: null,
        kind,
        limit,
        day: new Date("2026-11-12T00:00:00Z"),
        resetsAt: null,
      }).html.split("\n")[0];
    expect(other("postsPerDay", 20)).toBe(
      "<p><strong>Surf Co</strong> reached its limit of 20 posts for November 12, 2026 (UTC). Posts on other days are not affected.</p>",
    );
    expect(other("youtubeUploadsPerDay", 6)).toBe(
      "<p><strong>Surf Co</strong> has reached its limit of 6 YouTube uploads a day.</p>",
    );
  });
});
