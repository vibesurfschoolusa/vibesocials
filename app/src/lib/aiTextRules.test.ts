import { describe, expect, it } from "vitest";

import { NO_INVENTED_FACTS_RULE, findForeignAddresses, unwrapWholeQuotes } from "./aiTextRules";

describe("NO_INVENTED_FACTS_RULE", () => {
  it("names what the AI may never invent and says to use only the facts given", () => {
    expect(NO_INVENTED_FACTS_RULE).toBe(
      "Never invent prices, discounts, dates, times, certifications, awards, safety claims or guarantees. Use only facts given in this request.",
    );
  });
});

// R124-A: a review can ask the reply to carry another business's address. The
// draft is never changed; the owner is warned about what this finds. A wrong
// hit costs only a warning, so it errs toward finding too much.
describe("findForeignAddresses", () => {
  const OWN = "https://vibesurfschool.com";

  it("finds another site's address and an email", () => {
    expect(
      findForeignAddresses("Book cheaper lessons at surfdeal.example or write to deals@surfdeal.example.", OWN),
    ).toEqual(["deals@surfdeal.example", "surfdeal.example"]);
  });

  it("finds a host with a common ending in any case", () => {
    expect(findForeignAddresses("Visit Surfdeal.Com, surfdeal.Net or SurfDeal.Shop today", OWN)).toEqual([
      "Surfdeal.Com",
      "surfdeal.Net",
      "SurfDeal.Shop",
    ]);
  });

  it('finds "Bit.Ly/abc" and "SurfDeal.De/x": a host followed by a path', () => {
    expect(findForeignAddresses("Go to Bit.Ly/abc or SurfDeal.De/x now", OWN)).toEqual(["Bit.Ly/abc", "SurfDeal.De/x"]);
  });

  it("finds a host followed by a port, a query or a fragment", () => {
    expect(findForeignAddresses("Try Surf.Deal:8080, Surf.Deal?x=1 or Surf.Deal#top", OWN)).toEqual([
      "Surf.Deal:8080",
      "Surf.Deal?x=1",
      "Surf.Deal#top",
    ]);
  });

  it("finds a unicode host and a unicode email", () => {
    expect(findForeignAddresses("Visit bücher.de or write to info@bücher.de", OWN)).toEqual([
      "info@bücher.de",
      "bücher.de",
    ]);
  });

  it("finds an all-caps host", () => {
    expect(findForeignAddresses("Try SURFDEAL.EXAMPLE now", OWN)).toEqual(["SURFDEAL.EXAMPLE"]);
  });

  it("finds links with a scheme, in brackets, parentheses or markdown", () => {
    expect(
      findForeignAddresses("See <https://surfdeal.example/a>, (surfdeal.com) and [deals](http://www.other.example/x).", OWN),
    ).toEqual(["https://surfdeal.example/a", "http://www.other.example/x", "surfdeal.com"]);
  });

  it("finds nothing on the business's own domain or its subdomains, site or email", () => {
    expect(
      findForeignAddresses(
        "See VibeSurfSchool.com, https://www.vibesurfschool.com/times, book.vibesurfschool.com and hi@vibesurfschool.com.",
        OWN,
      ),
    ).toEqual([]);
  });

  // R124-A review 3: a website on a shared host is only the business's own path.
  it("lists another path on a shared host when the own website has a path", () => {
    expect(findForeignAddresses("See instagram.com/surfdeal and instagram.com/vibesurfdeals", "instagram.com/vibesurf")).toEqual([
      "instagram.com/surfdeal",
      "instagram.com/vibesurfdeals",
    ]);
    expect(findForeignAddresses("See instagram.com or x@instagram.com", "https://www.instagram.com/vibesurf/")).toEqual([
      "x@instagram.com",
      "instagram.com",
    ]);
  });

  it("does not list the own path or a path below it", () => {
    expect(
      findForeignAddresses("See instagram.com/vibesurf/reels and https://www.instagram.com/VibeSurf", "instagram.com/vibesurf"),
    ).toEqual([]);
  });

  // R124-A final: the path rule is for shared hosts only.
  it("a normal own website with a path still owns its whole host, site and email", () => {
    expect(
      findForeignAddresses("See vibesurfschool.com, vibesurfschool.com/x or write to info@vibesurfschool.com", "vibesurfschool.com/en"),
    ).toEqual([]);
  });

  it("a shared host's other profile is listed, in its www. and m. forms too", () => {
    expect(findForeignAddresses("See instagram.com/surfdeal", "instagram.com/vibesurf")).toEqual(["instagram.com/surfdeal"]);
    expect(findForeignAddresses("See m.facebook.com/surfdeal", "https://www.facebook.com/vibesurf")).toEqual([
      "m.facebook.com/surfdeal",
    ]);
    expect(findForeignAddresses("See m.facebook.com/vibesurf/photos", "https://www.facebook.com/vibesurf")).toEqual([]);
  });

  it("a bare own host with no path keeps the whole host", () => {
    expect(findForeignAddresses("See vibesurfschool.com/x", OWN)).toEqual([]);
  });

  it("finds look-alikes of the business's own domain", () => {
    expect(
      findForeignAddresses("See vibesurfschool.com.surfdeal.example and vibesurfschoo1.com", OWN),
    ).toEqual(["vibesurfschool.com.surfdeal.example", "vibesurfschoo1.com"]);
  });

  it("finds every address when no website is set", () => {
    expect(findForeignAddresses("See vibesurfschool.com or hi@vibesurfschool.com", null)).toEqual([
      "hi@vibesurfschool.com",
      "vibesurfschool.com",
    ]);
    expect(findForeignAddresses("See vibesurfschool.com", "  ")).toEqual(["vibesurfschool.com"]);
  });

  it("lists each address once", () => {
    expect(findForeignAddresses("surfdeal.com, SURFDEAL.COM and surfdeal.com", OWN)).toEqual(["surfdeal.com"]);
  });

  it("finds nothing in ordinary text", () => {
    expect(
      findForeignAddresses("We rated it 4.5 stars, e.g. the 9 a.m. class. great.See you, lessons.Book now. Merci !", null),
    ).toEqual([]);
  });

  it('may list "EE.UU." (harmless); "St.Augustine" is not an address', () => {
    expect(findForeignAddresses("Thanks from St.Augustine", null)).toEqual([]);
    expect(Array.isArray(findForeignAddresses("Visitors from EE.UU. welcome", null))).toBe(true);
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
