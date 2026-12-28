import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WAITING_LOCATIONS_MAX } from "@/lib/needsYou";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: () => {}, error: () => {} }) }));

import type { UserSettings } from "@/lib/userSettings";

import { renderedWorkspaceRefusal, WORKSPACE_CHANGED_SAVE_MESSAGE } from "@/lib/workspaceChanged";

import { COMPANY_WEBSITE_MAX_LENGTH, DEFAULT_HASHTAGS_MAX_LENGTH } from "@/app/api/settings/route";

import { readRecentCaptions, recentPostsRefusalText, SettingsForm } from "./settings-form";

const SETTINGS: UserSettings = {
  companyWebsite: "www.example.com",
  defaultHashtags: null,
  notifyOnPostComplete: true,
  notifyDailyDigest: true,
  notifyNewReviews: true,
  notifyMonthlyReport: true,
  notifyMondayEmail: true,
  requireApproval: false,
  googleButtonType: null,
  googleButtonUrl: null,
  businessFacts: null,
  brandVoice: null,
  brandVoiceExamples: null,
  trackWebsiteLinks: false,
};

const render = (settings: UserSettings, role: "owner" | "member" = "owner") =>
  renderToStaticMarkup(createElement(SettingsForm, { workspaceId: "ws-1", settings, role }));

// 2026-11-10: the new Google review email preference.
describe("SettingsForm — Notifications", () => {
  const reviewBox = /<input type="checkbox"([^>]*)\/><span[^>]*>Email me when a new Google review arrives<\/span>/;

  it("shows the new review checkbox, checked when the preference is on", () => {
    const match = reviewBox.exec(render(SETTINGS));
    expect(match).not.toBeNull();
    expect(match?.[1]).toContain('checked=""');
  });

  it("shows it unchecked when the preference is off, to a member too", () => {
    const match = reviewBox.exec(render({ ...SETTINGS, notifyNewReviews: false }, "member"));
    expect(match).not.toBeNull();
    expect(match?.[1]).not.toContain("checked");
  });
});

// 18b: the monthly report email preference, beside the other email switches.
describe("SettingsForm — monthly report email", () => {
  const monthlyBox = /<input type="checkbox"([^>]*)\/><span[^>]*>Email me the monthly report<\/span>/;

  it("shows the monthly report checkbox, checked when the preference is on", () => {
    const match = monthlyBox.exec(render(SETTINGS));
    expect(match).not.toBeNull();
    expect(match?.[1]).toContain('checked=""');
  });

  it("shows it unchecked when the preference is off, to a member too", () => {
    const match = monthlyBox.exec(render({ ...SETTINGS, notifyMonthlyReport: false }, "member"));
    expect(match).not.toBeNull();
    expect(match?.[1]).not.toContain("checked");
  });
});

// 2026-12-28: the Monday email preference, after the monthly report's.
describe("SettingsForm — Monday email", () => {
  const mondayBox = /<input type="checkbox"([^>]*)\/><span[^>]*>Email me on Mondays what last week brought<\/span>/;

  it("shows the checkbox after the monthly report's, checked when on, with what the email holds", () => {
    const html = render(SETTINGS);
    expect(mondayBox.exec(html)?.[1]).toContain('checked=""');
    expect(html.indexOf("Email me on Mondays")).toBeGreaterThan(html.indexOf("Email me the monthly report"));
    expect(html).toContain(
      "Sent to workspace owners: posts published, new Google reviews, calls from Google, and reviews to answer.",
    );
  });

  it("shows it unchecked when the preference is off, to a member too", () => {
    const match = mondayBox.exec(render({ ...SETTINGS, notifyMondayEmail: false }, "member"));
    expect(match).not.toBeNull();
    expect(match?.[1]).not.toContain("checked");
  });
});

