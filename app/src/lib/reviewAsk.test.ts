import { describe, expect, it } from "vitest";

import {
  FIRST_NAME_EMPTY,
  askState,
  askedInLast30Days,
  askedLine,
  cleanFirstName,
  daysAgoText,
  newReviewsLine,
  reviewAskMessage,
  reviewReminderMessage,
  smsHref,
  whatsappHref,
} from "./reviewAsk";

const LINK = "https://g.page/r/abc/review?a=1&b=2#x";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-28T15:00:00.000Z");
const at = (ago: number) => new Date(NOW - ago).toISOString();
const row = (ago: number, over: { remindedAt?: string; closedAt?: string } = {}) => ({
  askedAt: at(ago),
  remindedAt: null,
  closedAt: null,
  ...over,
});

const TOO_LONG = "Keep it to a first name, at most 40 characters.";
const NO_CONTACTS = "Type only a first name. Phone numbers and email addresses aren't kept.";

describe("cleanFirstName", () => {
  it.each([
    ["  Maria  ", "Maria"],
    ["Mary \t Ann\n", "Mary Ann"],
    ["Ma\u0000r\u0007ia", "Maria"],
    ["O'Neil", "O'Neil"],
    ["José", "José"],
    ["Zoë & Tom #2", "Zoë & Tom #2"],
    ["Maria 🏄‍♀️", "Maria 🏄‍♀️"],
    ["小明", "小明"],
    ["Room 1234", "Room 1234"],
    ["Maria²", "Maria²"],
    ["Tom 12", "Tom 12"],
    // Half an emoji can't be put in a link (encodeURIComponent throws on it).
    ["Maria\ud83c", "Maria"],
  ])("%j is kept as %j", (typed, name) => {
    expect(cleanFirstName(typed)).toEqual({ ok: true, name });
  });

  it.each(["", "   ", "\n\t", "\u200b\u200e", undefined, null, 5, ["Maria"]])("%j is no name", (typed) => {
    expect(cleanFirstName(typed)).toEqual({ ok: false, error: "Type a first name." });
    expect(FIRST_NAME_EMPTY).toBe("Type a first name.");
  });

  it("counts whole characters: 40 emoji are 40, 41 letters are too many", () => {
    expect(cleanFirstName("🏄‍♀️".repeat(40)).ok).toBe(true);
    expect(cleanFirstName("a".repeat(40)).ok).toBe(true);
    expect(cleanFirstName("a".repeat(41))).toEqual({ ok: false, error: TOO_LONG });
  });

  it("refuses one character piled up with thousands of marks", () => {
    expect(cleanFirstName(`a${"\u0301".repeat(5_000)}`)).toEqual({ ok: false, error: TOO_LONG });
  });

  it.each(["555 12", "Maria +1 (555) 010-0199", "maria@example.com", "٠١٢٣٤", "@maria", "⁴¹⁵⁵⁵⁵⁰¹²³", "₄₁₅₅₅₅₀₁₂₃", "①②③④⑤⑥⑦", "maria﹫gmail.com", "maria＠gmail.com"])("refuses %j", (typed) => {
    expect(cleanFirstName(typed)).toEqual({ ok: false, error: NO_CONTACTS });
  });
});

describe("the messages", () => {
  it("name the customer, the business and the link", () => {
    expect(reviewAskMessage({ firstName: "Maria", businessName: "Vibe Surf School", link: LINK })).toBe(
      `Hi Maria, thank you for choosing Vibe Surf School! If you have a minute, a quick Google review helps us a lot: ${LINK}`,
    );
    expect(reviewReminderMessage({ firstName: "Maria", businessName: "Vibe Surf School", link: LINK })).toBe(
      `Hi Maria, a quick reminder from Vibe Surf School: if you have a minute, a Google review would help us a lot. Thank you! ${LINK}`,
    );
  });

  it("do without a business name", () => {
    expect(reviewAskMessage({ firstName: "Maria", businessName: null, link: LINK })).toBe(
      `Hi Maria, thank you for choosing us! If you have a minute, a quick Google review helps us a lot: ${LINK}`,
    );
    expect(reviewReminderMessage({ firstName: "Maria", businessName: null, link: LINK })).toBe(
      `Hi Maria, a quick reminder: if you have a minute, a Google review would help us a lot. Thank you! ${LINK}`,
    );
  });
});

