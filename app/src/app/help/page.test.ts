import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { signInTo } from "@/lib/differentAccount";

import HelpPage from "./page";

// R6-pages L5: clients connect their own accounts through the connect link.
describe("Help: connecting your accounts", () => {
  const html = () => renderToStaticMarkup(HelpPage());

  // 2026-12-23: not every business takes bookings; the condition is the consent itself.
  it("says to include photos that may show a child only with the parents' consent", () => {
    expect(html()).toContain(
      "Include them only if you have the parents&#x27; consent to post them, for example on a photo consent form.",
    );
    expect(html()).not.toContain("booking form");
  });

  it("says a client can connect their own accounts through a client connect link", () => {
    expect(html()).toContain(
      "Only a workspace owner can connect an account there. A client can connect their own accounts through a client connect link an owner sends them.",
    );
  });

  it("explains the client connect link", () => {
    const page = html();
    expect(page).toContain('id="client-connect-link"');
    expect(page).toContain("Letting a client connect their accounts");
    expect(page).toContain(
      "An owner makes the link in Settings, under Connections, Client connect link: tick the platforms it offers, then copy the link and send it to your client.",
    );
    expect(page).toContain(
      "Your client opens it and signs in on each platform. They don&#x27;t need a Vibe Socials account, and you never see their password.",
    );
    expect(page).toContain(
      "The link works for 14 days. An owner can replace it or turn it off at any time, and it stops working when the owner who made it is no longer an owner.",
    );
    expect(page).toContain(
      "It connects a platform that has no working account yet, or one that is about to stop working; it never replaces an account that works.",
    );
  });
});

// R8-pages L7: Settings' different-account banner links here, so the list covers it.
describe("Help: when something goes wrong", () => {
  const html = () => renderToStaticMarkup(HelpPage());

  it("covers a reconnect that came back with a different account, with LinkedIn's sign-out step", () => {
    const section = html().slice(html().indexOf('id="troubleshooting"'));
    expect(section).toContain("Reconnect came back with a different account.");
    expect(section).toContain(
      "Nothing changed: the connection still posts where it did. Press Reconnect again and sign in to the account that is connected.",
    );
    expect(section).toContain(
      "LinkedIn reuses the account signed in to LinkedIn in this browser, so sign out of LinkedIn first",
    );
    expect(section).toContain('href="https://www.linkedin.com/m/logout/"');
    expect(section).toContain("To use the other account instead, use Switch account.");
  });
});

// R52 pages-a L2: Help named no Instagram case and no tick step. It uses
// the same sign-in step as Settings, so the two can't drift apart.
describe("Help: a different account on Facebook Page and Instagram", () => {
  it("names the Facebook Page and Instagram steps from the shared sign-in text", () => {
    const section = renderToStaticMarkup(HelpPage()).split('id="troubleshooting"')[1];
    expect(section).toContain(`For a LinkedIn page, ${signInTo("linkedin", "that page")}.`);
    expect(section).toContain(`For a Facebook Page, ${signInTo("facebook_page", "the connected Page")}.`);
    expect(section).toContain(`For Instagram, ${signInTo("instagram", "the connected Instagram account")}.`);
    expect(section).toContain(
      "For Instagram, sign in with a Facebook account that manages the Page linked to the connected Instagram account and tick that Page when Facebook lists the Pages (and its Instagram account, if listed).",
    );
    expect(section).toContain(
      "For a Facebook Page, sign in with a Facebook account that manages the connected Page and tick it when Facebook lists the Pages.",
    );
  });
});

// R29 lead review: "click Connect again" was wrong when the platform is
// already connected and its card shows Reconnect.
describe("Help: the retry step names both buttons", () => {
  it("LinkedIn's and Pinterest's lines say Connect, or Reconnect when connected", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8").replace(/\s+/g, " ");
    expect(source).toContain(
      "Sign in to LinkedIn with an account that is a Super admin of your page, then click Connect (or Reconnect, if the platform is already connected).",
    );
    expect(source).toContain(
      "Create a board on Pinterest (not a secret one), then click Connect (or Reconnect, if the platform is already connected).",
    );
    expect(source).not.toContain("click Connect again");
  });
});