// 2026-11-10: the workspace's default Google button.
describe("SettingsForm — Google posts", () => {
  it("shows an owner the Google posts group, with every button type and none", () => {
    const html = render(SETTINGS);

    expect(html).toContain("Google posts");
    expect(html).toContain("Add this button to every Google post");
    expect(html).toContain('id="googleButtonType"');
    for (const label of ["No button", "Book", "Order online", "Buy", "Learn more", "Sign up", "Call now"]) {
      expect(html).toContain(`>${label}</option>`);
    }
  });

  it("starts the link from the company website when no button is saved yet", () => {
    const html = render({ ...SETTINGS, googleButtonType: "BOOK" });

    expect(html).toContain('id="googleButtonUrl"');
    expect(html).toContain('value="https://www.example.com"');
  });

  it("shows the saved button and link", () => {
    const html = render({ ...SETTINGS, googleButtonType: "LEARN_MORE", googleButtonUrl: "https://e.com/more" });

    expect(html).toMatch(/<option value="LEARN_MORE" selected="">Learn more<\/option>/);
    expect(html).toContain('value="https://e.com/more"');
  });

  it("hides the link for no button and for Call now", () => {
    expect(render(SETTINGS)).not.toContain('id="googleButtonUrl"');
    expect(render({ ...SETTINGS, googleButtonType: "CALL" })).not.toContain('id="googleButtonUrl"');
  });

  it("shows the same message the server would give for a bad link", () => {
    const html = render({ ...SETTINGS, googleButtonType: "BOOK", googleButtonUrl: "http://e.com" });

    expect(html).toContain("The button link must start with https://.");
  });

  it("is not shown to a member (owner only)", () => {
    expect(render(SETTINGS, "member")).not.toContain("Google posts");
  });
});

// 2026-12-27: what the AI knows about the business, on every plan.
describe("SettingsForm — About your business", () => {
  const saved = { ...SETTINGS, businessFacts: "We fix leaks.\nOpen Saturdays." };

  it("shows an owner the box above the brand voice, saying what the AI does with it", () => {
    const html = render(SETTINGS);

    expect(html).toContain('id="about-your-business"');
    expect(html).toContain('id="businessFacts"');
    expect(html.indexOf('id="businessFacts"')).toBeLessThan(html.indexOf('id="brandVoice"'));
    expect(html).toContain("may repeat any of it in a post");
    expect(html).toContain("Write only what is true and fine for anyone to read.");
    expect(html).toContain("What you offer, where, and what customers often ask");
  });

  it("fills the box with what is saved and counts it as the save does, never cutting typing off", () => {
    const html = render(saved);

    expect(html).toMatch(/id="businessFacts"[^>]*>We fix leaks\.\nOpen Saturdays\.<\/textarea>/);
    expect(html).toContain("29 of 1,000 characters");
    expect(html).not.toMatch(/<textarea[^>]*maxLength="1000"/);
  });

  it("shows a member the saved text read-only, or that nothing is set", () => {
    const html = render(saved, "member");

    expect(html).toContain("About your business");
    expect(html).toContain("We fix leaks.\nOpen Saturdays.");
    expect(html).not.toContain('id="businessFacts"');
    expect(render(SETTINGS, "member")).toMatch(/About your business<\/h3><p[^>]*>Not set\.<\/p>/);
  });
});

