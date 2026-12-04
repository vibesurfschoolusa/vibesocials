import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

import {
  GBP_RECONNECT_CODE,
  GBP_RECONNECT_MESSAGE,
} from "@/app/api/connections/google_business_profile/gbpLocations";

import {
  LOCATION_MESSAGES,
  locationSaveFallback,
  LOCATION_RECONNECT_CODE,
  PICK_SAVING_STATUS,
  PickerStatusLine,
  pickStatusText,
  locationFailure,
  locationsLoadedStatus,
  pickAfterSave,
  saveFailureAt,
  savedLocationLine,
  savedToastText,
  fieldSaveButton,
  titleAfterSave,
  watchedTicked,
  watchedToSave,
  watchSummaryText,
  watchLineText,
  WATCH_ALL_TEXT,
  WATCH_EFFECT_TEXT,
  WATCH_SAVED_TEXT,
  WATCH_FETCH_TEXT,
  WATCH_NONE_TEXT,
  GoogleBusinessLocationForm,
} from "./google-business-location-form";
import { SignInAgainLink } from "./gbp-sign-in-link";

const formSource = readFileSync(path.join(__dirname, "google-business-location-form.tsx"), "utf8");

const signInLinkHtml = (href: string) => renderToStaticMarkup(createElement(SignInAgainLink, { href }));

// R5 new-customer L8 and pages L8: each message says what happened and what to do.
describe("Google location form messages", () => {
  // R25 client-journey L1, after KK1: the route words the empty list itself
  // (GBP_NO_LISTING_NOTICE); the form keeps only a short fallback, which names
  // no control (Switch account deletes the listing's numbers).
  it("an empty list's fallback, for an answer with no notice, names no control", () => {
    expect(LOCATION_MESSAGES.noLocations).toBe(
      "Google sent no locations for this Google account. Check in Google Business Profile that this account manages your listing.",
    );
  });

  it("no sentence of the form names Switch account any more", () => {
    expect(formSource).not.toContain("Switch account");
  });

  it("failures say nothing was saved or loaded and what to do next", () => {
    expect(LOCATION_MESSAGES.saveFailed).toBe("The location wasn't saved. Please try again in a minute.");
    // R28 NN2 (new-customer L2): a lost save answer may follow the save.
    expect(LOCATION_MESSAGES.saveLost).toBe(
      "Vibe Socials' answer didn't reach you, so the location may have been saved. If your connection dropped, reconnect first. Reload this page to see which location is saved.",
    );
    expect(LOCATION_MESSAGES.loadFailed).toBe(
      "Google didn't send the list of locations. Please press Fetch locations from Google again in a minute.",
    );
    expect(LOCATION_MESSAGES.loadOffline).toContain("Check your internet connection");
    for (const message of Object.values(LOCATION_MESSAGES)) {
      expect(message).not.toMatch(/^(Failed|Unexpected)/);
    }
  });
});

