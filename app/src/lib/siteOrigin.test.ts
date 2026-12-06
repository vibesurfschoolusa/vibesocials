import { describe, expect, it } from "vitest";

import { buildEmailChangeEmail, buildEmailChangedNoticeEmail, buildPasswordChangedEmail, buildPasswordResetEmail, buildVerifyEmail } from "@/lib/accountEmails";
import { connectLinkUrl } from "@/lib/connectLink";
import { reviewLinkUrl } from "@/lib/reviewLink";
import { uploadLinkUrl } from "@/lib/uploadLink";
import { emailSettingsLine, workspaceLink } from "@/server/notifications/links";
import { buildProblemDigestEmail } from "@/server/notifications/problemDigestEmail";

import { appLinkBase, nextAuthUrlProblem, siteOrigin } from "./siteOrigin";

// R115-C: NEXTAUTH_URL with a trailing space (or slash) broke every emailed and
// client link while sign-in worked: every absolute link now starts from one
// trimmed base.
const SPACED = "https://vibesocials.wtf ";
const SLASHED = "https://vibesocials.wtf/";
const TOKEN = "t".repeat(43);

describe("appLinkBase: the start of every absolute link", () => {
  it.each([SPACED, SLASHED, " https://vibesocials.wtf// ", "https://vibesocials.wtf"])("%j is https://vibesocials.wtf", (value) => {
    expect(appLinkBase(value)).toBe("https://vibesocials.wtf");
  });

  it.each([undefined, null, "", "   "])("%j is empty: the link stays relative", (value) => {
    expect(appLinkBase(value)).toBe("");
  });

  it("siteOrigin is the same base, with its fallback", () => {
    expect(siteOrigin({ NEXTAUTH_URL: SPACED })).toBe("https://vibesocials.wtf");
    expect(siteOrigin({})).toBe("https://vibesocials.wtf");
  });
});

describe.each([SPACED, SLASHED])("every link builder, NEXTAUTH_URL %j", (base) => {
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);

  it("client links: connect, upload, review", () => {
    expect(connectLinkUrl(base, TOKEN)).toBe(`https://vibesocials.wtf/c/${TOKEN}`);
    expect(uploadLinkUrl(base, TOKEN)).toBe(`https://vibesocials.wtf/u/${TOKEN}`);
    expect(reviewLinkUrl(base, TOKEN)).toBe(`https://vibesocials.wtf/v/${TOKEN}`);
  });

  it("account emails", () => {
    for (const build of [buildPasswordResetEmail, buildVerifyEmail, buildEmailChangeEmail]) {
      const email = build({ to: "a@example.com", rawToken: TOKEN, baseUrl: base });
      expect(hrefs(email.html)[0]).toMatch(/^https:\/\/vibesocials\.wtf\/[a-z]/);
    }
    const notice = buildEmailChangedNoticeEmail({ newEmail: "b@example.com", rawUndoToken: TOKEN, baseUrl: base });
    expect(hrefs(notice.html)[0]).toBe(`https://vibesocials.wtf/verify-email/undo#${TOKEN}`);
    expect(buildPasswordChangedEmail({ baseUrl: base }).text).toContain("(https://vibesocials.wtf/forgot-password)");
  });

  it("notification links: /go and the email-settings line", () => {
    expect(workspaceLink("ws1", "/queue", base)).toBe("https://vibesocials.wtf/go?w=ws1&to=%2Fqueue");
    expect(hrefs(emailSettingsLine({ action: "turn off x", workspaceId: "ws1", appBaseUrl: base }))[0]).toMatch(/^https:\/\/vibesocials\.wtf\/go\?/);
  });

  it("the problem digest's workspaces link", () => {
    const { html } = buildProblemDigestEmail({ workspaces: [], appBaseUrl: base });
    expect(hrefs(html)).toContain("https://vibesocials.wtf/workspaces");
  });
});

describe("nextAuthUrlProblem: the daily self-check's line", () => {
  it.each(["https://vibesocials.wtf", SPACED, SLASHED])("%j is fine", (value) => {
    expect(nextAuthUrlProblem({ NEXTAUTH_URL: value })).toBeNull();
  });

  it.each([undefined, "", "  "])("%j: missing, so emailed and client links are relative and do not open", (value) => {
    const line = nextAuthUrlProblem({ NEXTAUTH_URL: value });
    expect(line).toContain("NEXTAUTH_URL is not set");
    expect(line).toContain("https://vibesocials.wtf");
  });

  it.each(["http://vibesocials.wtf", "vibesocials.wtf", "not a url"])("%j: not an https address, named", (value) => {
    const line = nextAuthUrlProblem({ NEXTAUTH_URL: value });
    expect(line).toContain(`NEXTAUTH_URL is "${value}"`);
    expect(line).toContain("https://");
  });
});
