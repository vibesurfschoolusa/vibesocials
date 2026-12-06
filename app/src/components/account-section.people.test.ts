import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-auth/react", () => ({ signOut: vi.fn(), useSession: () => ({ data: null }) }));

import {
  AccountSection,
  ChangeEmailForm,
  NAME_MAYBE_SAVED_MESSAGE,
  NAME_NOT_LOADED_MESSAGE,
  NAME_SAVED_MESSAGE,
  NameForm,
  nameFailureText,
} from "./account-section";
import { PERSON_NAME_TOO_LONG } from "@/app/api/me/name/personName";

const deletion = { deleteWorkspaces: [], leaveWorkspaces: [], refusal: null };
const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

// R118-P item 1: a person can correct the name others see.
describe("Settings, Account: your name", () => {
  it("the Account card has a name field, labelled, saying who sees it", () => {
    const html = renderToStaticMarkup(createElement(AccountSection, { email: "me@example.com", hasPassword: true, deletion }));
    expect(html).toMatch(/<label[^>]*for="account-name"[^>]*>Your name<\/label>/);
    expect(html).toMatch(/<input[^>]*id="account-name"/);
  });

  it("shows the stored name in the field, with a Save button", () => {
    const html = renderToStaticMarkup(createElement(NameForm, { initialName: "Maria" }));
    expect(html).toMatch(/<input[^>]*id="account-name"[^>]*value="Maria"/);
    expect(html).toMatch(/<button[^>]*>(<[^>]+>)*Save name/);
    expect(plain(html)).toContain(
      "Others in your workspaces see this name: on Team, on posts you make, and in emails about them. Leave it empty to show your email address instead.",
    );
  });

  it("a person who gave no name gets an empty field", () => {
    const html = renderToStaticMarkup(createElement(NameForm, { initialName: null }));
    expect(html).toMatch(/<input[^>]*id="account-name"[^>]*value=""/);
  });

  it("while the name loads, the field can't be saved", () => {
    const html = renderToStaticMarkup(createElement(NameForm, {}));
    expect(html).toMatch(/<input[^>]*id="account-name"[^>]*disabled=""/);
  });

  it("says plainly what the save did, and what shows it later", () => {
    expect(NAME_SAVED_MESSAGE).toBe(
      "Name saved. Others see it on Team and on your posts now. The greeting and the account menu show it after you sign in again.",
    );
    expect(NAME_NOT_LOADED_MESSAGE).toBe("We couldn't load your name. Reload the page to change it.");
  });

  it("a refusal shows the route's own sentence; a lost answer says to reload", () => {
    expect(nameFailureText(400, { error: PERSON_NAME_TOO_LONG })).toBe(PERSON_NAME_TOO_LONG);
    expect(nameFailureText(500, null)).toBe(NAME_MAYBE_SAVED_MESSAGE);
    expect(NAME_MAYBE_SAVED_MESSAGE).toBe(
      "Vibe Socials' answer didn't reach you, so your name may have been saved. If your connection dropped, reconnect first. Reload this page to see the name that is stored.",
    );
    expect(nameFailureText(400, null)).toBe("Couldn't save your name. Try again.");
  });
});

// R118-P item 4: an operator moving to an address not in ADMIN_EMAILS reads
// the route's warning with the sent message, before they open the link.
describe("Settings, Account: change email, the operator's warning", () => {
  const WARNING = "You're an operator because your current address is in ADMIN_EMAILS. (the route's sentence)";

  it("shows the route's warning next to the sent message", () => {
    const html = renderToStaticMarkup(
      createElement(ChangeEmailForm, { email: "old@example.com", initialSent: { to: "new@example.com", operatorWarning: WARNING } }),
    );
    const text = plain(html);
    expect(text).toContain("If no other account uses new@example.com, we sent a link to it.");
    expect(text).toContain(WARNING);
  });

  it("shows no warning when the route sent none", () => {
    const html = renderToStaticMarkup(
      createElement(ChangeEmailForm, { email: "old@example.com", initialSent: { to: "new@example.com", operatorWarning: null } }),
    );
    expect(plain(html)).not.toContain("operator");
  });
});
