import { readFileSync } from "node:fs";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { legalDateValue, PRIVACY_LAST_UPDATED, privacyLastUpdated } from "@/lib/legalLastUpdated";
import { OPERATOR_LOCATION, OPERATOR_NAME } from "@/lib/siteInfo";

import PrivacyPage from "./page";

/**
 * F7 (R1 H1, M2, L8): the policy under-stated what the app reads. It now names
 * every number read back from the platforms and the Google listing, where they
 * show, how long they are kept, what clients send through links, and what goes
 * to the AI provider.
 */

function text(): string {
  return renderToStaticMarkup(PrivacyPage() as ReactElement)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

beforeEach(() => {
  vi.stubEnv("BILLING_ENABLED", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Privacy: post numbers read back from the platforms", () => {
  it.each([
    "views, likes and comments on YouTube",
    "likes and comments on Instagram",
    "reactions, comments and shares on Facebook",
    "views, clicks, likes, comments and shares on LinkedIn",
    "views, saves and clicks on Pinterest",
  ])("names %s", (phrase) => {
    expect(text()).toContain(phrase);
  });

  it("says what it does not read", () => {
    expect(text()).toContain("We read no numbers from X, TikTok or Google Business Profile posts.");
  });

  it("drops the sentences the reads made untrue", () => {
    const page = text();
    expect(page).not.toContain("your messages or your analytics");
    expect(page).not.toContain("comments and reactions on your posts.");
    expect(page).not.toContain("and (for YouTube) view and engagement counts");
  });
});

// R72 RC6: the daily review check covers the watched locations, not "the listing".
describe("Privacy: the daily review check", () => {
  it("says it covers each location you watch, by default every location the Google login lists", () => {
    expect(text()).toContain(
      "Once a day we also check each location you watch (by default every location your Google login lists) for new reviews, to email you about them;",
    );
  });
});

describe("Privacy: the Google listing's numbers", () => {
  it("names the daily numbers read", () => {
    expect(text()).toContain(
      "its daily search and Maps views, calls, direction requests and website clicks",
    );
  });

  // 2026-12-28: read when they are shown and stored nowhere (server/listingNumbers.ts).
  it("says they are read when shown and not stored", () => {
    const page = text();
    expect(page).toContain(
      "Google listing numbers are read from Google each time a page, a report or an email shows them, and we do not store them.",
    );
    // The stored copies went with 20261228150000_clear_location_metric_daily.
    expect(page).not.toContain("earlier version of the app");
    expect(page).not.toContain("Google listing numbers are read once a day");
    expect(page).not.toContain("post and listing numbers, and what clients sent");
  });
});

describe("Privacy: where the numbers show and how long they are kept", () => {
  it("says where they show", () => {
    expect(text()).toContain("in the app, in monthly reports, in emails and on the client review link");
  });

  it("says how often they are read and how long they are kept", () => {
    const page = text();
    // R118-S fix round 1: posts older than 7 days are read about weekly (socialMetricsSync.ts).
    expect(page).toContain(
      "Post numbers are read once a day for a post's first 7 days, then about once a week until it is 60 days old, and kept while that platform stays connected.",
    );
    expect(page).not.toContain("once a day for posts published in the last 60 days");
    expect(page).toContain("Disconnecting a platform in Settings deletes the post numbers read from it.");
    expect(page).toContain("Deleting a workspace deletes everything in it");
  });

  it("keeps the YouTube 30-day rule", () => {
    expect(text()).toContain("YouTube numbers not refreshed for 30 days are deleted");
  });
});

describe("Privacy: what clients send through links", () => {
  // R78-W: since #328 sending a post also clears its change request.
  it("says a change request ends when its post is scheduled again, sent or deleted", () => {
    expect(text()).toContain("A change request stays with its post until the post is scheduled again, sent or deleted.");
  });

  it("names the upload link's name, note and files, and the review link's change requests", () => {
    const page = text();
    expect(page).toContain("the photos and videos they send, and the name and note they add");
    expect(page).toContain("what they ask to have changed");
  });
});

describe("Privacy: what goes to the AI provider", () => {
  it("names the media, captions and review text, and how to stop it in Add many", () => {
    const page = text();
    expect(page).toContain("photos and still frames of videos");
    expect(page).toContain("captions");
    expect(page).toContain("the review's text, star rating and the reviewer's display name");
    expect(page).toContain("Turn off Write captions with AI in Add many");
  });

  // G4 (R2-pages M2): auto-caption and Improve also send recent captions.
  // Weekly auto-fill's captions send them too, with the fill's earlier captions.
  it("says recent captions from the workspace's posts go with auto-caption, Improve and weekly auto-fill", () => {
    expect(text()).toContain(
      "whenever it writes or improves a caption (on Create, in Add many and in weekly auto-fill), recent captions from this workspace's posts, and in Add many the batch's other captions and in weekly auto-fill the captions it already wrote in the same fill, so the AI does not repeat them;",
    );
  });

  // 2026-12-28: the AI is told what the business is (lib/businessFacts.ts), and
  // a photo's description and a reply to a review without text are shown the
  // business's own words for their language (lib/aiLanguage.ts).
  it("names what it is told about the business, and what shows it the language", () => {
    expect(text()).toContain(
      "so the AI does not repeat them; with every caption, improvement and reply suggestion, your business's name and website address, what an owner wrote in About your business in Settings, and your brand voice notes; when an owner presses Read my website, your business's name and website address and the text of up to six public pages of that website, which we don't keep; a few of your own captions with a photo it describes, and a few of your other replies with a review that has no text, so it writes in your language; and, when you ask for a reply suggestion, the review's text, star rating and the reviewer's display name.",
    );
  });

  it("no longer says the AI can only be turned off on Create", () => {
    expect(text()).not.toContain("(you can turn this off on the Create page)");
  });

  // R19: weekly auto-fill sends files to the AI provider every week, to choose,
  // to screen for minors and to caption.
  it("names weekly auto-fill's choice among what the AI provider processes", () => {
    expect(text()).toContain(
      "xAI or OpenAI (AI caption and reply suggestions, and weekly auto-fill's choice of photos and videos, for the media and text involved).",
    );
  });

  it("says what weekly auto-fill sends each week, and why", () => {
    expect(text()).toContain(
      "When an owner turns on weekly auto-fill, each week we send up to 30 recent photos and up to 3 stills from each recent video to our AI provider, to choose which to post, to judge whether a file may show someone under 18 (so it can be left out), and to write their captions.",
    );
  });

  // Picture posts (2026-12-28): no file goes out for them, the business's own text does.
  it("says what the pictures auto-fill makes send, who draws them and what is kept", () => {
    expect(text()).toContain(
      "When an owner asks for examples of the pictures weekly auto-fill can make, and each week while they are turned on, we send our AI provider the business's name, the text of up to six public pages of its website, which we don't keep, what About your business says, a few recent captions and the words of the pictures made before, to write new ones and check them. The app draws the picture itself. We keep the words on each picture until the workspace is deleted, so that nothing is posted twice.",
    );
  });
});

// R19: the stills auto-fill reads are kept with their video and go with it.
describe("Privacy: a video's stills", () => {
  it("says they are stored with the video and deleted with it", () => {
    expect(text()).toContain("Up to 3 small stills of each uploaded video are stored with the video and deleted with it.");
  });

  it("carries the date of this change or a later one", () => {
    expect(legalDateValue(privacyLastUpdated(false))).toBeGreaterThanOrEqual(legalDateValue("December 18, 2026"));
  });
});

describe("Privacy: unchanged parts", () => {
  it("keeps the operator", () => {
    expect(text()).toContain(`is operated by ${OPERATOR_NAME}, ${OPERATOR_LOCATION}.`);
  });

  it("shows its own date, once", () => {
    const page = text();
    expect(page).toContain(`Last updated: ${privacyLastUpdated(false)}`);
    expect(page.match(/Last updated:/g)).toHaveLength(1);
  });
});

// R6-pages L6, R7-pages L1: how long the address an email change replaced is
// kept. The daily sweep deletes it, so "within a day after" is what is true.
describe("Privacy: a previous sign-in email", () => {
  it("says it is kept 72 hours for the undo link, then deleted within a day", () => {
    expect(text()).toContain(
      "When you change your sign-in email, we keep your previous address for 72 hours, so that a link sent to it can undo the change; it is deleted within a day after the 72 hours.",
    );
  });
});

// R9-pages L3: the usage records the limits read outlive a deletion for 62 days.
describe("Privacy: usage counts for the limits", () => {
  it("says what is kept, why and for how long, also after a deletion", () => {
    expect(text()).toContain("A count of posts per person and per X account, and of workspaces each person created, used for the daily and monthly limits, is kept for 62 days, also after a workspace or account is deleted.");
  });
});

// FF2 review: the Location field and its place search were removed (YouTube's
// location fields are deprecated, no other platform used one), so the notice no
// longer names place search or Google Maps Platform as a processor.
describe("Privacy: no place search", () => {
  it("names no place search and no Google Maps Platform", () => {
    const page = text();
    expect(page).not.toContain("suggest places");
    expect(page).not.toContain("Google Maps");
    expect(page).not.toContain("add a location to a post");
  });
});

// R36 pages note: the LinkedIn name refresh reads at most 25 connections a
// run, so past 25 it is not every day; the eight-week deletion still holds.
describe("Privacy: a LinkedIn page's name", () => {
  it("says it is read again regularly, not every day, and keeps the eight-week promise", () => {
    const page = text();
    expect(page).toContain("is read again from LinkedIn regularly while the connection works.");
    expect(page).not.toContain("read again from LinkedIn every day");
    expect(page).toContain("A name not refreshed for eight weeks is deleted; disconnecting LinkedIn deletes it at once.");
  });

  it("carries the date of this change or a later one", () => {
    expect(legalDateValue(privacyLastUpdated(false))).toBeGreaterThanOrEqual(legalDateValue("November 16, 2026"));
  });
});

// R46 pages-a L3 (second half): the TikTok section names exactly the scopes
// the connect route asks TikTok for, read from the route's own code so the
// two can't drift.
describe("Privacy: the TikTok permissions are the ones the app asks for", () => {
  it("names each scope the start route requests, and no other", async () => {
    const { readFileSync } = await import("node:fs");
    const route = readFileSync(new URL("../api/auth/tiktok/start/route.ts", import.meta.url), "utf8");
    const scopeLine = /searchParams\.set\("scope", "([^"]+)"\)/.exec(route);
    expect(scopeLine).not.toBeNull();
    const requested = scopeLine![1].split(",").sort();
    expect(requested.length).toBeGreaterThan(0);

    const page = text();
    const section = page.slice(page.indexOf("3. TikTok"), page.indexOf("We do not read your TikTok videos"));
    const named = [...new Set(section.match(/\b[a-z]+(?:\.[a-z]+)+(?=[\s/:])/g) ?? [])].sort();
    expect(named).toEqual(requested);
    for (const scope of requested) expect(section).toContain(`${scope}:`);
  });

  // R46 review note: user.info.basic is read for open_id and display_name only
  // (the callback's fields); the avatar Create shows comes with the posting
  // options asked for under video.publish.
  it("says what each scope reads: the ID and name, then the posting options with the avatar", () => {
    const callback = readFileSync(new URL("../api/auth/tiktok/callback/route.ts", import.meta.url), "utf8");
    expect(callback).toContain("/v2/user/info/?fields=open_id,display_name\"");
    const page = text();
    expect(page).toContain("user.info.basic: your TikTok account's ID (open ID) and display name, shown so you know which account a post goes to.");
    expect(page).not.toContain("open ID, display name and avatar");
    expect(page).toContain(
      "Before each post we ask TikTok for your account's current posting options (for example, which privacy levels you can use) and its name and profile picture, which the Create page shows.",
    );
  });

  it("carries the date of this change", () => {
    // R73-T item 6 moved the date on again (December 3); R85-S item 7 to December 5.
    // R89-F: read from the constant, so moving the date touches one place here
    // (lib/legalLastUpdated.test.ts pins the day itself).
    expect(privacyLastUpdated(false)).toBe(PRIVACY_LAST_UPDATED);
    expect(text()).toContain(`Last updated: ${PRIVACY_LAST_UPDATED}`);
  });
});

// R52 pages-a L6: every signed-in browser sends its time zone, and
// api/me/time-zone saves it (only that) as User.timeZone. Emails read it, and so
// does the app: Settings' usage line and plan dates, and the trial-ending notice.
describe("Privacy: the time zone", () => {
  it("lists it in section 1, where it comes from and what it is for", () => {
    const page = text();
    const section = page.slice(page.indexOf("1. Information we collect"), page.indexOf("2. How we use it"));
    expect(section).toContain(
      "Time zone: your time zone (for example America/New_York), read from your browser when you are signed in, so times in the app and in our emails show in your local time.",
    );
  });

  it("carries the date of this change, from the shared constant", () => {
    expect(privacyLastUpdated(false)).toBe(PRIVACY_LAST_UPDATED);
    expect(text()).toContain(`Last updated: ${PRIVACY_LAST_UPDATED}`);
  });
});

// R73-T item 6: in test mode the app may create a board, and reads no Pin numbers;
// the paragraph is true in both modes.
// R88-A: the test-area sentence shows only while Pinterest reviews the app
// (PINTEREST_API_ENV=sandbox, lib/platformApproval.ts).
describe("Privacy: Pinterest", () => {
  it("in test mode: says you approve creating boards, when a board is created, and when Pin numbers are read", () => {
    vi.stubEnv("PINTEREST_API_ENV", "sandbox");
    const page = text();
    expect(page).toContain(
      "For Pinterest, you approve on Pinterest's own screen: creating and reading Pins, creating boards, and reading your boards and your username. We read your list of boards when you connect, so you can choose the board your Pins go on. While Pinterest is reviewing the app, Pins go to Pinterest's test area, and if your account has no board there we can post to, we create one named \"Vibe Socials\". We store your username and that board's ID and name, to show them in Settings and to publish to the board, and the ID of each Pin we create, to link to it. Once Pinterest has approved the app, we also read those Pins' views, saves and clicks.",
    );
    expect(page).not.toContain("For those Pins we also read their views, saves and clicks.");
  });

  it("once Pinterest approves the app (test mode off): no test area, and the Pins' numbers are read", () => {
    vi.stubEnv("PINTEREST_API_ENV", undefined);
    const page = text();
    expect(page).toContain(
      "For Pinterest, you approve on Pinterest's own screen: creating and reading Pins, creating boards, and reading your boards and your username. We read your list of boards when you connect, so you can choose the board your Pins go on. We store your username and that board's ID and name, to show them in Settings and to publish to the board, and the ID of each Pin we create, to link to it and to read its views, saves and clicks. We do not read your other Pins,",
    );
    expect(page).not.toContain("While Pinterest is reviewing the app");
    expect(page).not.toContain("test area");
  });
});

// R85-S item 7: YouTube's developer policy asks the policy to disclose cookies
// and what is stored in the browser, what each is for and how to clear them.
describe("Privacy: cookies and browser storage", () => {
  function section(page: string, from: string, to: string): string {
    return page.slice(page.indexOf(from), page.indexOf(to));
  }

  it("lists every cookie and every browser store in section 1, and that none is for advertising or tracking", () => {
    const one = section(text(), "1. Information we collect", "2. How we use it");
    expect(one).toContain(
      "Cookies and browser storage: we set only the cookies the Service needs to work: a sign-in cookie that keeps you signed in (with short-lived cookies our sign-in library uses to protect signing in), a cookie that remembers which of your workspaces is open, and, while someone connects an account through a connect link, a cookie that ties the connection to that link.",
    );
    expect(one).toContain(
      "In your browser's local storage we keep an unsent post from Create, the posts Add many has not sent yet (their captions, alt text, file names, chosen times and the addresses of their uploaded files), the time zone last sent to us, your light or dark choice, the Queue view you last used, whether Add many writes captions with AI, the Reviews location you last chose, the location Ask for a review opens on, and a note that tells your other tabs you signed out.",
    );
    expect(one).toContain(
      "In the tab's session storage, which the browser empties when the tab closes, we keep a change note typed on a review link, a LinkedIn page address typed during setup, and which platform an account choice is for.",
    );
    expect(one).toContain(
      "On Android, a photo or video you share to the installed app waits in the browser's cache until Create picks it up.",
    );
    expect(one).toContain(
      "None of this is used for advertising or to track you, and we use no analytics or advertising cookies.",
    );
  });

  it("says in section 6 how long each lasts and how to clear them", () => {
    const six = section(text(), "6. How long we keep it", "7. Your choices and deletion");
    expect(six).toContain(
      "The sign-in cookie lasts until you sign out or 30 days without a visit; the workspace cookie up to a year; a connect link's cookie 15 minutes.",
    );
    expect(six).toContain(
      "An unsent post kept by Create is removed when it is sent, or once it is 7 days old and Create is opened.",
    );
    expect(six).toContain(
      "To remove all of these at once, clear this site's cookies and site data in your browser's settings; you will be signed out.",
    );
  });
});

// R85-S item 6: a person who connected through a business's link has a route too.
describe("Privacy: deletion for an account connected through a link", () => {
  it("says what that person can do in section 7", () => {
    const page = text();
    const seven = page.slice(page.indexOf("7. Your choices and deletion"), page.indexOf("8. Security"));
    expect(seven).toContain(
      "If you connected an account through a link a business sent you, remove our access in that platform's settings and ask the business to disconnect it, or email hello@vibesocials.wtf and we disconnect it and delete its tokens and the numbers we read from it; the business's own record of posts it published remains.",
    );
    expect(seven).not.toContain("delete what we stored from it");
  });
});

// R100-P (reader "legal"): the lists name everything the app does.
describe("Privacy: Pinterest, service providers and IP addresses", () => {
  it("Pinterest: reading Pins is among the permissions approved (pins:read)", () => {
    expect(text()).toContain("you approve on Pinterest's own screen: creating and reading Pins, creating boards");
  });

  it("section 5 names ImprovMX, which forwards the support address", () => {
    expect(text()).toContain("ImprovMX (forwarding email sent to our support address);");
  });

  it("section 5 names Sentry, only when it is set up", () => {
    expect(text()).toContain(
      "Sentry (reports of errors in the Service, only while we have error reporting switched on);",
    );
  });

  it("IP addresses: also kept briefly in the database as abuse-limit counters, with how long", () => {
    expect(text()).toContain(
      "IP addresses are also kept in our database as counters that limit repeated attempts to sign in, create an account, reset a password, verify or change an email address (including confirming or undoing that change), and use a client link; each counter expires after an hour at most and is deleted soon after, in a cleanup that runs as the Service is used.",
    );
  });
});

// R109-C (reader "copies"): what the page says is kept is what is kept, and
// for how long, here and at the providers that hold copies.
describe("Privacy: copies and how long they last (R109-C)", () => {
  function section(page: string, from: string, to: string): string {
    return page.slice(page.indexOf(from), page.indexOf(to));
  }

  it("section 1 names Add many's kept posts beside Create's unsent post", () => {
    const one = section(text(), "1. Information we collect", "2. How we use it");
    expect(one).toContain(
      "we keep an unsent post from Create, the posts Add many has not sent yet (their captions, alt text, file names, chosen times and the addresses of their uploaded files),",
    );
  });

  it("section 6 says when Add many's kept posts are removed", () => {
    const six = section(text(), "6. How long we keep it", "7. Your choices and deletion");
    expect(six).toContain(
      "Add many's unsent posts are removed when they are sent or discarded, and a post whose file was uploaded more than 6 days ago is removed when Add many is opened.",
    );
  });

  it("the review check says what its email quotes and that the email provider keeps it 30 days", () => {
    const page = text();
    expect(page).toContain(
      "for new reviews, to email you about them; that email quotes up to 10 new reviews, each with the reviewer's name, star rating and the first 300 characters of the comment. On Mondays we also count the week's new reviews, and those you haven't replied to, for the email about your week. We keep only when the newest review we saw was written, not the reviews; our email provider keeps sent emails for 30 days.",
    );
    expect(page).not.toContain("we keep only when the newest review we saw was written, not the reviews.");
  });

  it("section 6 names each provider's copies and how long they last", () => {
    const six = section(text(), "6. How long we keep it", "7. Your choices and deletion");
    expect(six).toContain(
      "Copies held by our service providers are removed by them within their own periods, also after you delete something here. These include: our email provider keeps sent emails, with the addresses, captions and client names and notes in them, for 30 days; our background-job provider keeps each job's history, which can include captions and what a client sent with a file, for 24 hours; and our database provider's restore history keeps earlier states of the database for up to 30 days, depending on our plan. Error reports are kept as described above, and our AI provider keeps what it was sent under its own data terms.",
    );
  });

  // Fix round 1: every limit keyed by an email address holds a keyed hash.
  it("says counters for an email address hold no address, and how long they last", () => {
    expect(text()).toContain(
      "Counters for an email address, which limit sign-in attempts, password reset requests and the emails sent to that address, hold a code made from the address with a secret key, never the address itself; each expires by the end of the day (UTC) at the latest and is deleted the same way.",
    );
  });

  it("server logs: about an hour on the current hosting plan; error reports only while reporting is on", () => {
    const six = section(text(), "6. How long we keep it", "7. Your choices and deletion");
    expect(six).toContain("Server logs are kept for about an hour on our current hosting plan.");
    expect(six).toContain("While error reporting is switched on, error reports are kept by Sentry for up to 90 days.");
    expect(six).not.toContain("typically days");
  });
});

// R118-P items 2-3: where a request about a person's information goes, how
// fast it is answered, and the route for a client who sent files or notes
// through a business's upload or review link.
describe("Privacy: requests about your information", () => {
  const seven = () => {
    const page = text();
    return page.slice(page.indexOf("7. Your choices and deletion"), page.indexOf("8. Security"));
  };

  it("says where a copy or correction request goes and that it is answered within 30 days", () => {
    expect(seven()).toContain(
      "You can change your name and sign-in email yourself in Settings, Account (an account that signs in only with Google sets a password there first). To ask for a copy of your information, or for us to correct it, email hello@vibesocials.wtf and we answer within 30 days.",
    );
    expect(seven()).not.toContain("You can also ask us for a copy of your information or to correct it.");
  });

  it("gives a client who sent files or notes through a business's link a route of their own", () => {
    expect(seven()).toContain(
      "If you sent photos, videos, your name or notes to a business through its upload or review link, ask the business to delete them, or email hello@vibesocials.wtf with the business's name and roughly when you sent them, and we remove them, unless a post still waiting to go out uses a file; then we ask the business again.",
    );
  });
});

// R124-K: a parent reads "you" as themselves. The policy says whom each promise
// is about, and gives a parent and a person shown in a file a route to removal.
describe("Privacy: people shown in photos, and children", () => {
  const between = (from: string, to: string) => {
    const page = text();
    return page.slice(page.indexOf(from), page.indexOf(to));
  };

  // Weekly auto-fill schedules posts no person confirmed one by one; the owner
  // confirmed by turning it on.
  it("says Vibe Socials posts only what a workspace's own people confirm or auto-fill schedules, and the business decides about files sent to it", () => {
    const page = text();
    expect(page).toContain(
      "We, Vibe Socials, do not sell your information or use it for advertising. We post only what the people of a workspace create and confirm in the app, and the posts weekly auto-fill schedules after an owner turns it on. Photos and videos sent to a business through its upload link go to that business, and the business decides whether to post them.",
    );
    expect(page).not.toContain("or post anything you did not create and confirm");
  });

  // R124-K review: only what docs/OPERATING.md can do: ask the business, and
  // after 14 days delete a file that came in through its upload link.
  it("gives a person shown in a file someone else sent a route to removal in section 7", () => {
    const seven = between("7. Your choices and deletion", "8. Security").replace(" :", ":");
    expect(seven).toContain(
      "If you are shown in a photo or video a business has, ask the business to delete it. You can also email hello@vibesocials.wtf with the business's name, which photo or video it is and roughly when it was sent or posted: we ask the business to delete it. If it came in through the business's upload link and they have not deleted it within 14 days, we delete it from Vibe Socials ourselves, unless a post still waiting to go out uses it; then we ask the business again. A post the business already published is the business's to take down.",
    );
    expect(seven).not.toContain("we remove it from Vibe Socials and tell the business");
  });

  it("says in section 9 who is responsible for a child's photo and what a parent can do", () => {
    // text() puts a space where the mail link's tag ended; the page has none.
    const nine = between("9. Children", "10. Changes").replace(" :", ":");
    expect(nine).toContain(
      "The Service is meant for businesses and creators aged 18 or over. We do not knowingly collect information from children under 13.",
    );
    expect(nine).toContain(
      "Businesses that use Vibe Socials may post photos and videos of children, for example of their students. The business is responsible for having a parent's or guardian's permission. If you are a parent and want a photo or video of your child taken down, ask the business first. You can also email hello@vibesocials.wtf as section 7 says: we ask the business to delete it, and if it came in through the business's upload link and they have not deleted it within 14 days, we delete it from Vibe Socials ourselves, unless a post still waiting to go out uses it; then we ask the business again.",
    );
    expect(nine).not.toContain("we remove the file from Vibe Socials and tell the business");
  });
});

describe("Privacy: the Google permissions, each with its use", () => {
  // Every YouTube and Business Profile sign-in asks for openid (lib/oauthScopes.ts).
  it("names the Google account id and says what it is kept for", () => {
    expect(text()).toContain(
      "Your Google account's id: which Google account you connected, so that connections of the same Google account share one sign-in and removing one does not end another's access. We keep only this id, not your name or email address.",
    );
  });
});

describe("Privacy: Ask for a review", () => {
  it("says what is kept of a customer asked, for how long, and what never is", () => {
    expect(text()).toContain(
      "Customers you ask for a review: the first names you type on Ask for a review, for which location, when each was asked and reminded, and who asked. We don't keep their phone numbers or the messages. Each name is kept for 90 days after the ask and deleted within a day after that, or at once when you press Remove.",
    );
    expect(text()).toContain("Deleting a workspace deletes everything in it: its posts, media, connections, post numbers, the names on Ask for a review, and what clients sent through its links.");
  });
});
