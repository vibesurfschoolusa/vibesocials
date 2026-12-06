import { describe, expect, it } from "vitest";

import { buildClientChangeRequestEmail, CHANGE_EMAIL_POSTS_LISTED, type ChangeRequestItem } from "./clientChangeRequestEmail";

const post: ChangeRequestItem = {
  scheduledFor: new Date("2026-11-12T15:00:00Z"),
  caption: "Dawn patrol tomorrow",
  note: "Use the other photo",
};

const shell = {
  workspaceId: "ws_1",
  workspaceName: "Surf Co",
  timeZone: null,
  appUrl: "https://app.example",
};

const base = { ...shell, posts: [post] };

/** One post's email with the post's fields changed. */
const one = (overrides: Partial<ChangeRequestItem>, extra: Partial<typeof shell> = {}) =>
  buildClientChangeRequestEmail({ ...shell, ...extra, posts: [{ ...post, ...overrides }] });

describe("buildClientChangeRequestEmail", () => {
  it("names the workspace in the subject and carries the date, caption, note and Queue link", () => {
    const email = buildClientChangeRequestEmail(base);

    expect(email.subject).toBe("Surf Co: your client asked for a change");
    expect(email.html).toContain("Thu, Nov 12, 2026, 3:00 PM UTC");
    expect(email.html).toContain("Dawn patrol tomorrow");
    expect(email.html).toContain("Use the other photo");
    expect(email.html).toContain('href="https://app.example/go?w=ws_1&amp;to=%2Fqueue"');
  });

  it("shows the time in the owner's own time zone when it is known (F4)", () => {
    const email = buildClientChangeRequestEmail({ ...base, timeZone: "America/New_York" });
    expect(email.html).toContain("Thu, Nov 12, 2026, 10:00 AM EST");
    expect(email.html).not.toContain("UTC");
  });

  it("shows only the first 100 characters of the caption", () => {
    const { html } = one({ caption: `${"a".repeat(100)}TAIL` });
    expect(html).toContain("a".repeat(100));
    expect(html).not.toContain("TAIL");
  });

  // R22 client-journey L4: a cut caption says so, and an emoji is never split.
  it("ends a cut caption with an ellipsis, cut between whole characters", () => {
    const { html } = one({ caption: `${"a".repeat(99)}🏄‍♂️🌊TAIL` });
    expect(html).toContain(`<strong>Caption:</strong> ${"a".repeat(99)}🏄‍♂️…</p>`);
  });

  it("a caption of 100 characters or fewer has no ellipsis", () => {
    const caption = "b".repeat(100);
    const { html } = one({ caption });
    expect(html).toContain(`<strong>Caption:</strong> ${caption}</p>`);
  });

  it("escapes every value", () => {
    const { html } = one(
      { caption: '<script>alert("c")</script>', note: "<img src=x onerror=alert(1)> & 'quotes'" },
      { workspaceName: "<i>Surf</i>", appUrl: 'https://app.example"><b>' },
    );

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<i>Surf");
    expect(html).not.toContain('"><b>');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &amp; &#39;quotes&#39;");
  });

  it("for a post without a Story, says it will not go out (as before)", () => {
    const { html } = buildClientChangeRequestEmail(base);
    expect(html).toContain("a change to a post in <strong>Surf Co</strong>. It is out of the schedule and will not go out until you schedule it again.");
    expect(html).not.toContain("Story");
  });

  it("for a Feed and Story post, speaks of the post and its Story together (F6)", () => {
    const { subject, html } = one({ withStory: true });
    expect(subject).toBe("Surf Co: your client asked for a change");
    expect(html).toContain(
      "a change to a post and its Story in <strong>Surf Co</strong>. Both are out of the schedule and will not go out until you schedule them again.",
    );
  });

  it("says so when the post has no time", () => {
    const { html } = one({ scheduledFor: null });
    expect(html).toContain("No time set");
  });

  // R124-F: later requests may fold into a later email; no promise about how often.
  it("says later requests may not get their own email and the Queue shows every one", () => {
    const { html } = buildClientChangeRequestEmail(base);
    expect(html).toContain("to see every post your client asked to change");
    expect(html).toContain("Changes your client asks for soon after this one may not get their own email. The Queue shows every one.");
    expect(html).not.toMatch(/at most one|every 10 minutes/);
  });

  // R124-F review: requests from before the previous email are counted apart, never as new.
  it("one new request and 3 earlier ones: the post reads as one, with a line for the rest", () => {
    const { subject, html } = buildClientChangeRequestEmail({ ...base, earlier: 3 });
    expect(subject).toBe("Surf Co: your client asked for a change");
    expect(html).toContain("a change to a post in <strong>Surf Co</strong>");
    expect(html).toContain("3 earlier requests are still waiting in the Queue.");
  });

  it("one earlier request: the line is singular", () => {
    const { html } = buildClientChangeRequestEmail({ ...base, earlier: 1 });
    expect(html).toContain("1 earlier request is still waiting in the Queue.");
  });

  it("no earlier requests: no such line", () => {
    const { html } = buildClientChangeRequestEmail({ ...base, earlier: 0 });
    expect(html).not.toContain("earlier request");
  });
});

