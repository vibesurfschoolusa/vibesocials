import { describe, expect, it, vi } from "vitest";

import { parseWebsiteAddress, type WebsiteAddress } from "@/lib/websiteAddress";

import type { PageRead } from "./readPage";
import { readWebsite } from "./readWebsite";

type Site = Record<string, string | Exclude<PageRead, { ok: true }>["reason"] | PageRead>;

const REASONS = ["unreachable", "refused", "not_found", "not_a_page"];
/** Pages by address: HTML, or the reason they can't be read. */
function fakeSite(site: Site) {
  return vi.fn(async (url: URL): Promise<PageRead> => {
    const found = site[url.href] ?? "not_found";
    if (typeof found !== "string") return found;
    return REASONS.includes(found) ? ({ ok: false, reason: found } as PageRead) : { ok: true, url, html: found };
  });
}
const typed = (text: string) => parseWebsiteAddress(text) as Extract<WebsiteAddress, { ok: true }>;
const opened = (readPage: ReturnType<typeof fakeSite>) => readPage.mock.calls.map(([url]) => url.href);

const MENU = `<ul><li><a href="/services">Services</a></li><li><a href="/faq">FAQ</a></li></ul>`;
const LONG = "We repair leaks, water heaters and drains in Boise and Meridian, for homes and small companies. ";
const HOME = `<title>Boise Plumbing</title><meta name="description" content="Family plumbers">${MENU}<p>${LONG.repeat(3)}</p><footer>Open Monday to Saturday</footer>`;