// 15: the workspace's brand voice, after the hashtags.
describe("SettingsForm — Brand voice", () => {
  const saved = {
    ...SETTINGS,
    brandVoice: "Friendly and short.",
    brandVoiceExamples: "Waves are up\nLesson at 9",
  };

  it("shows an owner the group after the hashtags, with both boxes and the button", () => {
    const html = render(SETTINGS);

    expect(html).toContain("Brand voice");
    expect(html.indexOf("Brand voice")).toBeGreaterThan(html.indexOf('id="defaultHashtags"'));
    expect(html).toContain("How you sound");
    expect(html).toContain('id="brandVoice"');
    expect(html).toContain("Example captions, one per line (up to 5)");
    expect(html).toContain('id="brandVoiceExamples"');
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>Use my recent posts<\/button>/);
  });

  it("uses the brief's example as the placeholder and limits the description to 600 characters", () => {
    const html = render(SETTINGS);

    // 2026-12-23: any business reads this example, so it names none (it was the surf school's).
    expect(html).toContain(
      'placeholder="Friendly and short. We call our regulars &#x27;neighbors&#x27;. No exclamation marks in a row. Always mention our neighborhood."',
    );
    expect(html).not.toMatch(/surf|beach/i);
    expect(html).toMatch(/<textarea[^>]*maxLength="600"[^>]*id="brandVoice"|<textarea[^>]*id="brandVoice"[^>]*maxLength="600"/);
  });

  it("fills the boxes with what is saved", () => {
    const html = render(saved);

    expect(html).toMatch(/id="brandVoice"[^>]*>Friendly and short\.<\/textarea>/);
    expect(html).toMatch(/id="brandVoiceExamples"[^>]*>Waves are up\nLesson at 9<\/textarea>/);
  });

  it("shows a member the saved voice read-only, without boxes or the button", () => {
    const html = render(saved, "member");

    expect(html).toContain("Brand voice");
    expect(html).toContain("Friendly and short.");
    expect(html).toContain("Waves are up\nLesson at 9");
    expect(html).not.toContain('id="brandVoice"');
    expect(html).not.toContain('id="brandVoiceExamples"');
    expect(html).not.toContain("Use my recent posts");
  });

  it("tells a member when nothing is saved", () => {
    const html = render(SETTINGS, "member");

    expect(html).toMatch(/How you sound<\/h3><p[^>]*>Not set\.<\/p>/);
    expect(html).toMatch(/Example captions<\/h3><p[^>]*>Not set\.<\/p>/);
  });
});

// Fix round 1: nothing is cut without the owner seeing it.
describe("SettingsForm — Brand voice limits shown live", () => {
  const WARNING = "Lines over 500 characters are shortened and only the first five are kept.";

  it("counts the examples under the box", () => {
    const html = render({ ...SETTINGS, brandVoiceExamples: "Waves are up\n\nLesson at 9" });

    expect(html).toContain("2 of 5 examples");
    expect(html).not.toContain(WARNING);
  });

  it("says 0 of 5 for an empty box", () => {
    expect(render(SETTINGS)).toContain("0 of 5 examples");
  });

  it("warns when there are more than five", () => {
    const html = render({ ...SETTINGS, brandVoiceExamples: "1\n2\n3\n4\n5\n6" });

    expect(html).toContain("6 of 5 examples");
    expect(html).toContain(WARNING);
  });

  it("warns when a line is over 500 characters", () => {
    const html = render({ ...SETTINGS, brandVoiceExamples: "x".repeat(501) });

    expect(html).toContain("1 of 5 examples");
    expect(html).toContain(WARNING);
  });

  it("shows the description's character count against its 600 limit", () => {
    expect(render({ ...SETTINGS, brandVoice: "Friendly and short." })).toContain("19 of 600 characters");
    expect(render(SETTINGS)).toContain("0 of 600 characters");
  });

  it("shows a member no counts", () => {
    const html = render({ ...SETTINGS, brandVoiceExamples: "1\n2" }, "member");

    expect(html).not.toContain("of 5 examples");
    expect(html).not.toContain("of 600 characters");
  });
});

// Polish: where hashtags go.
describe("SettingsForm — Brand voice hashtag hint", () => {
  it("tells an owner under How you sound that hashtags belong in Default hashtags", () => {
    const html = render(SETTINGS);

    const hint = "Put hashtags in Default hashtags above. The AI does not write hashtags.";
    expect(html).toContain(hint);
    expect(html.indexOf(hint)).toBeGreaterThan(html.indexOf('id="brandVoice"'));
    expect(html.indexOf(hint)).toBeLessThan(html.indexOf('id="brandVoiceExamples"'));
  });

  it("is not shown to a member", () => {
    expect(render(SETTINGS, "member")).not.toContain("Put hashtags in Default hashtags above.");
  });
});

