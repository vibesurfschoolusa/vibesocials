import { describe, expect, it } from "vitest";

import {
  CONNECT_LINK_REOPEN_MESSAGE,
  configuredConnectLinkPlatforms,
  connectLinkPlatformConfigured,
  connectLinkUrl,
  describeConnectLinkResult,
  isConnectLinkTokenShape,
  parseConnectLinkPlatforms,
  VISITOR_CAUSES,
} from "./connectLink";
import { CAUSE_CODES, type ShownControl } from "./oauthResult";

const ALL_ENV = {
  TIKTOK_CLIENT_KEY: "k",
  TIKTOK_CLIENT_SECRET: "s",
  TIKTOK_REDIRECT_URI: "r",
  GOOGLE_GBP_CLIENT_ID: "k",
  GOOGLE_GBP_CLIENT_SECRET: "s",
  GOOGLE_GBP_REDIRECT_URI: "r",
  YOUTUBE_REDIRECT_URI: "r",
  FACEBOOK_APP_ID: "k",
  FACEBOOK_APP_SECRET: "s",
  INSTAGRAM_REDIRECT_URI: "r",
  FACEBOOK_PAGE_REDIRECT_URI: "r",
  LINKEDIN_CLIENT_ID: "k",
  LINKEDIN_CLIENT_SECRET: "s",
  LINKEDIN_REDIRECT_URI: "r",
  PINTEREST_APP_ID: "k",
  PINTEREST_APP_SECRET: "s",
  PINTEREST_REDIRECT_URI: "r",
  X_CONSUMER_KEY: "k",
  X_CONSUMER_SECRET: "s",
  X_CALLBACK_URL: "r",
};

describe("the link's address and token", () => {
  it("is /c/<token> on the app's own address", () => {
    expect(connectLinkUrl("https://vibesocials.wtf", "abc")).toBe("https://vibesocials.wtf/c/abc");
  });

  it("only a 43-character base64url token is worth a lookup", () => {
    expect(isConnectLinkTokenShape("A".repeat(43))).toBe(true);
    expect(isConnectLinkTokenShape("A".repeat(42))).toBe(false);
    expect(isConnectLinkTokenShape(`${"A".repeat(42)}.`)).toBe(false);
  });
});

describe("which platforms are configured", () => {
  it("needs every variable the start and the callback read", () => {
    expect(connectLinkPlatformConfigured("tiktok", ALL_ENV)).toBe(true);
    expect(connectLinkPlatformConfigured("tiktok", { ...ALL_ENV, TIKTOK_CLIENT_SECRET: "" })).toBe(false);
    expect(connectLinkPlatformConfigured("youtube", { ...ALL_ENV, YOUTUBE_REDIRECT_URI: undefined })).toBe(false);
    expect(connectLinkPlatformConfigured("pinterest", { ...ALL_ENV, PINTEREST_APP_ID: " " })).toBe(false);
    expect(connectLinkPlatformConfigured("x", { ...ALL_ENV, X_CALLBACK_URL: "" })).toBe(false);
  });

  it("lists them in the app's order", () => {
    expect(configuredConnectLinkPlatforms(ALL_ENV)).toHaveLength(8);
    expect(configuredConnectLinkPlatforms({ TIKTOK_CLIENT_KEY: "k", TIKTOK_CLIENT_SECRET: "s", TIKTOK_REDIRECT_URI: "r" })).toEqual([
      "tiktok",
    ]);
  });
});

describe("the platforms an owner offers", () => {
  it("takes at least one configured platform, once each, in the app's order", () => {
    expect(parseConnectLinkPlatforms(["instagram", "tiktok", "tiktok"], ALL_ENV)).toEqual({
      ok: true,
      platforms: ["tiktok", "instagram"],
    });
  });

  it("refuses none, an unknown one, an unconfigured one, and anything not a list", () => {
    expect(parseConnectLinkPlatforms([], ALL_ENV)).toMatchObject({ ok: false });
    expect(parseConnectLinkPlatforms(undefined, ALL_ENV)).toMatchObject({ ok: false });
    expect(parseConnectLinkPlatforms("tiktok", ALL_ENV)).toMatchObject({ ok: false });
    expect(parseConnectLinkPlatforms(["myspace"], ALL_ENV)).toMatchObject({ ok: false });
    expect(parseConnectLinkPlatforms(["tiktok"], {})).toMatchObject({ ok: false });
  });
});

