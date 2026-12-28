import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: () => {}, error: () => {} }) }));

import type { UserSettings } from "@/lib/userSettings";

import { SettingsForm } from "./settings-form";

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

const render = (role: "owner" | "member" = "owner") =>
  renderToStaticMarkup(createElement(SettingsForm, { workspaceId: "ws-1", settings: SETTINGS, role }));

// R111-A: the setting says what it does to posts already scheduled, and what
// turning it off does to posts already waiting.
describe("SettingsForm — Approvals text", () => {
  it("says members' posts already scheduled are held too, and what turning it off leaves", () => {
    const html = render();
    expect(html).toContain(
      "Posts created by members wait in the Queue for you to approve before publishing, and so do posts members already scheduled when you turn this on. Your own posts are unaffected.",
    );
    expect(html).toContain(
      "Turning this off does not release posts already waiting: an owner still approves or rejects each one in the Queue.",
    );
  });
});

// R111-A: a footer change takes back the client's approval of scheduled posts.
// R118-T item 1: and says the posts still go out, since nothing waits for it.
describe("SettingsForm — footer note", () => {
  const NOTE =
    "A change to the website, Website line, tracking tags or hashtags also changes your scheduled posts, so any your client approved on the review link show as not approved there until they approve them again. The posts still go out at their time unless the client asks for a change.";

  it("tells an owner, beside the footer fields", () => {
    expect(render()).toContain(NOTE);
  });

  it("is not shown to a member, who cannot change the footer", () => {
    expect(render("member")).not.toContain(NOTE);
  });
});