// 20: tracking tags on the website link, under the website field.
describe("SettingsForm — Tracking tags", () => {
  const box = /<input type="checkbox"([^>]*)\/><span[^>]*>Add tracking tags to my website link<\/span>/;
  const FACEBOOK_EXAMPLE =
    "www.example.com/?utm_source=facebook&amp;utm_medium=social&amp;utm_campaign=vibesocials";

  it("shows an owner the checkbox under the website field, off by default, with both lines", () => {
    const html = render(SETTINGS);
    const match = box.exec(html);

    expect(match).not.toBeNull();
    expect(match?.[1]).not.toContain('checked=""');
    expect(match?.[1]).not.toContain('disabled=""');
    expect(html.indexOf("Add tracking tags")).toBeGreaterThan(html.indexOf('id="companyWebsite"'));
    expect(html.indexOf("Add tracking tags")).toBeLessThan(html.indexOf('id="defaultHashtags"'));
    expect(html).toContain(
      "Your Google Analytics will then show which platform each visit came from. The link in your posts gets longer. Where the longer link would not fit, the plain link is used.",
    );
    expect(html).toContain("Applies to posts published from now on, including ones already scheduled.");
    // Off: no example link.
    expect(html).not.toContain(FACEBOOK_EXAMPLE);
  });

  it("when on, shows the Facebook example link built from the website", () => {
    const html = render({ ...SETTINGS, trackWebsiteLinks: true });

    expect(box.exec(html)?.[1]).toContain('checked=""');
    expect(html).toContain(FACEBOOK_EXAMPLE);
  });

  it("keeps the footer preview untagged", () => {
    const html = render({ ...SETTINGS, trackWebsiteLinks: true });

    expect(html).toContain("Check out this amazing content!\n\nFor more info visit www.example.com</div>");
    expect(html).not.toMatch(/For more info visit [^<]*utm_/);
  });

  it("shows a member the setting read-only", () => {
    const html = render({ ...SETTINGS, trackWebsiteLinks: true }, "member");
    const match = box.exec(html);

    expect(match).not.toBeNull();
    expect(match?.[1]).toContain('checked=""');
    expect(match?.[1]).toContain('disabled=""');
    expect(html).toContain(FACEBOOK_EXAMPLE);
  });
});

// P1: one line each where the plan leaves out the brand voice or new-review emails.
describe("SettingsForm — what the plan leaves out", () => {
  // Fix round 2: the brand voice note replaces the section's own sentence (below), so it is one sentence.
  const VOICE_LINE =
    "On the Growth and Pro plans, the AI follows this when it writes or rewrites a caption and when it drafts a reply to a Google review.";
  const REVIEWS_LINE =
    "New-review emails are sent on the Growth and Pro plans. Your choice here is kept for when you choose one.";

  it("shows neither line by default, so the form is exactly as before", () => {
    const html = render(SETTINGS);
    expect(html).not.toContain(VOICE_LINE);
    expect(html).not.toContain(REVIEWS_LINE);
  });

  it("shows each line when the page passes it, with the fields still there", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsForm, {
        workspaceId: "ws-1",
        settings: SETTINGS,
        role: "owner",
        planNotes: { brandVoice: VOICE_LINE, reviewAlerts: REVIEWS_LINE },
      }),
    );
    expect(html).toContain(VOICE_LINE);
    expect(html).toContain(REVIEWS_LINE);
    expect(html).toContain('id="brandVoice"');
    expect(html).toContain("Email me when a new Google review arrives");
    expect(html.indexOf(REVIEWS_LINE)).toBeGreaterThan(html.indexOf("Email me when a new Google review arrives"));
  });
});

