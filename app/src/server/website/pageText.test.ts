import { describe, expect, it } from "vitest";

import { pageText } from "./pageText";

const WORDPRESS = `<!DOCTYPE html>
<html lang="en-US"><head><meta charset="UTF-8" />
<title>Kai&#8217;s Surf School &#8211; Learn to surf</title>
<meta name='description' content='Lessons for beginners &amp; kids in Cocoa Beach.' />
<style>.a > .b { color: red }</style>
<script>if (a < b) { document.write("<p>hidden</p>"); }</script>
<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Do I need to swim?","acceptedAnswer":{"text":"Yes, caf\\u00e9 <b>style</b>"}}]}</script>
</head><body class="home">
<!-- a comment with <p>words</p> -->
<noscript><p>Turn on scripts</p></noscript>
<header><nav><ul><li><a href="/lessons/">Lessons</a></li><li><a class="x" href='/faq/?a=1&amp;b=2'><span>Common</span> questions</a></li><li><a href="/cart/" aria-label="Cart"><svg><title>Bag</title><text>9</text></svg></a></li></ul></nav></header>
<h1>Learn&nbsp;to   surf</h1><p>Two-hour lessons<br>for <strong>first</strong>-timers.</p>
<table><tr><td>Monday</td><td>9 to 5</td></tr><tr><td>Tuesday</td><td>9 to 5</td></tr></table>
<p>Learn to surf</p>
<template><p>Template words</p></template><iframe src="x">frame words</iframe>
</body></html>`;

describe("pageText", () => {
  it("reads a WordPress-like page: its words, line by line, without code or comments", () => {
    const page = pageText(WORDPRESS);
    expect(page.title).toBe("Kai’s Surf School – Learn to surf");
    expect(page.description).toBe("Lessons for beginners & kids in Cocoa Beach.");
    expect(page.text.split("\n")).toEqual([
      "Lessons",
      "Common questions",
      "Learn to surf",
      "Two-hour lessons",
      "for first-timers.",
      "Monday 9 to 5",
      "Tuesday 9 to 5",
      "Learn to surf",
    ]);
    expect(page.links).toEqual([
      { href: "/lessons/", label: "Lessons" },
      { href: "/faq/?a=1&b=2", label: "Common questions" },
      { href: "/cart/", label: "Cart" },
    ]);
  });

  it("keeps the page's JSON-LD questions as text", () => {
    const { structured } = pageText(WORDPRESS);
    expect(structured).toContain("Do I need to swim?");
    expect(structured).toContain("Yes, café");
  });

  it("cuts the JSON-LD at 4,000 characters, and keeps broken JSON-LD as it stands", () => {
    const long = `<script type='application/ld+json'>{"text":"${"word ".repeat(2_000)}"}</script>`;
    expect(pageText(long).structured.length).toBeLessThanOrEqual(4_000);
    expect(pageText(long).structured.length).toBeGreaterThan(3_900);
    expect(pageText(`<script type="application/ld+json">{ "name": "Kai",\n }</script>`).structured).toBe('{ "name": "Kai", }');
  });

  it("finds nothing on a page drawn only by scripts", () => {
    const page = pageText(`<html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>`);
    expect(page).toEqual({ title: "App", description: "", structured: "", text: "", links: [] });
  });

  it("takes og:description when there is no meta description", () => {
    expect(pageText(`<meta property="og:description" content="Plumbers in Boise">`).description).toBe("Plumbers in Boise");
    expect(pageText(`<meta property="og:description" content="B"><meta content="A" name="Description">`).description).toBe("A");
  });

  it("decodes numeric entities and the common names of other languages, and leaves the rest", () => {
    expect(pageText("<p>Espa&ntilde;a &iquest;Qu&eacute;? &Uuml;ber Stra&szlig;e &ccedil;a c&oelig;ur S&atilde;o &#8364;5 &#x41; it&#146;s &euro; &hellip;</p>").text).toBe(
      "España ¿Qué? Über Straße ça cœur São €5 A it’s € …",
    );
    expect(pageText("<p>&unknown; &amp;lt; AT&T &#0; &#xD800; &#99999999;</p>").text).toBe("&unknown; &lt; AT&T &#99999999;");
  });

  it("copes with quotes in attributes, capitals, a lone < and unclosed parts", () => {
    expect(pageText(`<P title="a > b">One</P><DIV data-x='</div>'>Two</DIV>3 < 4 <3`).text).toBe("One\nTwo\n3 < 4 <3");
    expect(pageText("<p>Before</p><script>never closed <p>x</p>").text).toBe("Before");
    expect(pageText("<p>Before</p><!-- never closed <p>x</p>").text).toBe("Before");
    expect(pageText("<p>Before</p><a href='x").text).toBe("Before");
    expect(pageText("<SCRIPT>x</SCRIPT ><p>After</p>").text).toBe("After");
    expect(pageText("<p>One<svg/>Two</p>").text).toBe("OneTwo");
  });

  it("a line break in the source is a space, also alone between two tags", () => {
    expect(pageText("<p><b>Open</b>\n<i>all\n week</i></p>").text).toBe("Open all week");
  });

  it("keeps the first 1,000 links, each with a label of at most 200 characters", () => {
    const { links, text } = pageText(Array.from({ length: 3_000 }, (_, i) => `<li><a href="/${i}">Page ${i}</a></li>`).join(""));
    expect([links.length, links[999]]).toEqual([1_000, { href: "/999", label: "Page 999" }]);
    expect(text.split("\n")).toHaveLength(3_000);
    const [link] = pageText(`<a href="/faq">${"FAQ ".repeat(1_000)}</a>`).links;
    expect([link.label.length <= 200, link.label.startsWith("FAQ FAQ")]).toEqual([true, true]);
  });

  it("closes a link at the next one", () => {
    expect(pageText(`<a href="/a">One<a href="/b">Two</a> three`).links).toEqual([
      { href: "/a", label: "One" },
      { href: "/b", label: "Two" },
    ]);
  });
});
