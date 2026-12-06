import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DataDeletionPage from "./page";

/**
 * G4 (R2-pages L8): the data-deletion page says what the privacy page says:
 * disconnecting deletes the numbers read from that platform, and deleting a
 * workspace removes the Google listing's numbers and what clients sent.
 */

function text(): string {
  return renderToStaticMarkup(DataDeletionPage() as ReactElement)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

describe("Data deletion: disconnecting one platform", () => {
  it("says the numbers read from it are deleted, and the listing's numbers for Google Business Profile", () => {
    const page = text();
    expect(page).toContain(
      "It also deletes the post numbers read from that platform; disconnecting Google Business Profile also deletes the listing's numbers. They cannot be brought back.",
    );
  });

  it("still says past posts stay in Activity", () => {
    expect(text()).toContain("Your past posts and their per-platform results stay in your Activity history");
  });
});

// R100-V: a disconnect now withdraws the access at Google and TikTok (unless
// another connection may still use that account) and removes the YouTube links.
describe("Data deletion: what a disconnect does at the platform", () => {
  // R101: says exactly when the access stays, that an account connected through
  // a business's link is the client's own, and where Google lists the access.
  it("says Google and TikTok access is withdrawn, and exactly when it is kept", () => {
    // A closing tag reads as a space; the page has none before its punctuation.
    const page = text().replace(/ ([,.])/g, "$1");
    // R103: a plain statement true in every case; the exact rules live in docs/OPERATING.md.
    expect(page).toContain(
      "For YouTube, Google Business Profile and TikTok it also withdraws Vibe Socials' access at the platform when no other connection in Vibe Socials may still need it. One Google or TikTok sign-in can be used by more than one connection (YouTube and Google Business Profile share one Google access), so Vibe Socials sometimes keeps the access, and withdrawing it can sometimes stop another connection on the same account until it is connected again. To be sure the access is gone, remove Vibe Socials yourself: for Google, in your Google Account under Security, Your connections to third-party apps and services (myaccount.google.com/permissions); for the other platforms, see step 5.",
    );
    expect(page).not.toContain("counts as yours, not the business owner's");
    expect(page).not.toContain("When the access stays, it stays until that other connection is disconnected too");
    expect(page).toContain(
      "As with Disconnect (step 1), it also withdraws Vibe Socials' access at YouTube, Google Business Profile and TikTok when no other connection may still need it.",
    );
    expect(page).not.toContain("for example a YouTube channel and a Business Profile signed in with one Google account");
  });

  it("says the YouTube links leave the history, and the posts still show as published", () => {
    expect(text()).toContain(
      "Disconnecting YouTube also removes the YouTube video links from your post history; those posts still show as published to YouTube on their dates.",
    );
  });

  it("step 5 no longer says the platform always keeps listing Vibe Socials", () => {
    const page = text();
    expect(page).not.toContain("Deleting in Vibe Socials removes the tokens we stored, but a platform can still list");
    expect(page).toContain(
      "Disconnecting or deleting in Vibe Socials removes the tokens we stored, and withdraws our access at Google and TikTok as step 1 says. The other platforms, and Google or TikTok when another connection still uses that account, can still list Vibe Socials as allowed until you remove it there",
    );
  });
});

describe("Data deletion: deleting a workspace or account", () => {
  it("lists the post numbers, the Google listing's numbers and what clients sent through links", () => {
    const page = text();
    expect(page).toContain("The post numbers read from the platforms for those posts.");
    expect(page).toContain("The Google listing numbers read for their Google Business Profile location.");
    expect(page).toContain(
      "What clients sent through their links: the photos and videos, the names and notes added, and the change requests.",
    );
  });
});

// R5 pages L13.
describe("Data deletion: landmarks", () => {
  it("has a main landmark", () => {
    expect(renderToStaticMarkup(DataDeletionPage() as ReactElement)).toMatch(/<main[ >]/);
  });
});

// R6-pages L9: the standard public footer, as on the other public pages.
describe("Data deletion: footer", () => {
  it("ends with the site links every public page has", () => {
    const html = renderToStaticMarkup(DataDeletionPage() as ReactElement);
    expect(html).toContain('<nav aria-label="Site"');
    for (const href of ["/about", "/help", "/about#contact", "/privacy", "/terms", "/data-deletion"]) {
      expect(html).toContain(`href="${href}"`);
    }
  });
});

// R7-pages L2: deleting the account waits while an email change can be undone
// (api/auth/account refuses until then), so the page says so.
describe("Data deletion: after an email change", () => {
  it("says deleting the account waits while an email change can still be undone", () => {
    const page = text();
    expect(page).toContain(
      "Deleting your account waits while a change of your sign-in email can still be undone: up to 72 hours after you changed it from a confirmed address.",
    );
    expect(page).not.toContain("If you changed your sign-in email in the last 72 hours");
  });

  it("no longer promises deletion at any time", () => {
    expect(text()).not.toContain("at any time");
  });
});

// R9-pages L3: the usage records the limits read outlive a deletion for 62 days.
describe("Data deletion: usage counts for the limits", () => {
  it("says what is kept, why and for how long, also after a deletion", () => {
    expect(text()).toContain("A count of posts per person and per X account, and of workspaces each person created, used for the daily and monthly limits, is kept for 62 days, also after a workspace or account is deleted.");
  });
});

// R72 RA-4: "drafts" in the list are the saved ones; an unsent post Create kept
// in a browser is removed only from the browser the deletion is done in.
describe("Data deletion: an unsent post kept in a browser", () => {
  it("says where it is removed and when it goes elsewhere", () => {
    expect(text()).toContain(
      "An unsent post that Create kept in your browser, and the posts Add many kept there, are removed from the browser you delete in. In any other browser they can no longer be opened, and they are removed there when Create or Add many is opened: Create's post once it is 7 days old, Add many's posts once their files were uploaded more than 6 days ago.",
    );
  });
});

// R85-S item 6: every person has a route, and the page says what really happens.
describe("Data deletion: if you cannot sign in", () => {
  it("says to reset the password, then delete in Settings, Account", () => {
    // A closing tag reads as a space; the page has none before its punctuation.
    expect(text().replace(/ ([,.])/g, "$1")).toContain(
      "Reset your password with Forgot password? on the sign-in page (or use Continue with Google if you signed up with Google), then sign in, open Settings, Account and choose Delete account.",
    );
  });

  it("says what happens when that does not work, without a promise nobody keeps", () => {
    const page = text();
    expect(page).toContain(
      "If that does not work, email hello@vibesocials.wtf from the address you registered with. We reply within a few days with the next step.",
    );
    expect(page).not.toContain("within 30 days");
  });

  it("links to the password reset page", () => {
    expect(renderToStaticMarkup(DataDeletionPage() as ReactElement)).toContain('href="/forgot-password"');
  });
});

describe("Data deletion: an account connected through a business's link", () => {
  it("tells that person how to remove it, with no account of their own", () => {
    const page = text();
    expect(page).toContain("If you connected an account through a link a business sent you");
    expect(page).toContain(
      "remove Vibe Socials' access in that platform's own settings (step 5), and ask the business to disconnect it in their Settings. Or email hello@vibesocials.wtf with the names of the business and the platform, and we disconnect it and delete its tokens and the numbers we read from it; the business's own record of posts it published remains.",
    );
  });
});

describe("Data deletion: revoking from the platform's side", () => {
  it("names every platform's setting, X included", () => {
    expect(text()).toContain(
      "Google Account permissions, Facebook Business Integrations, TikTok security settings, LinkedIn permitted services, Pinterest security settings, or X's connected apps.",
    );
  });
});

// R109-C (reader "copies"): Add many's kept posts are named, and copies held
// by providers outlive "at once" for their own periods, which the page names.
describe("Data deletion: copies held elsewhere (R109-C)", () => {
  it("names Add many's kept posts beside Create's unsent post", () => {
    expect(text()).toContain("An unsent post that Create kept in your browser, and the posts Add many kept there, are removed from the browser you delete in.");
  });

  it("says deleting removes the data from Vibe Socials at once, not everywhere", () => {
    const page = text();
    expect(page).toContain("Deleting there removes the data from Vibe Socials at once.");
    expect(page).not.toContain("Deleting there removes the data at once.");
  });

  it("names each provider's period for its copies", () => {
    expect(text()).toContain(
      "Copies held by our service providers are removed by them within their own periods, including: sent emails after 30 days at our email provider, background-job history after 24 hours, and our database provider's restore history after up to 30 days, depending on our plan. Our error reporting and AI providers keep what they were sent as our Privacy Policy describes.",
    );
  });
});

// R118-P item 3: a client who sent files or notes through a business's upload
// or review link has a route even when the business does nothing.
describe("Data deletion: what a client sent through a business's link", () => {
  it("says to ask the business first, and that the support address removes it otherwise", () => {
    const page = text();
    expect(page).toContain("6. If you sent files to a business, or are shown in one");
    expect(page).toContain(
      "A business can send you a link to upload photos and videos to them, or to approve their posts or ask for changes. What you send that way (the files, the name you type and your notes) is kept in that business's workspace. Ask the business to delete it. If they don't, email hello@vibesocials.wtf with the business's name and roughly when you sent it, and we remove the files you sent and your name and notes, unless a post still waiting to go out uses a file; then we ask the business again. We may ask you to show that you sent them.",
    );
  });

  it("the new step comes after step 5 and before Questions, so the step numbers the page cites stay right", () => {
    const page = text();
    expect(page.indexOf("5. Revoke access from the platform's side")).toBeLessThan(
      page.indexOf("6. If you sent files to a business, or are shown in one"),
    );
    expect(page.indexOf("6. If you sent files to a business")).toBeLessThan(page.indexOf("Questions"));
  });
});

// R124-K review: step 6 agrees with Privacy section 7 for a person shown in a file.
describe("Data deletion: a person shown in a photo or video", () => {
  it("gives the same route as the Privacy Policy, in step 6", () => {
    const page = text();
    const six = page.slice(page.indexOf("6. If you sent files to a business"), page.indexOf("Questions"));
    expect(six).toContain(
      "If you are shown in a photo or video a business has, ask the business to delete it. You can also email hello@vibesocials.wtf with the business's name, which photo or video it is and roughly when it was sent or posted. We ask the business to delete it. If it came in through the business's upload link and they have not deleted it within 14 days, we delete it from Vibe Socials ourselves, unless a post still waiting to go out uses it; then we ask the business again. A post the business already published is the business's to take down.",
    );
  });
});