// R29 lead review: after a cancelled Reconnect the existing connection is
// unchanged, so the cancel line neither says nothing was connected nor names
// only Connect. R30 pages L3: Switch account disconnects first, so after it
// a cancel leaves no connection: not "nothing changed".
describe("Help: a cancelled sign-in", () => {
  it("says nothing new was connected, warns after Switch account, and names Connect or Reconnect", () => {
    const section = renderToStaticMarkup(HelpPage()).split('id="troubleshooting"')[1];
    expect(section).toContain(
      "Nothing new was connected. If you used Switch account, the old account was already disconnected: click Connect. Otherwise, click Connect (or Reconnect, if the platform is already connected) to try again.",
    );
    expect(section).not.toContain("Nothing was connected. Click Connect to try again.");
  });
});

// R73-T items 1 and 3: Meta approved the app (26 Nov 2026); Pinterest's test
// mode says what it means, on Pinterest's own section only.
describe("Help: review notes", () => {
  afterEach(() => vi.unstubAllEnvs());

  const PINTEREST_NOTE =
    "Pinterest is reviewing Vibe Socials. Until the review finishes, Pins go to Pinterest&#x27;s test area, where only the connected account sees them, and only photos can be pinned.";

  function withPinterest(mode: string | undefined): string {
    vi.stubEnv("PINTEREST_APP_ID", "1234567");
    vi.stubEnv("PINTEREST_APP_SECRET", "pin-secret");
    vi.stubEnv("PINTEREST_REDIRECT_URI", "https://app.example/api/auth/pinterest/callback");
    vi.stubEnv("PINTEREST_API_ENV", mode);
    return renderToStaticMarkup(HelpPage());
  }

  function section(page: string, anchor: string): string {
    const start = page.indexOf(`id="${anchor}"`);
    return page.slice(start, page.indexOf("</section>", start));
  }

  it("Facebook Page and Instagram carry no review note", () => {
    const page = renderToStaticMarkup(HelpPage());
    expect(page).not.toContain("Meta is reviewing");
    expect(section(page, "facebook-page")).not.toContain('role="note"');
    expect(section(page, "instagram")).not.toContain('role="note"');
  });

  it("Pinterest's section has the test-mode note in test mode", () => {
    const page = withPinterest("sandbox");
    expect(section(page, "pinterest")).toContain(PINTEREST_NOTE);
    expect(page.split(PINTEREST_NOTE)).toHaveLength(2);
  });

  it("Pinterest's section has no note in live mode", () => {
    for (const mode of [undefined, "live"]) {
      const page = withPinterest(mode);
      expect(section(page, "pinterest")).toContain("Every Pin goes on that board.");
      expect(section(page, "pinterest")).not.toContain('role="note"');
    }
  });
});

// R124-K: Help has no section on posting rules or upload links, so the intro says it.
describe("Help: people shown in what you post", () => {
  it("says to have the OK of the people shown, and a parent's for a child", () => {
    expect(renderToStaticMarkup(HelpPage())).toContain(
      "Before you post a photo or video, make sure the people in it are OK with being shown. For a child, ask a parent or guardian. This goes for files a client sends you through your upload link too.",
    );
  });
});

describe("Help: weekly auto-fill", () => {
  const page = () => renderToStaticMarkup(HelpPage()).replace(/&#x27;/g, "'");

  it("has an entry that says what it does, that nothing needs approving, and how to stop a post", () => {
    const html = page();
    expect(html).toContain('id="weekly-auto-fill"');
    expect(html).toContain("Weekly auto-fill");
    expect(html).toContain("Nothing needs approving.");
    expect(html).toContain("press Cancel on it");
    expect(html).toContain("or every photo in that post, out of later weeks");
  });

  it("explains the children setting and that TikTok is not included", () => {
    const html = page();
    expect(html).toContain("may show a child");
    expect(html).toContain("TikTok is not included");
  });

  it("explains the pictures the app makes when photos run out: off at first, how many, from what, and where they go", () => {
    const html = page();
    expect(html).toContain("When photos run out");
    expect(html).toContain("This is off until an owner sees examples and turns it on in Settings");
    expect(html).toContain("At most two go out in any seven days, only in posting times your photos left empty.");
    expect(html).toContain("comes from your website and About your business");
    expect(html).toContain("They go to Instagram, Facebook, X, LinkedIn and Pinterest, and never to Google, which asks for real photos.");
  });
});

it("says how to ask a customer for a review", () => {
  const page = renderToStaticMarkup(HelpPage());
  expect(page).toContain('id="ask-for-a-review"');
  expect(page).toContain("How do I ask a customer for a review?");
  expect(page).toContain('href="/reviews/ask"');
  expect(page).toContain("With several locations, choose the right one above the first name. A team member can ask for the location chosen in Settings.");
  expect(page).toContain("Vibe Socials keeps only the first name, the dates and which location, for 90 days.");
});