// R124-F: change requests made while an owner's window is used fold into the next email.
describe("buildClientChangeRequestEmail for several posts", () => {
  const posts = (count: number): ChangeRequestItem[] =>
    Array.from({ length: count }, (_, i) => ({
      scheduledFor: new Date(Date.UTC(2026, 10, 12 + i, 15)),
      caption: `Caption number ${i + 1}`,
      note: `Note ${i + 1}`,
    }));

  it("names how many posts, and each one's time, caption start and note", () => {
    const { subject, html } = buildClientChangeRequestEmail({ ...shell, posts: posts(3) });
    expect(subject).toBe("Surf Co: your client asked for changes to 3 posts");
    expect(html).toContain(
      "Your client asked for changes to 3 posts in <strong>Surf Co</strong>. They are out of the schedule and will not go out until you schedule them again.",
    );
    for (const n of [1, 2, 3]) {
      expect(html).toContain(`Caption number ${n}`);
      expect(html).toContain(`Note ${n}`);
    }
    expect(html).toContain("Thu, Nov 12, 2026, 3:00 PM UTC");
    expect(html).toContain("Sat, Nov 14, 2026, 3:00 PM UTC");
    expect(html).toContain('href="https://app.example/go?w=ws_1&amp;to=%2Fqueue"');
  });

  it("says which posts take their Story with them", () => {
    const [first, second] = posts(2);
    const { html } = buildClientChangeRequestEmail({ ...shell, posts: [{ ...first, withStory: true }, second] });
    expect(html.match(/and its Story/g)).toHaveLength(1);
  });

  it(`lists the first ${CHANGE_EMAIL_POSTS_LISTED} and counts the rest`, () => {
    const { subject, html } = buildClientChangeRequestEmail({ ...shell, posts: posts(25) });
    expect(subject).toBe("Surf Co: your client asked for changes to 25 posts");
    expect(html).toContain(`Caption number ${CHANGE_EMAIL_POSTS_LISTED}<`);
    expect(html).not.toContain(`Caption number ${CHANGE_EMAIL_POSTS_LISTED + 1}<`);
    expect(html).toContain(`And ${25 - CHANGE_EMAIL_POSTS_LISTED} more: open the Queue to see them.`);
  });

  it("says 'at least' when there were more posts than it could read", () => {
    const { subject, html } = buildClientChangeRequestEmail({ ...shell, posts: posts(25), more: true });
    expect(subject).toBe("Surf Co: your client asked for changes to at least 25 posts");
    expect(html).toContain("changes to at least 25 posts in");
  });

  it("with earlier requests past what it could read, the 'at least' goes on the earlier line", () => {
    const { subject, html } = buildClientChangeRequestEmail({ ...shell, posts: posts(2), earlier: 498, more: true });
    expect(subject).toBe("Surf Co: your client asked for changes to 2 posts");
    expect(html).toContain("At least 498 earlier requests are still waiting in the Queue.");
  });

  it("escapes every listed value", () => {
    const { html } = buildClientChangeRequestEmail({
      ...shell,
      posts: [...posts(1), { scheduledFor: null, caption: "<b>bold</b>", note: "<img src=x>" }],
    });
    expect(html).not.toContain("<b>bold");
    expect(html).not.toContain("<img");
  });
});