describe("readWebsite", () => {
  it("reads the home page, then the chosen pages, and drops the long lines and most of the menu it has read", async () => {
    const readPage = fakeSite({
      "https://www.boise.example/": HOME,
      "https://www.boise.example/services": `<title>Services</title>${MENU}<p>Drain cleaning takes an hour.</p><footer>Open Monday to Saturday</footer>`,
      "https://www.boise.example/faq": `<title>FAQ</title>${MENU}<p>Do you come the same day? Yes.</p><script type="application/ld+json">{"name":"Boise"}</script>`,
    });
    const result = await readWebsite(typed("www.boise.example"), { readPage });
    expect(result).toEqual({
      ok: true,
      host: "www.boise.example",
      pages: [
        {
          address: "https://www.boise.example/",
          text: ["Boise Plumbing", "Family plumbers", "Services", "FAQ", LONG.repeat(3).trim(), "Open Monday to Saturday"].join("\n"),
        },
        { address: "https://www.boise.example/services", text: "Services\nFAQ\nDrain cleaning takes an hour.\nOpen Monday to Saturday" },
        { address: "https://www.boise.example/faq", text: 'FAQ\nServices\nFAQ\nDo you come the same day? Yes.\n{"name":"Boise"}' },
      ],
    });
    expect(opened(readPage)[0]).toBe("https://www.boise.example/");
    expect(readPage).toHaveBeenCalledTimes(3);
  });

  // Lead review 2026-12-28: dropping every repeated line lost "Closed" and "9 to 5" from all days but the first.
  it("keeps a short line that belongs to the line above it, on one page and on the next", async () => {
    const day = (name: string, hours: string) => `<div>${name}</div><div>${hours}</div>`;
    const readPage = fakeSite({
      "https://boise.example/": `${MENU}<p>${LONG.repeat(3)}</p>${day("Friday", "9 to 5")}${day("Saturday", "Closed")}${day("Sunday", "Closed")}`,
      // Another shop with its own hours on the same days.
      "https://boise.example/services": `${MENU}<p>Our second shop</p>${day("Friday", "10 to 6")}${day("Saturday", "10 to 6")}${day("Sunday", "Closed")}`,
    });
    const result = await readWebsite(typed("boise.example"), { readPage });
    if (!result.ok) throw new Error("not read");
    expect(result.pages[0].text.split("\n").slice(-6)).toEqual(["Friday", "9 to 5", "Saturday", "Closed", "Sunday", "Closed"]);
    expect(result.pages[1].text).toBe(["Our second shop", "Friday", "10 to 6", "Saturday", "10 to 6", "Sunday", "Closed"].join("\n"));
  });

  it("asks for the chosen pages at the same time", async () => {
    let waiting = 0;
    let most = 0;
    const readPage = vi.fn(async (url: URL): Promise<PageRead> => {
      if (url.pathname === "/") return { ok: true, url, html: HOME };
      most = Math.max(most, ++waiting);
      await new Promise((resolve) => setTimeout(resolve, 5));
      waiting -= 1;
      return { ok: true, url, html: "<p>x</p>" };
    });
    await readWebsite(typed("boise.example"), { readPage });
    expect(most).toBe(2);
  });

  it("leaves out a page that fails", async () => {
    const readPage = fakeSite({ "https://boise.example/": HOME, "https://boise.example/services": "refused", "https://boise.example/faq": "<p>We come the same day.</p>" });
    const result = await readWebsite(typed("boise.example"), { readPage });
    expect(result.ok && result.pages.map((page) => page.address)).toEqual(["https://boise.example/", "https://boise.example/faq"]);
  });

  it("leaves out a page that ends on another site, and one that says nothing new", async () => {
    const readPage = fakeSite({
      "https://boise.example/": HOME,
      "https://boise.example/services": { ok: true, url: new URL("https://bookings.example/boise"), html: "<p>Another company's words</p>" },
      "https://boise.example/faq": HOME,
    });
    const result = await readWebsite(typed("boise.example"), { readPage });
    expect(result.ok && result.pages.map((page) => page.address)).toEqual(["https://boise.example/"]);
  });

  it("follows the home page to where it ended: the links are read from there", async () => {
    const readPage = fakeSite({
      "https://old.example/": { ok: true, url: new URL("https://www.new.example/"), html: HOME },
      "https://www.new.example/faq": "<p>We come the same day.</p>",
    });
    const result = await readWebsite(typed("old.example"), { readPage });
    expect(result).toMatchObject({ ok: true, host: "old.example" });
    expect(result.ok && result.pages.map((page) => page.address)).toEqual(["https://www.new.example/", "https://www.new.example/faq"]);
  });

  it.each([
    ["unreachable", "unreachable"],
    ["refused", "refused"],
    ["not_found", "unreachable"],
    ["not_a_page", "unreachable"],
  ])("a home page that is %s: %s, and nothing else is opened", async (reason, told) => {
    const readPage = fakeSite({ "https://boise.example/": reason as "refused" });
    expect(await readWebsite(typed("https://boise.example"), { readPage })).toEqual({ ok: false, reason: told });
    expect(readPage).toHaveBeenCalledTimes(1);
  });

  it("tries http once when no scheme was typed and https can't connect, and only then", async () => {
    const plain = fakeSite({ "https://boise.example/a": "unreachable", "http://boise.example/a": HOME });
    expect(await readWebsite(typed("boise.example/a"), { readPage: plain })).toMatchObject({ ok: true });
    expect(opened(plain).slice(0, 2)).toEqual(["https://boise.example/a", "http://boise.example/a"]);

    const typedScheme = fakeSite({ "https://boise.example/": "unreachable", "http://boise.example/": HOME });
    expect(await readWebsite(typed("https://boise.example"), { readPage: typedScheme })).toEqual({ ok: false, reason: "unreachable" });
    const answered = fakeSite({ "https://boise.example/": "refused", "http://boise.example/": HOME });
    expect(await readWebsite(typed("boise.example"), { readPage: answered })).toEqual({ ok: false, reason: "refused" });
    expect(answered).toHaveBeenCalledTimes(1);
    const neither = fakeSite({ "https://boise.example/": "unreachable", "http://boise.example/": "unreachable" });
    expect(await readWebsite(typed("boise.example"), { readPage: neither })).toEqual({ ok: false, reason: "unreachable" });
    expect(neither).toHaveBeenCalledTimes(2);
  });

  // Review 2026-12-28: a page like this held the server for 17 seconds and took a gigabyte of memory.
  it("a page made of links alone, at a long address, doesn't hold the server up", async () => {
    const links = Array.from({ length: 246_000 }, (_, i) => `<a href=${i}>`).join("");
    const address = `https://boise.example/${"a".repeat(1_950)}/`;
    const readPage = vi.fn(async (url: URL): Promise<PageRead> => ({ ok: true, url, html: links }));
    const started = performance.now();
    await readWebsite(typed(address), { readPage });
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  it("fewer than 200 characters in all is empty", async () => {
    const app = fakeSite({ "https://app.example/": `<title>App</title><div id="root"></div>` });
    expect(await readWebsite(typed("app.example"), { readPage: app })).toEqual({ ok: false, reason: "empty" });
    expect(await readWebsite(typed("a.example"), { readPage: fakeSite({ "https://a.example/": `<p>${"a".repeat(199)}</p>` }) })).toMatchObject({ ok: false });
    expect(await readWebsite(typed("a.example"), { readPage: fakeSite({ "https://a.example/": `<p>${"a".repeat(200)}</p>` }) })).toMatchObject({ ok: true });
  });

  it("keeps at most 8,000 characters a page and 24,000 in all", async () => {
    const words = (seed: string) => Array.from({ length: 900 }, (_, i) => `<p>${seed} line ${i} words</p>`).join("");
    const names = ["services", "faq", "about", "contact", "gallery"];
    const menu = names.map((name) => `<a href="/${name}">${name}</a>`).join("");
    const readPage = fakeSite({
      "https://big.example/": menu + words("home"),
      ...Object.fromEntries(names.map((name) => [`https://big.example/${name}`, words(name)])),
    });
    const result = await readWebsite(typed("big.example"), { readPage });
    if (!result.ok) throw new Error("not read");
    for (const page of result.pages) expect(page.text.length).toBeLessThanOrEqual(8_000);
    const total = result.pages.reduce((sum, page) => sum + page.text.length, 0);
    expect(total).toBeLessThanOrEqual(24_000);
    expect(total).toBeGreaterThan(23_000);
    // Seen on real sites, 2026-12-28: the first three pages took it all, and the last ones kept a word or two.
    expect(result.pages).toHaveLength(6);
    for (const page of result.pages.slice(1)) expect(page.text.length).toBeGreaterThan(3_000);
  });

  it("a page written as one long line is cut at a word", async () => {
    const result = await readWebsite(typed("one.example"), { readPage: fakeSite({ "https://one.example/": `<p>${"surf ".repeat(5_000)}</p>` }) });
    const text = result.ok ? result.pages[0].text : "";
    expect(text.length).toBeGreaterThan(7_900);
    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(text.endsWith("surf")).toBe(true);
  });

  it("gives the home page its own, shorter limit, and everything one limit", async () => {
    const signals = new Map<string, AbortSignal>();
    const hang = vi.fn((url: URL, { signal }: { signal: AbortSignal }) => {
      signals.set(url.pathname, signal);
      return new Promise<PageRead>((resolve) => {
        if (url.pathname === "/" && url.hostname === "fast.example") return resolve({ ok: true, url, html: HOME });
        signal.addEventListener("abort", () => resolve({ ok: false, reason: "unreachable" }));
      });
    });
    const started = performance.now();
    expect(await readWebsite(typed("https://slow.example"), { readPage: hang, totalMs: 5_000, homeMs: 50 })).toEqual({ ok: false, reason: "unreachable" });
    // The home page is read; its two pages hang until the limit for everything.
    expect(await readWebsite(typed("fast.example"), { readPage: hang, totalMs: 80, homeMs: 50 })).toMatchObject({ ok: true, pages: [{ address: "https://fast.example/" }] });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(signals.get("/faq")).toBe(signals.get("/services"));
  });
});
