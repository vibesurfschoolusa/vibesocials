import { describe, expect, it } from "vitest";

import {
  GOOGLE_BUTTON_TYPES,
  defaultGoogleButtonUrl,
  googleButtonFromWorkspace,
  googleOptionsToApprove,
  changeGooglePostType,
  rememberGooglePostFields,
  googlePostDetails,
  googleQueueLabel,
  parseGoogleButton,
  parseGooglePostMetadata,
  resolveGooglePostMetadata,
} from "./googlePostOptions";

const event = { title: "Full moon paddle", startDate: "2026-11-20", endDate: "2026-11-20" };
const offer = { title: "20% off lessons", startDate: "2026-11-20", endDate: "2026-11-30" };

const ok = (raw: unknown) => {
  const result = parseGooglePostMetadata(raw);
  if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
  return result.value;
};
const error = (raw: unknown) => {
  const result = parseGooglePostMetadata(raw);
  if (result.ok) throw new Error("expected an error");
  return result.error;
};

describe("parseGooglePostMetadata", () => {
  it("accepts a plain update with no button", () => {
    expect(ok({ postType: "update" })).toEqual({ postType: "update" });
  });

  it.each(GOOGLE_BUTTON_TYPES.filter((t) => t !== "CALL"))("accepts a %s button with an https link", (type) => {
    expect(ok({ postType: "update", button: { type, url: "https://example.com/book" } })).toEqual({
      postType: "update",
      button: { type, url: "https://example.com/book" },
    });
  });

  it.each(GOOGLE_BUTTON_TYPES.filter((t) => t !== "CALL"))("refuses a %s button without a link", (type) => {
    expect(error({ postType: "update", button: { type } })).toMatch(/button link/i);
  });

  it("refuses a link that is not https", () => {
    expect(error({ postType: "update", button: { type: "BOOK", url: "http://example.com" } })).toMatch(
      /button link must start with https:\/\//i,
    );
    expect(error({ postType: "update", button: { type: "BOOK", url: "not a url" } })).toMatch(/button link/i);
  });

  it("accepts CALL without a link and drops a link sent with it (Google wants none)", () => {
    expect(ok({ postType: "update", button: { type: "CALL" } })).toEqual({
      postType: "update",
      button: { type: "CALL" },
    });
    expect(ok({ postType: "update", button: { type: "CALL", url: "https://example.com" } })).toEqual({
      postType: "update",
      button: { type: "CALL" },
    });
  });

  it("refuses an unknown button type and an unknown post type", () => {
    expect(error({ postType: "update", button: { type: "GET_OFFER" } })).toMatch(/button type/i);
    expect(error({ postType: "alert" })).toMatch(/post type/i);
    expect(error({})).toMatch(/post type/i);
    expect(error("update")).toMatch(/googleMetadata/);
    expect(error([])).toMatch(/googleMetadata/);
  });

  it("caps the link at 2,048 characters", () => {
    const url = `https://example.com/${"a".repeat(2048)}`;
    expect(error({ postType: "update", button: { type: "BOOK", url } })).toMatch(/button link/i);
  });

  it("refuses an offer with a button", () => {
    expect(
      error({ postType: "offer", offer, button: { type: "BOOK", url: "https://example.com" } }),
    ).toMatch(/offer can't have a button/i);
  });

  it("accepts an event with and without times, with a button", () => {
    expect(ok({ postType: "event", event })).toEqual({ postType: "event", event });
    const timed = { ...event, startTime: "18:00", endTime: "20:30" };
    expect(
      ok({ postType: "event", event: timed, button: { type: "SIGN_UP", url: "https://example.com/s" } }),
    ).toEqual({
      postType: "event",
      event: timed,
      button: { type: "SIGN_UP", url: "https://example.com/s" },
    });
  });

  it("needs an event's details, a title and real dates", () => {
    expect(error({ postType: "event" })).toMatch(/event/i);
    expect(error({ postType: "event", event: { ...event, title: "  " } })).toMatch(/event title/i);
    expect(error({ postType: "event", event: { ...event, startDate: "" } })).toMatch(/event start date/i);
    expect(error({ postType: "event", event: { ...event, endDate: "2026-02-30" } })).toMatch(/event end date/i);
    expect(error({ postType: "event", event: { ...event, startDate: "20/11/2026" } })).toMatch(
      /event start date/i,
    );
  });

  it("refuses an end before the start", () => {
    expect(error({ postType: "event", event: { ...event, endDate: "2026-11-19" } })).toMatch(
      /event end.*before.*start/i,
    );
    expect(error({ postType: "offer", offer: { ...offer, endDate: "2026-11-01" } })).toMatch(
      /offer end.*before.*start/i,
    );
    expect(
      error({ postType: "event", event: { ...event, startTime: "18:00", endTime: "17:00" } }),
    ).toMatch(/event end time must be after its start time/i);
  });

  it("on one day, refuses an end time equal to the start time", () => {
    expect(
      error({ postType: "event", event: { ...event, startTime: "10:00", endTime: "10:00" } }),
    ).toMatch(/event end time must be after its start time/i);
    // A missing time is the whole day's edge: a start at 23:59 alone ends at 23:59.
    expect(error({ postType: "event", event: { ...event, startTime: "23:59" } })).toMatch(
      /event end time must be after its start time/i,
    );
    expect(error({ postType: "event", event: { ...event, endTime: "00:00" } })).toMatch(
      /event end time must be after its start time/i,
    );
  });

  it("keeps valid a one-day event with no times (it lasts all day) and one that ends later", () => {
    expect(ok({ postType: "event", event })).toEqual({ postType: "event", event });
    expect(ok({ postType: "event", event: { ...event, startTime: "10:00", endTime: "10:01" } }).event).toMatchObject({
      startTime: "10:00",
      endTime: "10:01",
    });
    // Same times on different days are fine.
    expect(
      ok({ postType: "event", event: { ...event, endDate: "2026-11-21", startTime: "10:00", endTime: "10:00" } }),
    ).toMatchObject({ postType: "event" });
    // An offer has no times and runs whole days, so a one-day offer is valid.
    expect(ok({ postType: "offer", offer: { ...offer, endDate: offer.startDate } })).toMatchObject({
      postType: "offer",
    });
  });

  it("refuses a time that is not HH:MM", () => {
    expect(error({ postType: "event", event: { ...event, startTime: "6pm" } })).toMatch(/event start time/i);
    expect(error({ postType: "event", event: { ...event, endTime: "24:00" } })).toMatch(/event end time/i);
  });

  it("caps the title at 58 characters", () => {
    expect(ok({ postType: "event", event: { ...event, title: "a".repeat(58) } }).event?.title).toHaveLength(58);
    expect(error({ postType: "event", event: { ...event, title: "a".repeat(59) } })).toMatch(
      /event title.*58/i,
    );
    expect(error({ postType: "offer", offer: { ...offer, title: "a".repeat(59) } })).toMatch(/offer title.*58/i);
  });

  it("accepts an offer with its optional fields and caps them", () => {
    const full = {
      ...offer,
      couponCode: "SURF20",
      redeemUrl: "https://example.com/redeem",
      terms: "One per customer.",
    };
    expect(ok({ postType: "offer", offer: full })).toEqual({ postType: "offer", offer: full });
    expect(ok({ postType: "offer", offer })).toEqual({ postType: "offer", offer });
    expect(error({ postType: "offer" })).toMatch(/offer/i);
    expect(error({ postType: "offer", offer: { ...offer, couponCode: "a".repeat(59) } })).toMatch(
      /coupon code.*58/i,
    );
    expect(error({ postType: "offer", offer: { ...offer, terms: "a".repeat(5001) } })).toMatch(
      /terms.*5,000/i,
    );
    expect(error({ postType: "offer", offer: { ...offer, redeemUrl: "http://example.com" } })).toMatch(
      /redeem link/i,
    );
  });

  it("drops empty optional fields", () => {
    expect(ok({ postType: "offer", offer: { ...offer, couponCode: " ", terms: "" } })).toEqual({
      postType: "offer",
      offer,
    });
    expect(ok({ postType: "event", event: { ...event, startTime: "", endTime: "" } })).toEqual({
      postType: "event",
      event,
    });
  });

  it("drops unknown keys and the details of the other types", () => {
    expect(
      ok({
        postType: "update",
        extra: 1,
        event,
        offer,
        button: { type: "BOOK", url: "https://example.com", label: "x" },
      }),
    ).toEqual({ postType: "update", button: { type: "BOOK", url: "https://example.com" } });
    expect(ok({ postType: "event", event: { ...event, color: "red" }, offer })).toEqual({
      postType: "event",
      event,
    });
    expect(ok({ postType: "offer", offer: { ...offer, extra: true }, event })).toEqual({
      postType: "offer",
      offer,
    });
  });

  it("treats a null button as no button", () => {
    expect(ok({ postType: "update", button: null })).toEqual({ postType: "update" });
  });
});

describe("parseGoogleButton", () => {
  it("returns null for no button, the clean button otherwise", () => {
    expect(parseGoogleButton(null)).toEqual({ ok: true, value: null });
    expect(parseGoogleButton({ type: "BOOK", url: " https://example.com/b " })).toEqual({
      ok: true,
      value: { type: "BOOK", url: "https://example.com/b" },
    });
    expect(parseGoogleButton({ type: "BOOK" }).ok).toBe(false);
  });
});

describe("googleButtonFromWorkspace", () => {
  it("builds the default button from the two columns", () => {
    expect(googleButtonFromWorkspace({ googleButtonType: "BOOK", googleButtonUrl: "https://e.com/b" })).toEqual({
      type: "BOOK",
      url: "https://e.com/b",
    });
    expect(googleButtonFromWorkspace({ googleButtonType: "CALL", googleButtonUrl: null })).toEqual({
      type: "CALL",
    });
  });

  it("returns undefined for none or a value that no longer validates", () => {
    expect(googleButtonFromWorkspace({ googleButtonType: null, googleButtonUrl: "https://e.com" })).toBeUndefined();
    expect(googleButtonFromWorkspace({ googleButtonType: "BOOK", googleButtonUrl: null })).toBeUndefined();
    expect(googleButtonFromWorkspace({ googleButtonType: "NOPE", googleButtonUrl: "https://e.com" })).toBeUndefined();
    expect(googleButtonFromWorkspace(null)).toBeUndefined();
  });
});

describe("resolveGooglePostMetadata", () => {
  const workspace = { googleButtonType: "BOOK", googleButtonUrl: "https://e.com/book" };

  it("gives a post with no metadata the workspace's default button", () => {
    expect(resolveGooglePostMetadata(undefined, workspace)).toEqual({
      postType: "update",
      button: { type: "BOOK", url: "https://e.com/book" },
    });
  });

  it("gives nothing when the workspace has no default either", () => {
    expect(resolveGooglePostMetadata(undefined, { googleButtonType: null, googleButtonUrl: null })).toBeUndefined();
    expect(resolveGooglePostMetadata(undefined, null)).toBeUndefined();
  });

  it("keeps the post's own choice, including no button", () => {
    expect(resolveGooglePostMetadata({ postType: "update" }, workspace)).toEqual({ postType: "update" });
    const own = { postType: "update" as const, button: { type: "CALL" as const } };
    expect(resolveGooglePostMetadata(own, workspace)).toEqual(own);
  });
});

describe("googleQueueLabel", () => {
  it("names the type and the button", () => {
    expect(googleQueueLabel("offer", null)).toBe("Offer");
    expect(googleQueueLabel("update", "BOOK")).toBe("Book button");
    expect(googleQueueLabel("event", "SIGN_UP")).toBe("Event, Sign up button");
    expect(googleQueueLabel("event", null)).toBe("Event");
    expect(googleQueueLabel("update", null)).toBeNull();
    expect(googleQueueLabel(null, null)).toBeNull();
  });
});

describe("defaultGoogleButtonUrl", () => {
  it("starts from the company website as an https link", () => {
    expect(defaultGoogleButtonUrl("www.example.com")).toBe("https://www.example.com");
    expect(defaultGoogleButtonUrl("https://example.com/x")).toBe("https://example.com/x");
    expect(defaultGoogleButtonUrl(" ")).toBe("");
    expect(defaultGoogleButtonUrl(null)).toBe("");
  });

  // R56 pages-a-4 L2: parseGoogleButton refuses http, so a website saved as
  // http must not fill a link the page then calls wrong.
  it("turns a website saved as http:// into https://", () => {
    expect(defaultGoogleButtonUrl("http://example.com")).toBe("https://example.com");
    expect(defaultGoogleButtonUrl("HTTP://example.com/book")).toBe("https://example.com/book");
  });

  it("leaves an https:// website unchanged", () => {
    expect(defaultGoogleButtonUrl("https://example.com")).toBe("https://example.com");
  });

  it("puts https:// before a bare domain, as before", () => {
    expect(defaultGoogleButtonUrl("example.com")).toBe("https://example.com");
  });

  it("leaves an empty website empty, as before", () => {
    expect(defaultGoogleButtonUrl("")).toBe("");
    expect(defaultGoogleButtonUrl(undefined)).toBe("");
  });

  it("fills a link parseGoogleButton accepts from an http website", () => {
    expect(parseGoogleButton({ type: "BOOK", url: defaultGoogleButtonUrl("http://example.com") })).toEqual({
      ok: true,
      value: { type: "BOOK", url: "https://example.com" },
    });
  });
});

// Review round: trying Offer and coming back must not silently lose the button.
describe("changeGooglePostType", () => {
  const book = { type: "BOOK" as const, url: "https://e.com/book" };
  const EMPTY = { title: "", startDate: "", endDate: "" };

  it("choosing Offer drops the button and remembers it", () => {
    expect(changeGooglePostType({ postType: "update", button: book }, "offer", undefined)).toEqual({
      metadata: { postType: "offer", offer: EMPTY },
      savedButton: book,
    });
  });

  it.each(["update", "event"] as const)("switching back from Offer to %s restores the remembered button", (type) => {
    const toOffer = changeGooglePostType({ postType: "update", button: book }, "offer", undefined);
    const back = changeGooglePostType(toOffer.metadata, type, toOffer.savedButton);
    expect(back.metadata.button).toEqual(book);
    expect(back.metadata.postType).toBe(type);
  });

  it("restores No button when that was the choice before Offer", () => {
    const toOffer = changeGooglePostType({ postType: "update" }, "offer", book);
    expect(toOffer.savedButton).toBeUndefined();
    expect(changeGooglePostType(toOffer.metadata, "update", toOffer.savedButton).metadata).toEqual({
      postType: "update",
    });
  });

  it("keeps the current button between Update and Event", () => {
    const call = { type: "CALL" as const };
    expect(changeGooglePostType({ postType: "update", button: call }, "event", book).metadata).toEqual({
      postType: "event",
      event: EMPTY,
      button: call,
    });
  });

  it("keeps the event's and the offer's own fields when re-choosing the same type", () => {
    const evt = { title: "Paddle", startDate: "2026-11-20", endDate: "2026-11-20" };
    expect(changeGooglePostType({ postType: "event", event: evt }, "event", undefined).metadata.event).toEqual(evt);
    const off = { title: "Deal", startDate: "2026-11-20", endDate: "2026-11-21" };
    expect(changeGooglePostType({ postType: "offer", offer: off }, "offer", book)).toEqual({
      metadata: { postType: "offer", offer: off },
      savedButton: book,
    });
  });
});

// R67 pages-a-3 L4: the event and offer details are kept across a switch.
describe("rememberGooglePostFields", () => {
  const evt = { title: "Full moon paddle", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "18:00" };
  const off = { title: "Sale", startDate: "2026-12-01", endDate: "2026-12-24", couponCode: "SURF20", terms: "One each." };

  it("keeps the chosen type's fields and what was kept for the other", () => {
    expect(rememberGooglePostFields({ postType: "event", event: evt }, { offer: off })).toEqual({ event: evt, offer: off });
  });

  it("the chosen type's own fields win over an older kept copy", () => {
    const edited = { ...evt, title: "New moon paddle" };
    expect(rememberGooglePostFields({ postType: "event", event: edited }, { event: evt }).event).toEqual(edited);
  });

  it("through changeGooglePostType, only the chosen type's fields are passed on", () => {
    const kept = rememberGooglePostFields({ postType: "event", event: evt }, { offer: off });
    expect(changeGooglePostType({ postType: "event", event: evt, ...kept }, "offer", undefined).metadata).toEqual({
      postType: "offer",
      offer: off,
    });
    expect(changeGooglePostType({ postType: "offer", offer: off, ...kept }, "update", undefined).metadata).toEqual({
      postType: "update",
    });
  });
});

// Red team follow-up 2026-12-24: what an approver reads before a Google post goes out.
describe("googlePostDetails", () => {
  it("names the button and its whole address", () => {
    const url = `https://example.com/book?ref=${"a".repeat(300)}`;
    expect(googlePostDetails({ postType: "update", button: { type: "BOOK", url } })).toEqual([
      { label: "Book button opens", text: url },
    ]);
  });

  it("writes an address so it can't be made to read as another one", () => {
    const [entry] = googlePostDetails({
      postType: "update",
      button: { type: "LEARN_MORE", url: "https://\u0430pple.com/\u202Emoc.elppa" },
    });
    expect(entry.text).toBe("https://xn--pple-43d.com/%E2%80%AEmoc.elppa");
  });

  it("says what a Call button does", () => {
    expect(googlePostDetails({ postType: "update", button: { type: "CALL" } })).toEqual([
      { label: "Call now button calls", text: "the phone number on the Google listing" },
    ]);
  });

  it("lists an event's title and dates, with times when set", () => {
    const event = { title: "Open day", startDate: "2026-12-24", endDate: "2026-12-26" };
    expect(googlePostDetails({ postType: "event", event })).toEqual([
      { label: "Event", text: "Open day" },
      { label: "Event dates", text: "December 24, 2026 to December 26, 2026" },
    ]);
    expect(
      googlePostDetails({ postType: "event", event: { ...event, endDate: "2026-12-24", startTime: "09:00", endTime: "17:30" } })[1].text,
    ).toBe("December 24, 2026, 09:00 to December 24, 2026, 17:30");
  });

  it("lists everything an offer publishes", () => {
    expect(
      googlePostDetails({
        postType: "offer",
        offer: { title: "Half price", startDate: "2026-12-24", endDate: "2026-12-24", couponCode: "HALF", redeemUrl: "https://example.com/r", terms: "One each." },
      }),
    ).toEqual([
      { label: "Offer", text: "Half price" },
      { label: "Offer dates", text: "December 24, 2026" },
      { label: "Coupon code", text: "HALF" },
      { label: "Redeem link", text: "https://example.com/r" },
      { label: "Terms", text: "One each." },
    ]);
  });

  it("is empty for a plain update, for none, and never throws on an incomplete stored value", () => {
    expect(googlePostDetails({ postType: "update" })).toEqual([]);
    expect(googlePostDetails(null)).toEqual([]);
    expect(googlePostDetails(undefined)).toEqual([]);
    expect(googlePostDetails({ postType: "event", event: { title: "Only a title" } } as never)).toEqual([
      { label: "Event", text: "Only a title" },
    ]);
  });
});

// Red team follow-up 2026-12-24: "https://yourshop.com@evil.example" opens
// evil.example, so a link with a sign-in name is refused, and a stored one is
// shown by the site it opens.
describe("a link with a username or password", () => {
  const sneaky = "https://yourshop.com@evil.example/x";

  it.each([sneaky, "https://a:b@evil.example", "https://:b@evil.example"])("refuses %s as a button link", (url) => {
    const refused = { ok: false, error: expect.stringContaining("The button link can't have an @ before the site name") };
    expect(parseGoogleButton({ type: "BOOK", url })).toEqual(refused);
    expect(parseGooglePostMetadata({ postType: "update", button: { type: "BOOK", url } })).toEqual(refused);
  });

  it("refuses it as a redeem link", () => {
    const offer = { title: "Sale", startDate: "2027-01-01", endDate: "2027-01-02", redeemUrl: sneaky };
    expect(parseGooglePostMetadata({ postType: "offer", offer })).toEqual({
      ok: false,
      error: expect.stringContaining("The redeem link can't have an @ before the site name"),
    });
  });

  it("still takes an @ in the path", () => {
    expect(parseGoogleButton({ type: "BOOK", url: "https://example.com/@shop" }).ok).toBe(true);
  });

  it("shows a stored one by the site it opens", () => {
    expect(googlePostDetails({ postType: "update", button: { type: "BOOK", url: sneaky } })).toEqual([
      { label: "Book button opens", text: `evil.example (full link: ${sneaky})` },
    ]);
  });

  it("a stored workspace default like that adds no button, and does not throw", () => {
    expect(googleButtonFromWorkspace({ googleButtonType: "BOOK", googleButtonUrl: sneaky })).toBeUndefined();
  });
});

// Red team follow-up 2026-12-24: the workspace's default button is added at
// publish time, so an approver never saw it.
describe("googleOptionsToApprove", () => {
  const workspace = {
    googleButtonType: "BOOK",
    googleButtonUrl: "https://e.com/book",
    companyWebsite: "https://e.com",
    trackWebsiteLinks: false,
  };
  const withDefault = { postType: "update", button: { type: "BOOK", url: "https://e.com/book" } };

  it("adds the default to a post with no options that goes to Google, or that has no list", () => {
    const targeted = { targetPlatforms: ["facebook_page", "google_business_profile"] };
    expect(googleOptionsToApprove(targeted, "image/jpeg", workspace)).toEqual(withDefault);
    expect(googleOptionsToApprove(null, null, workspace)).toEqual(withDefault);
  });

  it("adds none to a post that does not go to Google, or to a video", () => {
    expect(googleOptionsToApprove({ targetPlatforms: ["facebook_page"] }, "image/jpeg", workspace)).toBeUndefined();
    expect(googleOptionsToApprove(null, "video/mp4", workspace)).toBeUndefined();
  });

  it("keeps the post's own options, no button included", () => {
    const own = { googleBusinessProfile: { postType: "update" as const } };
    expect(googleOptionsToApprove(own, "image/jpeg", workspace)).toEqual({ postType: "update" });
  });

  it("shows the link with the tracking tags it publishes with", () => {
    const tagged = googleOptionsToApprove(null, null, { ...workspace, trackWebsiteLinks: true });
    expect(tagged?.button?.url).toBe("https://e.com/book?utm_source=google&utm_medium=social&utm_campaign=vibesocials");
  });
});