// R24 platform-clients L1: a revoked grant says to reconnect, and the card
// refreshes so it shows its Reconnect state without a manual reload.
describe("Google location form: a failed answer", () => {
  it("the routes' reconnect code asks the card to refresh, with the route's text", () => {
    expect(LOCATION_RECONNECT_CODE).toBe(GBP_RECONNECT_CODE);
    expect(
      locationFailure({ error: GBP_RECONNECT_MESSAGE, code: GBP_RECONNECT_CODE }, LOCATION_MESSAGES.loadFailed, "ws-1"),
    ).toEqual({ message: GBP_RECONNECT_MESSAGE, reconnect: true, signInUrl: null });
  });

  // R25 (KK1): the reconnect answer carries signIn too, but the card refreshes
  // to its own Reconnect button (the same URL), so the form adds no second control.
  it("a reconnect answer with signIn: no link in the form, the card's Reconnect is the one control", () => {
    expect(
      locationFailure({ error: GBP_RECONNECT_MESSAGE, code: GBP_RECONNECT_CODE, signIn: true }, LOCATION_MESSAGES.loadFailed, "ws-1"),
    ).toEqual({ message: GBP_RECONNECT_MESSAGE, reconnect: true, signInUrl: null });
  });

  // JJ3 lead review: the route sends a flag; the form builds the link from its own workspace.
  it("a sign-in answer gives the start URL for the form's own workspace, never one from the answer", () => {
    expect(
      locationFailure(
        // A URL in the answer is never used.
        { error: "Sign in.", signIn: true, ...{ signInUrl: "/api/auth/google_business_profile/start?workspaceId=ws-B" } },
        LOCATION_MESSAGES.loadFailed,
        "ws-A",
      ),
    ).toEqual({
      message: "Sign in.",
      reconnect: false,
      signInUrl: "/api/auth/google_business_profile/start?workspaceId=ws-A",
    });
    expect(locationFailure({ error: "x", ...{ signInUrl: "/api/auth/google_business_profile/start?workspaceId=ws-B" } }, "F", "ws-A").signInUrl).toBeNull();
  });

  it("the form shows the link while a sign-in is asked for", () => {
    expect(signInLinkHtml("/api/auth/google_business_profile/start?workspaceId=ws-1")).toMatch(/<a [^>]*href="\/api\/auth\/google_business_profile\/start\?workspaceId=ws-1"[^>]*>Sign in to Google again <span[^>]*>\(opens in a new tab\)<\/span><\/a>/);
  });

  it("any other error keeps its text and does not refresh", () => {
    expect(locationFailure({ error: "Google didn't answer. Try again in a minute." }, LOCATION_MESSAGES.loadFailed, "ws-1")).toEqual({
      message: "Google didn't answer. Try again in a minute.",
      reconnect: false,
      signInUrl: null,
    });
  });

  it("no JSON body gives the form's own sentence", () => {
    expect(locationFailure(null, LOCATION_MESSAGES.saveFailed, "ws-1")).toEqual({
      message: LOCATION_MESSAGES.saveFailed,
      reconnect: false,
      signInUrl: null,
    });
  });
});

// JJ3 lead review: accounts whose locations Google would not send are said,
// with why, instead of being left out without a word. R25 pages L4: in the
// form's status region, not in an info toast that vanishes.
describe("Google location form: what a loaded list says", () => {
  const notice = "Google refused access to some of your Business Profile accounts, so their locations aren't listed.";

  it("the route's notice, with or without locations", () => {
    expect(locationsLoadedStatus(3, { notice }, "ws-1")).toEqual({ message: notice, signInUrl: null });
    expect(locationsLoadedStatus(0, { notice }, "ws-1")).toEqual({ message: notice, signInUrl: null });
  });

  // KK1: an empty list answers { locations: [], notice, signIn: true } (200).
  it("a 200 with signIn: the route's notice and the link for the form's own workspace, never one from the answer", () => {
    expect(
      locationsLoadedStatus(0, { notice, signIn: true, ...{ signInUrl: "/api/auth/google_business_profile/start?workspaceId=ws-B" } }, "ws-A"),
    ).toEqual({ message: notice, signInUrl: "/api/auth/google_business_profile/start?workspaceId=ws-A" });
    expect(locationsLoadedStatus(0, { notice, signIn: "yes" }, "ws-A")).toEqual({ message: notice, signInUrl: null });
  });

  it("an empty list with no notice: the form's fallback, and no link the route didn't ask for", () => {
    expect(locationsLoadedStatus(0, {}, "ws-A")).toEqual({ message: LOCATION_MESSAGES.noLocations, signInUrl: null });
    expect(locationsLoadedStatus(0, null, "ws-A")).toEqual({ message: LOCATION_MESSAGES.noLocations, signInUrl: null });
    expect(locationsLoadedStatus(0, { signIn: true }, "ws-A")).toEqual({
      message: LOCATION_MESSAGES.noLocations,
      signInUrl: "/api/auth/google_business_profile/start?workspaceId=ws-A",
    });
  });

  it("a full list: nothing to say", () => {
    expect(locationsLoadedStatus(2, {}, "ws-1")).toBeNull();
    expect(locationsLoadedStatus(2, { notice: 42 }, "ws-1")).toBeNull();
  });

  it("the form hands it the whole answer", () => {
    expect(formSource).toContain("setListNote(locationsLoadedStatus(list.length, data, workspaceId))");
  });
});