// R72 RC5: the review-email toggle says what decides the locations and how often.
describe("SettingsForm: the new-review email line", () => {
  it("says one email per location on days it gets new reviews, follows Watch reviews at, and the cap", () => {
    const html = renderToStaticMarkup(createElement(SettingsForm, { workspaceId: "ws-1", settings: SETTINGS, role: "owner" }));
    expect(html).toContain(
      `Sent to workspace owners: one email per location, on days that location gets new reviews. Which locations are checked follows &quot;Watch reviews at&quot; under Connections, and at most ${WAITING_LOCATIONS_MAX} are counted and emailed.`,
    );
    expect(html).not.toContain("once a day, on days when the Google listing gets new reviews");
  });
});

// P1 fix round 2: the monthly report toggle's line on Starter.
describe("SettingsForm — the monthly report email and the plan", () => {
  const LINE = "The monthly report email is part of the Growth and Pro plans.";
  const TODAY = "Sent to workspace owners in the first days of each month, when something was published the";

  it("adds the line after today's when the page passes it", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsForm, { workspaceId: "ws-1", settings: SETTINGS, role: "owner", planNotes: { monthlyReport: LINE } }),
    );
    expect(html).toContain(LINE);
    expect(html.indexOf(LINE)).toBeGreaterThan(html.indexOf(TODAY));
  });

  it("shows only today's line otherwise", () => {
    const html = render(SETTINGS);
    expect(html).toContain(TODAY);
    expect(html).not.toContain(LINE);
  });
});

// P1 fix round 2: the brand voice heading on a plan without it.
describe("SettingsForm — the brand voice heading and the plan", () => {
  const TODAY =
    "The AI follows this when it writes or rewrites a caption and when it drafts a reply to a Google review.";
  const ON_PLANS =
    "On the Growth and Pro plans, the AI follows this when it writes or rewrites a caption and when it drafts a reply to a Google review.";
  const squash = (html: string) => html.replace(/\s+/g, " ");

  it("with the note: one sentence in place of today's, and no second line", () => {
    const html = squash(
      renderToStaticMarkup(createElement(SettingsForm, { workspaceId: "ws-1", settings: SETTINGS, role: "owner", planNotes: { brandVoice: ON_PLANS } })),
    );
    expect(html).toContain(ON_PLANS);
    expect(html).not.toContain(`>${TODAY}<`);
    expect(html).not.toContain("Saved. Captions follow your brand voice");
    expect(html.split("Growth and Pro plans")).toHaveLength(2);
  });

  it("without it: today's sentence exactly", () => {
    const html = squash(render(SETTINGS));
    expect(html).toContain(`>${TODAY}<`);
    expect(html).not.toContain("On the Growth and Pro plans");
  });
});

// R32 new-customer L3: "Use my recent posts" reads this page's workspace only;
// a refusal (another tab switched) says the shared sentence and fills nothing.
describe("readRecentCaptions", () => {
  it("asks for this workspace's published posts and gives their captions", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ jobs: [{ caption: "One" }, { caption: null }] }));
    await expect(readRecentCaptions("ws-1", fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      ok: true,
      captions: ["One", null],
    });
    expect(String((fetchImpl.mock.calls as unknown as [string][])[0][0])).toBe("/api/posts?status=completed&workspaceId=ws-1");
  });

  it("a refusal: the switch sentence, no captions", async () => {
    const fetchImpl = vi.fn(async () => renderedWorkspaceRefusal("ws-1", { workspace: { id: "ws-2" } }) as Response);
    await expect(readRecentCaptions("ws-1", fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      ok: false,
      text: WORKSPACE_CHANGED_SAVE_MESSAGE,
    });
  });

  it("any other failure: the form's own try-again sentence", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ error: "x" }, { status: 500 }));
    await expect(readRecentCaptions("ws-1", fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      ok: false,
      text: "Could not load your recent posts. Try again.",
    });
    const offline = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(readRecentCaptions("ws-1", offline as unknown as typeof fetch)).resolves.toEqual({
      ok: false,
      text: "Could not load your recent posts. Try again.",
    });
  });
});