describe("the sentence the visitor reads after a flow", () => {
  const describe_ = (query: Record<string, string>) =>
    describeConnectLinkResult(new URLSearchParams(query));

  it("connected", () => {
    expect(describe_({ success: "instagram_connected" })).toEqual({ variant: "success", message: "Instagram is connected." });
    expect(describe_({ success: "google_business_profile_connected" })?.message).toBe(
      "Google Business Profile is connected. The person who sent you this link will choose the business location.",
    );
  });

  // R14-client-journey L2: a Business Profile reconnect keeps its saved location.
  it("Business Profile connected with a location already saved: only that it is connected", () => {
    expect(
      describeConnectLinkResult(new URLSearchParams({ success: "google_business_profile_connected" }), { locationKept: true }),
    ).toEqual({ variant: "success", message: "Google Business Profile is connected." });
    expect(describeConnectLinkResult(new URLSearchParams({ success: "instagram_connected" }), { locationKept: true })?.message).toBe(
      "Instagram is connected.",
    );
  });

  it("said no on the platform's screen: only the wrapper's <platform>_cancelled", () => {
    for (const error of ["x_cancelled", "linkedin_cancelled", "google_business_profile_cancelled"]) {
      expect(describe_({ error })?.message, error).toBe("You cancelled. Nothing was connected.");
    }
  });

  // R29 OO1 lead follow-up: a cancelled or failed Reconnect (a row exists)
  // said "Nothing was connected", which reads as if nothing is connected. The
  // shown row decides, through the table Settings uses.
  it("a cancel or a failure with a row: the existing connection is unchanged; without one: nothing was connected", () => {
    const withShown = (error: string, shown: ShownControl) =>
      describeConnectLinkResult(new URLSearchParams({ error }), { shown: () => shown })?.message ?? "";
    expect(withShown("facebook_page_cancelled", "connect")).toBe("You cancelled. Nothing was connected.");
    expect(withShown("facebook_page_cancelled", "reconnect")).toBe("You cancelled, so your Facebook Page connection is unchanged.");
    expect(withShown("facebook_page_cancelled", "connected")).toBe("You cancelled, so your Facebook Page connection is unchanged.");
    for (const error of ["tiktok_token_exchange_failed", "youtube_oauth_denied", "linkedin_connect_failed"]) {
      expect(withShown(error, "connect"), error).toMatch(/^We couldn't connect (TikTok|YouTube|LinkedIn)\. Try again, or tell the person who sent you this link\.$/);
      expect(withShown(error, "reconnect"), error).toMatch(
        /^We couldn't reconnect (TikTok|YouTube|LinkedIn), so your \1 connection is unchanged\. Try again, or tell the person who sent you this link\.$/,
      );
    }
    for (const shown of ["reconnect", "connected"] as const) {
      expect(withShown("x_cancelled", shown)).not.toMatch(/[Nn]othing was connected/);
    }
  });

  // R30 (platform-clients L2, pages L1): the client can fix each of these on
  // the platform's side, so "Try again" alone repeats the failure.
  it("every fix-first cause Settings words is worded on this page too, or left out on purpose", () => {
    // Codes deliberately worded as "Try again" here, with why. None today.
    const NOT_ON_LINK_PAGE: string[] = [];
    expect([...VISITOR_CAUSES, ...NOT_ON_LINK_PAGE].sort()).toEqual([...CAUSE_CODES].sort());
  });

  it("a Google account with no YouTube channel: create one or use the account that owns it", () => {
    expect(describe_({ error: "youtube_no_channel" })).toEqual({
      variant: "danger",
      message:
        "This Google account has no YouTube channel. Create a channel on YouTube, or sign in with the Google account that owns your channel, then press Connect again.",
    });
  });

  it("a callback's own denied or auth_failed code is never read as a cancellation", () => {
    expect(describe_({ error: "youtube_oauth_denied" })?.message).toBe(
      "We couldn't connect YouTube. Try again, or tell the person who sent you this link.",
    );
    expect(describe_({ error: "linkedin_auth_failed" })?.message).toBe(
      "We couldn't connect LinkedIn. Try again, or tell the person who sent you this link.",
    );
    for (const error of ["access_denied", "x_auth_denied"]) {
      expect(describe_({ error })?.message, error).not.toContain("cancelled");
    }
  });

  // R27 platform-clients L3: the visitor unticked the upload permission.
  it("YouTube without the upload permission: what to allow, in the visitor's words", () => {
    expect(describe_({ error: "youtube_upload_not_allowed" })).toEqual({
      variant: "danger",
      message:
        "YouTube wasn't connected: the permission to upload videos wasn't allowed. Press Connect again and, on Google's screen, allow \"Manage your YouTube videos\".",
    });
  });

  it("Business Profile signed in without the permission: what to allow, in the visitor's words", () => {
    expect(describe_({ error: "google_business_profile_permission_missing" })).toEqual({
      variant: "danger",
      message:
        "Google didn't give Vibe Socials access to the Business Profile, so nothing changed. Press Reconnect and, on Google's screen, allow access to the Business Profile.",
    });
  });

  // R105-P item 1c: a Meta permission switched off on Facebook's screen.
  it("a Meta permission switched off: which one, and to connect again with every permission on", () => {
    expect(describe_({ error: "facebook_page_declined_pages_manage_posts" })).toEqual({
      variant: "danger",
      message:
        "Facebook Page wasn't connected: the permission to post to your Page (pages_manage_posts) was switched off on Facebook's screen. Press Connect again and leave every permission switched on.",
    });
    expect(
      describeConnectLinkResult(new URLSearchParams({ error: "instagram_declined_instagram_basic" }), { shown: () => "reconnect" })
        ?.message,
    ).toBe(
      "Instagram wasn't reconnected: the permission to see your Instagram account (instagram_basic) was switched off on Facebook's screen. Press Reconnect and leave every permission switched on.",
    );
  });

  it("no Pages with business_management switched off: names it, in the visitor's words", () => {
    expect(describe_({ error: "instagram_declined_business_management" })).toEqual({
      variant: "danger",
      message:
        "Instagram wasn't connected: the permission to see the Pages your business portfolio owns (business_management) was switched off on Facebook's screen. Press Connect again and leave every permission switched on.",
    });
  });

  // R28 (new-customer L6, platform-clients L2 and L3, pages L4): the control the row shows.
  it("a missing Google permission names the control the row shows", () => {
    const withShown = (error: string, shown: ShownControl) =>
      describeConnectLinkResult(new URLSearchParams({ error }), { shown: () => shown })?.message;
    expect(withShown("youtube_upload_not_allowed", "reconnect")).toBe(
      "YouTube wasn't reconnected: the permission to upload videos wasn't allowed. Press Reconnect and, on Google's screen, allow \"Manage your YouTube videos\".",
    );
    expect(withShown("youtube_upload_not_allowed", "connect")).toMatch(/Press Connect again/);
    expect(withShown("youtube_readonly_not_allowed", "connect")).toBe(
      "YouTube wasn't connected: the permission to see your YouTube account wasn't allowed. Press Connect again and, on Google's screen, allow \"View your YouTube account\".",
    );
    expect(withShown("youtube_readonly_not_allowed", "reconnect")).toMatch(/Press Reconnect and/);
    expect(withShown("google_business_profile_permission_missing", "connect")).toBe(
      "Google didn't give Vibe Socials access to the Business Profile, so nothing changed. Press Connect and, on Google's screen, allow access to the Business Profile.",
    );
    expect(withShown("google_business_profile_permission_missing", "reconnect")).toMatch(/Press Reconnect and/);
    // A working row shows no button on this page: no control is named.
    for (const error of ["youtube_upload_not_allowed", "youtube_readonly_not_allowed", "google_business_profile_permission_missing"]) {
      const message = withShown(error, "connected") ?? "";
      expect(message, error).toMatch(/stays connected as before\.$/);
      expect(message, error).not.toMatch(/Press|Click|Settings/);
    }
  });

  it("a place already taken", () => {
    expect(describe_({ error: "facebook_page_already_connected" })?.message).toBe(
      "Facebook Page is already connected. Ask the person who sent you this link if it should be changed.",
    );
  });

  it("the known causes, in a visitor's words that never send them to Settings", () => {
    const causes = {
      facebook_page_no_pages: /Facebook Page/,
      instagram_no_instagram_account: /Instagram/,
      linkedin_no_admin_pages: /Super admin/,
      pinterest_no_boards: /board/,
      youtube_upload_not_allowed: /Manage your YouTube videos/,
      youtube_readonly_not_allowed: /View your YouTube account/,
      google_business_profile_permission_missing: /allow access/,
    };
    for (const [error, pattern] of Object.entries(causes)) {
      const message = describe_({ error })?.message ?? "";
      expect(message, error).toMatch(pattern);
      expect(message, error).not.toMatch(/Settings/);
    }
  });

  // R55 platform-clients L1: a link flow never sends a page hint, so on /c
  // every linkedin_setup value means LinkedIn didn't answer (an empty list is
  // linkedin_no_admin_pages), never "not a Super admin".
  it("linkedin_setup on /c is a try-later sentence naming the row's button, the owner route last", () => {
    const read = (value: string, shown: ShownControl) =>
      describeConnectLinkResult(new URLSearchParams({ linkedin_setup: value }), { shown: () => shown });
    for (const value of ["true", "not_found", "lookup_failed"]) {
      expect(read(value, "connect"), value).toEqual({
        variant: "danger",
        message:
          "LinkedIn didn't tell us which pages this account manages. Press Connect again in a few minutes. If it keeps happening, tell the person who sent you this link.",
      });
      expect(read(value, "reconnect"), value).toEqual({
        variant: "danger",
        message:
          "LinkedIn didn't tell us which pages this account manages. Press Reconnect in a few minutes. Your existing connection is unchanged. If it keeps happening, tell the person who sent you this link.",
      });
      expect(read(value, "connected")?.message, value).toBe(
        "LinkedIn didn't tell us which pages this account manages. Your existing connection is unchanged.",
      );
    }
    expect(describe_({ linkedin_setup: "true" })?.message).toMatch(/^LinkedIn didn't tell us .* Press Connect again in a few minutes\./);
  });

  it("error=linkedin_no_admin_pages keeps the Super admin sentence on /c", () => {
    expect(describe_({ error: "linkedin_no_admin_pages" })?.message).toBe(
      "This LinkedIn account isn't a Super admin of any company page. Sign in to LinkedIn with an account that is a Super admin of your page, then press Connect again.",
    );
    expect(describe_({ error: "linkedin_no_admin_pages", linkedin_setup: "true" })?.message).toBe(
      "This LinkedIn account isn't a Super admin of any company page. Sign in to LinkedIn with an account that is a Super admin of your page, then press Connect again.",
    );
  });

  // R29 OO1 lead follow-up: /c shows Reconnect on a flagged or ending-soon row
  // (app/c/[token]/page.tsx: form(connection ? "Reconnect" : "Connect")), so
  // a cause names the button the row shows, with the page's "press".
  it("a cause names the row's own button: Connect, Reconnect, or none on a working row", () => {
    const withShown = (query: Record<string, string>, shown: ShownControl) =>
      describeConnectLinkResult(new URLSearchParams(query), { shown: () => shown })?.message ?? "";
    for (const error of ["linkedin_no_admin_pages", "pinterest_no_boards", "facebook_page_no_pages", "instagram_no_instagram_account"]) {
      // R53 fix review: Facebook's sign-in lists the Pages, so its steps start with the button.
      const startsWithButton = error === "facebook_page_no_pages" || error === "instagram_no_instagram_account";
      expect(withShown({ error }, "connect"), error).toMatch(startsWithButton ? /\. Press Connect again, sign in / : /, then press Connect again\.$/);
      const reconnect = withShown({ error }, "reconnect");
      expect(reconnect, error).toMatch(
        startsWithButton ? /\. Press Reconnect, sign in .*\. Your existing connection is unchanged\.$/ : /, then press Reconnect\. Your existing connection is unchanged\.$/,
      );
      expect(reconnect, error).not.toMatch(/\bConnect\b/);
      const connected = withShown({ error }, "connected");
      expect(connected, error).not.toMatch(/\b(Re)?[Cc]onnect again\b|[Pp]ress (Re)?Connect/);
    }
    expect(withShown({ linkedin_setup: "true" }, "reconnect")).toMatch(/\. Press Reconnect in a few minutes\./);
    expect(describe_({ error: "pinterest_no_boards" })?.message).toBe(
      "This Pinterest account has no board we can post to, and every Pin goes on a board. Create a board on Pinterest (not a secret one), then press Connect again.",
    );
  });

  it("anything else names the platform and the workspace, never the code", () => {
    for (const error of ["tiktok_token_exchange_failed", "x_session_expired", "tiktok_connect_failed"]) {
      const message = describe_({ error })?.message ?? "";
      expect(message).toMatch(/^We couldn't connect (TikTok|X)\. Try again, or tell the person who sent you this link\.$/);
      expect(message).not.toContain(error);
    }
    expect(describe_({ error: "oauth_session_mismatch" })?.message).toBe(
      "We couldn't connect the account. Try again, or tell the person who sent you this link.",
    );
  });

  // R73: a correctly signed state that ran out (the callback can tell it from a forged one).
  it("a sign-in that took over 10 minutes says so, and how to finish", () => {
    expect(describe_({ error: "tiktok_sign_in_too_long" })).toEqual({
      variant: "danger",
      message: "The TikTok sign-in took too long, so nothing was connected. Press Connect and finish within 10 minutes.",
    });
    expect(describe_({ error: "google_business_profile_sign_in_too_long" })?.message).toBe(
      "The Google Business Profile sign-in took too long, so nothing was connected. Press Connect and finish within 10 minutes.",
    );
  });

  it("the same with a Reconnect row: its connection is unchanged, and the row's button", () => {
    expect(
      describeConnectLinkResult(new URLSearchParams({ error: "tiktok_sign_in_too_long" }), { shown: () => "reconnect" })?.message,
    ).toBe("The TikTok sign-in took too long, so your TikTok connection is unchanged. Press Reconnect and finish within 10 minutes.");
  });

  it("nothing to say without an outcome", () => {
    expect(describe_({})).toBeNull();
  });

  it("the sentence for a flow that cannot be finished in this browser", () => {
    expect(CONNECT_LINK_REOPEN_MESSAGE).toBe(
      "This link has expired or was opened in a different browser. Open the link you were sent again.",
    );
  });
});