// R25 pages L4: the form's sentences stay on the page in one status region.
describe("Google location form: where its sentences show", () => {
  it("no info toast; the list's sentence and a Fetch failure go in a status region right after Fetch", () => {
    expect(formSource).not.toContain("toast.info(");
    const fetchButton = formSource.indexOf('"Fetch locations from Google"}');
    const region = formSource.indexOf('<div id="gbp-fetch-status" role="status"');
    expect(fetchButton).toBeGreaterThan(-1);
    expect(region).toBeGreaterThan(fetchButton);
    expect(region).toBeLessThan(formSource.indexOf('<Label htmlFor="gbp-location-select">'));
    const body = formSource.slice(region, formSource.indexOf("</div>", region));
    expect(body).toContain("{fetchFailure ? <PickerStatusLine status={fetchFailure} /> : null}");
    expect(body).toContain("{listNote ? <PickerStatusLine status={listNote} /> : null}");
  });

  // Lead review: a Save failure shows by the control that saved (a phone may
  // not show the top of the form), in its own status region the control names.
  it("a save failure shows by the control that saved, which it describes", () => {
    expect(formSource).toMatch(/<Select[^>]*id="gbp-location-select"[^>]*aria-describedby="gbp-pick-status"/);
    expect(formSource).toContain('<div id="gbp-pick-status" role="status" className={pickStatus ? "flex flex-col items-start gap-2" : "sr-only"}>');
    expect(formSource).toMatch(/<Input\s+id="gbp-location"[^>]*aria-describedby="gbp-save-status"/);
    expect(formSource).toMatch(/<div id="gbp-save-status" role="status"[^>]*empty:sr-only/);
    expect(formSource.indexOf('id="gbp-save-status"')).toBeGreaterThan(formSource.indexOf('"Save location"'));
  });

  it("each save failure is shown once, by its own control", () => {
    const status = { message: "The location wasn't saved.", signInUrl: null };
    expect(saveFailureAt({ from: "pick", status }, "pick")).toBe(status);
    expect(saveFailureAt({ from: "pick", status }, "field")).toBeNull();
    expect(saveFailureAt({ from: "field", status }, "field")).toBe(status);
    expect(saveFailureAt(null, "field")).toBeNull();
  });

  // Lead follow-up: each failure is said once, in the region that stays, so a
  // screen reader hears it once; only the success of a save is a toast.
  it("no failure is also a toast", () => {
    expect(formSource).not.toContain("toast.error(");
    expect(formSource).toContain("toast.success(");
    expect(formSource).toContain('setSaveFailure({ from: "field", status: { message: "Enter a location resource name or store code.", signInUrl: null } })');
  });

  it("the access wording is the route's, not the form's own", () => {
    expect(formSource).not.toContain("Google didn&apos;t accept the connection");
  });

  it("a status line shows its sentence and, when asked, the sign-in link", () => {
    const html = renderToStaticMarkup(
      createElement(PickerStatusLine, {
        status: { message: "Sign in to Google again with the account that manages this location.", signInUrl: "/api/auth/google_business_profile/start?workspaceId=ws-1" },
      }),
    );
    expect(html).toMatch(/<p[^>]*>Sign in to Google again with the account that manages this location\.<\/p><a [^>]*href="\/api\/auth\/google_business_profile\/start\?workspaceId=ws-1"/);
    const plain = renderToStaticMarkup(createElement(PickerStatusLine, { status: { message: "Try again.", signInUrl: null } }));
    expect(plain).not.toContain("<a ");
  });
});

