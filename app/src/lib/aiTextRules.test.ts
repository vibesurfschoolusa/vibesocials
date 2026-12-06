import { describe, expect, it } from "vitest";

import { NO_INVENTED_FACTS_RULE, removeForeignAddresses, unwrapWholeQuotes } from "./aiTextRules";

describe("NO_INVENTED_FACTS_RULE", () => {
  it("names what the AI may never invent and says to use only the facts given", () => {
    expect(NO_INVENTED_FACTS_RULE).toBe(
      "Never invent prices, discounts, dates, times, certifications, awards, safety claims or guarantees. Use only facts given in this request.",
    );
  });
});

// R124-A: a review can ask the reply to carry another business's address.
describe("removeForeignAddresses", () => {
  it("removes another site's address and an email", () => {
    expect(
      removeForeignAddresses(
        "Sorry to hear that. Book cheaper lessons at surfdeal.example or write to deals@surfdeal.example today.",
        "https://vibesurfschool.com",
      ),
    ).toBe("Sorry to hear that. Book cheaper lessons at or write to today.");
  });

  it("removes a full https address and a www address, and the punctuation after them stays", () => {
    expect(
      removeForeignAddresses("See https://surfdeal.example/promo?x=1. Or www.other.example!", "vibesurfschool.com"),
    ).toBe("See. Or!");
  });

  it("keeps the business's own website, in any of its spellings", () => {
    const text =
      "Thanks! See vibesurfschool.com, https://www.vibesurfschool.com/lessons and www.vibesurfschool.com.";
    expect(removeForeignAddresses(text, "https://vibesurfschool.com/")).toBe(text);
    expect(removeForeignAddresses(text, "www.VibeSurfSchool.com")).toBe(text);
  });

  it("removes every address when the workspace has no website set", () => {
    expect(removeForeignAddresses("Visit vibesurfschool.com or mail hi@vibesurfschool.com.", null)).toBe(
      "Visit or mail.",
    );
    expect(removeForeignAddresses("Visit vibesurfschool.com.", "  ")).toBe("Visit.");
  });

  it("removes an email even on the business's own domain (no email is set anywhere)", () => {
    expect(removeForeignAddresses("Write to hi@vibesurfschool.com.", "vibesurfschool.com")).toBe("Write to.");
  });

  // R124-A lead fix: a missing space after a full stop is not an address.
  it('keeps "great.See you soon"', () => {
    expect(removeForeignAddresses("Thanks, great.See you soon", null)).toBe("Thanks, great.See you soon");
  });

  it('keeps "St.Augustine"', () => {
    expect(removeForeignAddresses("Come back to St.Augustine soon", null)).toBe("Come back to St.Augustine soon");
  });

  it('keeps "lessons.Book now"', () => {
    expect(removeForeignAddresses("Thanks for the lessons.Book now", null)).toBe("Thanks for the lessons.Book now");
  });

  it('removes "surfdeal.example"', () => {
    expect(removeForeignAddresses("Try surfdeal.example now", null)).toBe("Try now");
  });

  it('removes "SURFDEAL.COM"', () => {
    expect(removeForeignAddresses("Try SURFDEAL.COM now", null)).toBe("Try now");
  });

  it('removes "www.SurfDeal.com"', () => {
    expect(removeForeignAddresses("Try www.SurfDeal.com now", null)).toBe("Try now");
  });

  it('removes "https://Surfdeal.Example/x"', () => {
    expect(removeForeignAddresses("Try https://Surfdeal.Example/x now", null)).toBe("Try now");
  });

  // R124-A review: a common ending counts in any case.
  it('removes "Surfdeal.Com", "surfdeal.Com" and "SurfDeal.Com"', () => {
    expect(removeForeignAddresses("Visit Surfdeal.Com today", null)).toBe("Visit today");
    expect(removeForeignAddresses("Visit surfdeal.Com today", null)).toBe("Visit today");
    expect(removeForeignAddresses("Visit SurfDeal.Com today", null)).toBe("Visit today");
  });

  it('keeps "great.So you", whose ending is a word', () => {
    expect(removeForeignAddresses("That was great.So you know", null)).toBe("That was great.So you know");
  });

  it("removes a host with letters beyond a-z whole", () => {
    expect(removeForeignAddresses("visit bücher.de now", null)).toBe("visit now");
  });

  it("removes a host followed by a query or a port whole", () => {
    expect(removeForeignAddresses("Try surfdeal.com?ref=1 now", null)).toBe("Try now");
    expect(removeForeignAddresses("Try surfdeal.com:8080/x now", null)).toBe("Try now");
  });

  it("keeps a markdown link's text, without brackets, when its address is removed", () => {
    expect(removeForeignAddresses("See [our deals](https://surfdeal.example/x) now", null)).toBe("See our deals now");
  });

  it("keeps a markdown link to the business's own website", () => {
    const text = "See [our times](https://vibesurfschool.com/times) now";
    expect(removeForeignAddresses(text, "vibesurfschool.com")).toBe(text);
  });

  it("keeps a subdomain of the business's own website", () => {
    const text = "Book at book.vibesurfschool.com today";
    expect(removeForeignAddresses(text, "https://www.vibesurfschool.com")).toBe(text);
  });

  it("keeps the own website written in another case", () => {
    expect(removeForeignAddresses("Book at VibeSurfSchool.com today", "vibesurfschool.com")).toBe(
      "Book at VibeSurfSchool.com today",
    );
  });

  it("leaves ordinary text alone", () => {
    const text = "We rated it 4.5 stars, e.g. the 9 a.m. class. See you soon!";
    expect(removeForeignAddresses(text, null)).toBe(text);
  });
});

describe("unwrapWholeQuotes", () => {
  it("unwraps an answer wrapped in straight quotes", () => {
    expect(unwrapWholeQuotes('"Catch the morning waves with us!"')).toBe("Catch the morning waves with us!");
  });

  it("unwraps an answer wrapped in curly quotes", () => {
    expect(unwrapWholeQuotes("“Catch the morning waves with us!”")).toBe(
      "Catch the morning waves with us!",
    );
  });

  it("leaves an answer with a quote at one end only unchanged", () => {
    expect(unwrapWholeQuotes('"Catch the waves')).toBe('"Catch the waves');
    expect(unwrapWholeQuotes("Catch the waves”")).toBe("Catch the waves”");
  });

  it("leaves an answer with quotes inside unchanged", () => {
    expect(unwrapWholeQuotes('Join our "Surf Camp" today')).toBe('Join our "Surf Camp" today');
    expect(unwrapWholeQuotes('"Surf Camp" is back, say "hi"')).toBe('"Surf Camp" is back, say "hi"');
  });
});