// R64 pages-a-4 L1: "Use my recent posts" words its refusal from the counts.
describe("recentPostsRefusalText", () => {
  it("7 lines: the box's own count, and that only the first 5 are kept", () => {
    expect(recentPostsRefusalText({ kind: "full", examples: 7 })).toBe(
      "The box already has 7 examples and only the first 5 are kept. Delete lines to make room.",
    );
  });

  it("5 lines: as before", () => {
    expect(recentPostsRefusalText({ kind: "full", examples: 5 })).toBe(
      "You already have five examples. Remove one to add another.",
    );
  });

  it("no published posts: says the workspace has none yet", () => {
    expect(recentPostsRefusalText({ kind: "no-posts" })).toBe(
      "This workspace has no published posts yet. Type an example of how you write instead.",
    );
  });

  it("posts with nothing new: as before", () => {
    expect(recentPostsRefusalText({ kind: "nothing-new" })).toBe(
      "Your recent published posts have no captions that are not already in the box. Type an example instead.",
    );
  });
});

// R43 new-customer L1: the two footer fields never cut a paste; each counts against the route's limit.
describe("SettingsForm — footer field limits", () => {
  it("Company website and Default hashtags have no maxLength and count against the route's limits", () => {
    const html = render(SETTINGS);
    expect(html).not.toMatch(/<input[^>]*id="companyWebsite"[^>]*maxLength|<input[^>]*maxLength[^>]*id="companyWebsite"/i);
    expect(html).not.toMatch(/<textarea[^>]*id="defaultHashtags"[^>]*maxLength|<textarea[^>]*maxLength[^>]*id="defaultHashtags"/i);
    expect(html).toContain(`15 of ${COMPANY_WEBSITE_MAX_LENGTH.toLocaleString("en-US")} characters`);
    expect(html).toContain(`0 of ${DEFAULT_HASHTAGS_MAX_LENGTH.toLocaleString("en-US")} characters`);
  });
});

// 2026-11-30: what Create and Add many start a YouTube post on.
describe("SettingsForm — YouTube visibility for new posts", () => {
  const renderWith = (youtubePrivacyDefault: string | null, role: "owner" | "member" = "owner") =>
    renderToStaticMarkup(
      createElement(SettingsForm, { workspaceId: "ws-1", settings: { ...SETTINGS, youtubePrivacyDefault }, role }),
    );
  const selectedIn = (html: string) =>
    /<select[^>]*id="youtubePrivacyDefault"[^>]*>([\s\S]*?)<\/select>/
      .exec(html)?.[1]
      .match(/<option value="([^"]+)" selected="">/)?.[1];

  it("shows an owner the select with Public, Unlisted and Private, and the help line", () => {
    const html = renderWith(null);
    expect(html).toContain("YouTube visibility for new posts");
    expect(html).toMatch(
      /<select[^>]*id="youtubePrivacyDefault"[^>]*><option value="public"[^>]*>Public<\/option><option value="unlisted"[^>]*>Unlisted<\/option><option value="private"[^>]*>Private<\/option><\/select>/,
    );
    expect(html).toContain("New YouTube posts start with this. You can still change it on each post.");
  });

  it("shows Public when nothing is stored", () => {
    expect(selectedIn(renderWith(null))).toBe("public");
  });

  it.each(["public", "unlisted", "private"])("shows the stored %s", (value) => {
    expect(selectedIn(renderWith(value))).toBe(value);
  });

  it("shows Public for a stored value that isn't one of the three", () => {
    expect(selectedIn(renderWith("friends"))).toBe("public");
  });

  it("is not shown to a member (owner only)", () => {
    const html = renderWith("private", "member");
    expect(html).not.toContain("YouTube visibility for new posts");
    expect(html).not.toContain('id="youtubePrivacyDefault"');
  });
});