describe("the links that open the phone's own app", () => {
  it.each(["O'Neil", "José", "Maria 🏄‍♀️", "Tom #2", "\"Al\"", "A+B"])("carry the whole message for %s", (firstName) => {
    const text = reviewAskMessage({ firstName, businessName: "Café #1", link: LINK });
    const sms = smsHref(text, LINK);
    expect(sms.startsWith("sms:?&body=")).toBe(true);
    expect(decodeURIComponent(sms.slice("sms:?&body=".length))).toBe(text);
    // Nothing in the text may end the value early.
    expect(sms.slice("sms:?&body=".length)).not.toMatch(/[&#+ ]/);
    const whatsapp = new URL(whatsappHref(text));
    expect(`${whatsapp.origin}${whatsapp.pathname}`).toBe("https://wa.me/");
    expect(whatsapp.searchParams.get("text")).toBe(text);
  });
});

// Android's Messages decodes the address before it splits it at "&".
describe("a text message without & and %", () => {
  const sent = (over: { firstName?: string; businessName?: string; link?: string }) => {
    const parts = { firstName: "Maria", businessName: "Vibe Surf School", link: LINK, ...over };
    return decodeURIComponent(smsHref(reviewAskMessage(parts), parts.link).slice("sms:?&body=".length));
  };

  it.each([
    ["Smith & Sons", "Smith and Sons"],
    ["Smith&Sons", "Smith and Sons"],
    ["100% Clean", "100 percent Clean"],
    ["Clean 100%", "Clean 100 percent"],
    ["Vibe Surf School", "Vibe Surf School"],
  ])("the business %s is written %s", (businessName, written) => {
    expect(sent({ businessName })).toBe(reviewAskMessage({ firstName: "Maria", businessName: written, link: LINK }));
  });

  it("so is a typed first name", () => {
    expect(sent({ firstName: "Ana & Leo" })).toContain("Hi Ana and Leo, thank you");
  });

  it("the Google link is never changed", () => {
    const link = "https://g.page/r/a%20b/review?x=1&y=%26";
    expect(sent({ link, businessName: "A & B" })).toBe(
      reviewAskMessage({ firstName: "Maria", businessName: "A and B", link }),
    );
  });

  it("WhatsApp keeps the message as it is", () => {
    const text = reviewAskMessage({ firstName: "Ana & Leo", businessName: "100% Clean", link: LINK });
    expect(new URL(whatsappHref(text)).searchParams.get("text")).toBe(text);
  });
});

describe("askState", () => {
  it("asks for a reminder from three times 24 hours until 30 days after the ask", () => {
    expect(askState(row(0), NOW)).toBe("asked");
    expect(askState(row(3 * DAY - 1), NOW)).toBe("asked");
    expect(askState(row(3 * DAY), NOW)).toBe("remind");
    expect(askState(row(30 * DAY - 1), NOW)).toBe("remind");
    expect(askState(row(30 * DAY), NOW)).toBe("asked");
  });

  it("asks only once, and not after No need", () => {
    expect(askState(row(5 * DAY, { remindedAt: at(DAY) }), NOW)).toBe("reminded");
    expect(askState(row(5 * DAY, { closedAt: at(DAY) }), NOW)).toBe("closed");
    // Reminded in one tab after No need in another: the reminder went.
    expect(askState(row(5 * DAY, { remindedAt: at(DAY), closedAt: at(DAY) }), NOW)).toBe("reminded");
  });
});

describe("the numbers", () => {
  it("counts the people asked in the last 30 days, whatever happened since", () => {
    const rows = [row(0), row(5 * DAY, { closedAt: at(DAY) }), row(30 * DAY - 1), row(30 * DAY), row(80 * DAY)];
    expect(askedInLast30Days(rows, NOW)).toBe(3);
  });

  it("words the people asked", () => {
    expect(askedLine(14)).toBe("You asked 14 people in the last 30 days.");
    expect(askedLine(1)).toBe("You asked 1 person in the last 30 days.");
    expect(askedLine(0)).toBe("You haven't asked anyone in the last 30 days.");
  });

  it("words Google's count, and never says none when there may be more", () => {
    expect(newReviewsLine(5, false)).toBe("5 new Google reviews in the same 30 days.");
    expect(newReviewsLine(1, false)).toBe("1 new Google review in the same 30 days.");
    expect(newReviewsLine(0, false)).toBe("No new Google reviews in the same 30 days.");
    expect(newReviewsLine(50, true)).toBe("50 or more new Google reviews in the same 30 days.");
    expect(newReviewsLine(1, true)).toBe("1 or more new Google reviews in the same 30 days.");
    expect(newReviewsLine(0, true)).toBeNull();
  });

  it("says how long ago in whole days", () => {
    expect(daysAgoText(at(3 * DAY), NOW)).toBe("asked 3 days ago");
    expect(daysAgoText(at(5 * DAY - 1), NOW)).toBe("asked 4 days ago");
  });
});