// R26 new-customer L1: after a failed save the same location could not be
// picked again (an uncontrolled select fires only on a change), and an
// Advanced save read as if nothing were saved. Pages L1: the dropdown keeps
// focus while saving.
describe("Google location form: the dropdown after a save", () => {
  it("is controlled, and empties after a failed save so the same location can be picked again", () => {
    expect(pickAfterSave("accounts/1/locations/2", "pick", false)).toBe("");
    expect(pickAfterSave("accounts/1/locations/2", "pick", true)).toBe("accounts/1/locations/2");
    // A save from the Advanced field leaves the dropdown on its placeholder.
    expect(pickAfterSave("STORE-1", "field", true)).toBe("");
    expect(pickAfterSave("STORE-1", "field", false)).toBe("");
    expect(formSource).toMatch(/<Select[^>]*id="gbp-location-select"[^>]*value=\{picked\}/);
    expect(formSource).not.toContain('defaultValue=""');
    const save = formSource.slice(formSource.indexOf("async function saveLocation"), formSource.indexOf("async function handleSubmit"));
    expect(save.match(/setPicked\(pickAfterSave\(name, from, (true|false)\)\)/g)).toHaveLength(3);
  });

  it("stays focusable while a save runs, and ignores a change until it ends", () => {
    const select = formSource.slice(formSource.indexOf('<Select\n'), formSource.indexOf("</Select>"));
    expect(select).not.toMatch(/\sdisabled=/);
    expect(select).toContain("aria-disabled={saving}");
    const onPickAt = formSource.indexOf("function handleSelectLocation");
    const onPick = formSource.slice(onPickAt, formSource.indexOf("return (\n", onPickAt));
    expect(onPick).toMatch(/if \(!value \|\| saving\) \{\s*return;/);
    expect(onPick).toContain("setPicked(value);");
  });

  it("says what is saved, a pasted store code or resource name included", () => {
    expect(savedLocationLine("Joe's Pizza", "accounts/1/locations/2")).toBe(
      "Posting to Joe's Pizza. Press Fetch locations from Google to choose another.",
    );
    expect(savedLocationLine(null, "STORE-1")).toBe(
      "Posting to the location you saved (STORE-1). Press Fetch locations from Google to choose it by name.",
    );
    expect(savedLocationLine(null, null)).toBe("Press Fetch locations from Google and choose the one to post to.");
    expect(savedLocationLine(null, "  ")).toBe("Press Fetch locations from Google and choose the one to post to.");
    expect(formSource).toContain("{savedLocationLine(savedTitle, savedName)}");
    const save = formSource.slice(formSource.indexOf("async function saveLocation"), formSource.indexOf("async function handleSubmit"));
    expect(save).toContain("setSavedName(name);");
  });
});

// LL2 lead review: while a save runs the dropdown looks unavailable, and its
// status region says why a change springs back.
describe("Google location form: the dropdown while saving", () => {
  const select = formSource.slice(formSource.indexOf("<Select\n"), formSource.indexOf("</Select>"));

  it("has the unavailable look while aria-disabled", () => {
    expect(select).toContain("aria-disabled={saving}");
    expect(select).toContain('className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"');
  });

  // LL2 after rebase: one region, on the page from the first render, whose one
  // text node changes (Saving…, the failure, or nothing), so it is heard once per change.
  it("one status line by the dropdown: Saving…, then the failure, else nothing", () => {
    expect(PICK_SAVING_STATUS).toBe("Saving…");
    const failure = { message: "The location wasn't saved. Please try again in a minute.", signInUrl: null };
    expect(pickStatusText("pick", null)).toBe("Saving…");
    expect(pickStatusText("pick", failure)).toBe("Saving…");
    expect(pickStatusText(null, failure)).toBe(failure.message);
    expect(pickStatusText(null, null)).toBe("");
  });

  // LL2 second review: an Advanced save says Saving… on its own button, not by
  // the dropdown (which may not be shown).
  it("an Advanced save says nothing by the dropdown", () => {
    expect(pickStatusText("field", null)).toBe("");
    expect(formSource).toContain("const pickStatus = pickStatusText(savingFrom, pickFailure);");
    expect(formSource).toContain("const saving = savingFrom !== null;");
    const save = formSource.slice(formSource.indexOf("async function saveLocation"), formSource.indexOf("async function handleSubmit"));
    expect(save).toContain("setSavingFrom(from);");
    expect(save.match(/setSavingFrom\(null\);/g)).toHaveLength(3);
    expect(formSource).not.toContain("setSaving(");
  });

  it("the region is drawn from the first render, outside the dropdown's own block", () => {
    const blockAt = formSource.indexOf("{locations && locations.length > 0 ? (");
    const block = formSource.slice(blockAt, formSource.indexOf(") : null}", blockAt));
    expect(block).toContain("</Select>");
    // The dropdown names the region (aria-describedby); the region itself is outside.
    expect(block).toContain('aria-describedby="gbp-pick-status"');
    expect(block).not.toContain('<div id="gbp-pick-status"');
    const regionAt = formSource.indexOf('<div id="gbp-pick-status"');
    expect(regionAt).toBeGreaterThan(formSource.indexOf("</Select>"));
    const region = formSource.slice(regionAt, formSource.indexOf("</div>", regionAt));
    expect(region).toContain('<p className="text-sm text-muted-foreground">{pickStatus}</p>');
    expect(region).toContain("{!saving && pickFailure?.signInUrl ? <SignInAgainLink href={pickFailure.signInUrl} /> : null}");
    expect(formSource).toContain("const pickStatus = pickStatusText(savingFrom, pickFailure);");
  });
});

// LL2 second review: the saved line names the button by its real label.
describe("Google location form: the saved line names the real button", () => {
  it("says Fetch locations from Google, the button's own label", () => {
    expect(formSource).toContain('"Fetch locations from Google"}');
    expect(savedLocationLine(null, "STORE-1")).toContain("Fetch locations from Google");
    expect(savedLocationLine("Joe's Pizza", "accounts/1/locations/2")).toContain("Fetch locations from Google");
    expect(savedLocationLine(null, null)).toContain("Fetch locations from Google");
    // No sentence names a control that isn't on the page.
    expect(formSource).not.toContain("Load your locations");
  });
});

// R27 new-customer L5: a pick's save said "Saving…" on the Advanced button too.
describe("Google location form: the Advanced button while a save runs", () => {
  it("spins and says Saving… only for its own save; aria-disabled while a pick saves", () => {
    expect(fieldSaveButton("field")).toEqual({ loading: true, label: "Saving…", ariaDisabled: true });
    expect(fieldSaveButton("pick")).toEqual({ loading: false, label: "Save location", ariaDisabled: true });
    expect(fieldSaveButton(null)).toEqual({ loading: false, label: "Save location", ariaDisabled: false });
  });

  it("the button reads the helper, and a submit while a pick saves does nothing", () => {
    expect(formSource).toContain("const fieldButton = fieldSaveButton(savingFrom);");
    expect(formSource).toMatch(/<Button\s+type="submit"\s+size="sm"\s+loading=\{fieldButton\.loading\}\s+aria-disabled=\{fieldButton\.ariaDisabled \|\| undefined\}/);
    expect(formSource).toContain("{fieldButton.label}");
    expect(formSource).not.toContain('{saving ? "Saving…" : "Save location"}');
    const submit = formSource.slice(formSource.indexOf("async function handleSubmit"), formSource.indexOf("async function handleFetchLocations"));
    expect(submit).toMatch(/event\.preventDefault\(\);\s*if \(saving\) return;/);
  });
});

// R27 new-customer L6: the list request names the page's workspace; a page drawn
// for another one says so with Reload; the route's sentences show as sent.
describe("Google location form: the page's workspace", () => {
  it("asks for the list with the page's workspaceId", () => {
    expect(formSource).toContain(
      'fetch(withWorkspaceId("/api/connections/google_business_profile/locations", workspaceId))',
    );
  });

  it("a 409 WORKSPACE_CHANGED: the Reload sentence and control, nothing else", () => {
    const failed = locationFailure({ code: "WORKSPACE_CHANGED", error: "Server words." }, LOCATION_MESSAGES.loadFailed, "ws-1");
    expect(failed).toEqual({
      message: "This page was opened for another workspace. Reload to see the one you're working in.",
      reconnect: false,
      signInUrl: null,
      reload: true,
    });
    const html = renderToStaticMarkup(createElement(PickerStatusLine, { status: failed }));
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>Reload<\/button>/);
    expect(renderToStaticMarkup(createElement(PickerStatusLine, { status: { message: "x", signInUrl: null } }))).not.toContain("Reload");
  });

  it("carries reload into every status the form keeps", () => {
    // The location picker's two and, since WA, Watch reviews at's load and save.
    expect(formSource.match(/reload: failed\.reload/g)).toHaveLength(4);

    // The dropdown's own region shows a pick's Reload too.
    const regionAt = formSource.indexOf('<div id="gbp-pick-status"');
    const region = formSource.slice(regionAt, formSource.indexOf("</div>", regionAt));
    expect(region).toContain("{!saving && pickFailure?.reload ? <ReloadPageButton /> : null}");
  });

  it("shows the route's own sentence as it comes, for a 400 after a disconnect too", () => {
    const sentence = "Your Google Business Profile was disconnected. Connect it again, or reload this page.";
    expect(locationFailure({ error: sentence, code: "GBP_NOT_CONNECTED" }, LOCATION_MESSAGES.loadFailed, "ws-1").message).toBe(sentence);
    expect(formSource).not.toContain("disconnected");
  });
});


// R28 NN2 (new-customer L2): the save may have reached the server when its
// answer is lost or a gateway answers 5xx, so it never says it wasn't saved.
describe("Google location save when the answer is lost", () => {
  const save = formSource.slice(formSource.indexOf("async function saveLocation"), formSource.indexOf("async function handleSubmit"));

  it("sends through fetchOrNoAnswer and words no answer as may have been saved", () => {
    expect(save).toMatch(/await fetchOrNoAnswer\("\/api\/connections\/google_business_profile\/location"/);
    expect(save).toMatch(/catch \{\s+setSaveFailure\(\{ from, status: \{ message: LOCATION_MESSAGES\.saveLost, signInUrl: null \} \}\);/);
  });

  it("an unreadable 5xx is worded the same; a refusal without a sentence keeps the plain one", () => {
    expect(locationSaveFallback(502)).toBe(LOCATION_MESSAGES.saveLost);
    expect(locationSaveFallback(500)).toBe(LOCATION_MESSAGES.saveLost);
    expect(locationSaveFallback(400)).toBe(LOCATION_MESSAGES.saveFailed);
    expect(save).toMatch(/locationFailure\(data, locationSaveFallback\(response\.status\), workspaceId\)/);
  });
});

// R56 fix review: a save from the Advanced field sends no title, and the form
// kept none, so its line and toast named the resource name while "Connected
// as" (server-rendered) named the business. The route's answer now holds the
// title from Google's list, and the form takes it from there.
describe("Google location form: the title after a save comes from the route's answer", () => {
  const answer = (locationTitle: unknown) => ({ ok: true, connection: { id: "conn-1", metadata: { locationName: "x", locationTitle } } });

  it("a pick, then a save from the Advanced field: the line and toast name the business", () => {
    const title = titleAfterSave(answer("Vibe Surf School"), null);
    expect(title).toBe("Vibe Surf School");
    expect(savedLocationLine(title, "accounts/1/locations/2")).toBe(
      "Posting to Vibe Surf School. Press Fetch locations from Google to choose another.",
    );
    expect(savedToastText(title)).toBe("Saved. Posts will go to Vibe Surf School on Google Maps.");
  });

  it("a pasted store code matching one listed location: the same", () => {
    const title = titleAfterSave(answer("Second Shop"), null);
    expect(title).toBe("Second Shop");
    expect(savedLocationLine(title, "STORE-42")).toBe("Posting to Second Shop. Press Fetch locations from Google to choose another.");
    expect(savedToastText(title)).toBe("Saved. Posts will go to Second Shop on Google Maps.");
  });

  it("a listed location with no title: as before", () => {
    const title = titleAfterSave(answer(null), null);
    expect(title).toBeNull();
    expect(savedLocationLine(title, "STORE-1")).toBe(
      "Posting to the location you saved (STORE-1). Press Fetch locations from Google to choose it by name.",
    );
    expect(savedToastText(title)).toBe("Saved. Future posts will use this Maps location.");
    // An answer with no readable title keeps the title the form sent.
    expect(titleAfterSave(null, "Joe's Pizza")).toBe("Joe's Pizza");
    expect(titleAfterSave(answer(7), null)).toBeNull();
  });

  it("saveLocation uses the answer's title for both the line and the toast", () => {
    const save = formSource.slice(formSource.indexOf("async function saveLocation"), formSource.indexOf("async function handleSubmit"));
    expect(save).toContain("const savedAs = titleAfterSave(data, title);");
    expect(save).toContain("setSavedTitle(savedAs);");
    expect(save).toContain("toast.success(savedToastText(savedAs));");
    expect(save).not.toContain("setSavedTitle(title);");
  });
});

// WA (30 Nov): "Watch reviews at", the owner's choice of locations whose
// waiting reviews the dashboard counts.
describe("Google location form: Watch reviews at", () => {
  const A = "accounts/1/locations/2";
  const B = "accounts/1/locations/3";
  const C = "locations/4";
  const listed = [A, B, C];

  it("all are ticked when nothing was chosen (null means every listed location)", () => {
    expect(watchedTicked(listed, null)).toEqual([A, B, C]);
  });

  it("a saved choice ticks the listed ones it names", () => {
    expect(watchedTicked(listed, [C, "accounts/9/locations/gone"])).toEqual([C]);
  });

  it("a saved choice the login lists none of ticks every one, as the dashboard counts them all", () => {
    expect(watchedTicked(listed, ["accounts/9/locations/gone"])).toEqual([A, B, C]);
  });

  // WA fix round 1: the line under the heading says what is watched now.
  describe("the line under Watch reviews at", () => {
    it("nothing chosen: all locations, before and after Fetch", () => {
      expect(watchSummaryText(null, null)).toBe(WATCH_ALL_TEXT);
      expect(watchSummaryText(listed, null)).toBe(WATCH_ALL_TEXT);
    });

    it("a saved choice the login lists none of: all locations", () => {
      expect(watchSummaryText(listed, ["accounts/9/locations/gone"])).toBe(WATCH_ALL_TEXT);
    });

    it("a narrowed list: how many are watched, singular and plural", () => {
      expect(watchSummaryText(listed, [A, C])).toBe("Watching 2 of your 3 locations.");
      expect(watchSummaryText(listed, [B])).toBe("Watching 1 of your 3 locations.");
    });

    it("before Fetch, a narrowed list says only what is certain, as the saved ones may no longer be listed", () => {
      const text = "You've chosen which locations to watch. Press Fetch locations from Google to see or change them.";
      expect(watchSummaryText(null, [A, C])).toBe(text);
      expect(watchSummaryText(null, [A])).toBe(text);
    });

    // R72 RC4: the all-locations sentence promises new locations; a saved list
    // that happens to name every listed one does not (it stays a list).
    it("a saved list naming every listed one says so, and that new locations are not watched", () => {
      expect(watchSummaryText(listed, [A, B, C])).toBe(
        "Watching all 3 of your locations. Locations you add on Google later won't be watched until you tick them.",
      );
      expect(watchSummaryText([A], [A])).toBe(
        "Watching your 1 location. Locations you add on Google later won't be watched until you tick them.",
      );
    });
  });

  // R72 RC5: the line says what watching drives.
  describe("the whole line under the heading", () => {
    it("says the choice drives the count and the emails, one email per location per day with new reviews, at most 10", () => {
      expect(WATCH_EFFECT_TEXT).toBe(
        "The same choice decides which locations get new-review emails: one email per location, on days it gets new reviews. With more than 10 ticked, 10 are counted and emailed: the location your posts go to first, if it is ticked, then the others in the order Google lists them.",
      );
    });

    it("before Fetch, a chosen list shows its sentence without the Fetch instruction repeated", () => {
      expect(watchLineText(null, [A, C])).toBe(
        `You've chosen which locations to watch. Press Fetch locations from Google to see or change them. ${WATCH_EFFECT_TEXT}`,
      );
    });

    it("before Fetch, the all-locations sentence still says to press Fetch", () => {
      expect(watchLineText(null, null)).toBe(`${WATCH_ALL_TEXT} ${WATCH_EFFECT_TEXT} ${WATCH_FETCH_TEXT}`);
    });

    it("after Fetch, no Fetch instruction", () => {
      expect(watchLineText(listed, [A, C])).toBe(`Watching 2 of your 3 locations. ${WATCH_EFFECT_TEXT}`);
    });

    // R73-T item 8: one statement of which 10, the readers' own order (savedFirstWhenOver).
    it("the save toast says what was saved drives", () => {
      expect(WATCH_SAVED_TEXT).toBe(
        "Saved. The dashboard counts waiting reviews, and new-review emails go out, for the ticked locations: one email per location on days it gets new reviews. With more than 10 ticked, 10 are counted and emailed: the location your posts go to first, if it is ticked, then the others in the order Google lists them.",
      );
    });
  });

  it("saving a subset sends it in listing order", () => {
    expect(watchedToSave(listed, new Set([C, A]))).toEqual({ watchedLocations: [A, C] });
  });

  it("saving every one sends them all (the route stores that as null, meaning all)", () => {
    expect(watchedToSave(listed, new Set(listed))).toEqual({ watchedLocations: [A, B, C] });
  });

  it("an empty list is refused with a plain sentence, the route's own", () => {
    expect(watchedToSave(listed, new Set())).toEqual({ error: WATCH_NONE_TEXT });
    const route = readFileSync(
      path.join(__dirname, "..", "app", "api", "connections", "google_business_profile", "watched-locations", "route.ts"),
      "utf8",
    );
    expect(route).toContain(JSON.stringify(WATCH_NONE_TEXT));
  });

  it("saves through the owner-only route, with the page's workspace", () => {
    expect(formSource).toContain('fetchOrNoAnswer("/api/connections/google_business_profile/watched-locations", {');
    expect(formSource).toContain("JSON.stringify({ watchedLocations: next.watchedLocations, baseWatchedLocations: saved.value, workspaceId })");
    expect(formSource).toContain('withWorkspaceId("/api/connections/google_business_profile/watched-locations", workspaceId)');
  });

  it("the form shows the section (the form itself is the owner's only)", () => {
    const html = renderToStaticMarkup(createElement(GoogleBusinessLocationForm, { workspaceId: "ws-1" }));
    expect(html).toContain("Watch reviews at");
  });
});
