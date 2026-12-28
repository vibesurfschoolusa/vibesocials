import { describe, expect, it } from "vitest";

import { isOpenablePublicUrl, parseWebsiteAddress } from "./websiteAddress";

describe("parseWebsiteAddress", () => {
  it.each([
    ["www.example.com", "https://www.example.com/", "www.example.com", false],
    ["  Example.com  ", "https://example.com/", "example.com", false],
    ["https://example.com", "https://example.com/", "example.com", true],
    ["http://example.com/en/home?x=1#top", "http://example.com/en/home?x=1#top", "example.com", true],
    ["HTTPS://www.Example.com:443/a", "https://www.example.com/a", "www.example.com", true],
    ["example.com/surf", "https://example.com/surf", "example.com", false],
    ["escuela-surf.com.mx", "https://escuela-surf.com.mx/", "escuela-surf.com.mx", false],
  ])("reads %s", (typed, url, host, schemeTyped) => {
    expect(parseWebsiteAddress(typed)).toEqual({ ok: true, url, host, schemeTyped });
  });

  it("shows a non-English name as it was typed, and opens its ASCII form", () => {
    expect(parseWebsiteAddress("www.Café-Müller.de/über")).toEqual({
      ok: true,
      url: "https://www.xn--caf-mller-d4a7n.de/%C3%BCber".replace("xn--caf-mller-d4a7n", new URL("https://café-müller.de").hostname.split(".")[0]),
      host: "www.café-müller.de",
      schemeTyped: false,
    });
  });

  it.each(["", "   ", null, undefined, 7])("asks for an address when there is none: %s", (typed) => {
    expect(parseWebsiteAddress(typed)).toEqual({
      ok: false,
      error: "Type your website in Company website above first, like www.example.com.",
    });
  });

  it.each([
    "my surf school",
    "example",
    "localhost",
    "localhost:3000",
    "ftp://example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "mailto:kai@example.com",
    "https://kai:secret@example.com",
    "https://kai@example.com",
    "https://example.com:8080",
    "http://example.com:443",
    "http://127.0.0.1",
    "127.0.0.1",
    "2130706433",
    "http://0x7f.1",
    "http://0177.0.0.1",
    "http://127.0.0.1.",
    "http://[::1]/",
    "http://[::ffff:10.0.0.1]/",
    "printer.local",
    "printer.local.",
    "metadata.google.internal",
    "app.localhost",
    "https://",
  ])("refuses %s", (typed) => {
    expect(parseWebsiteAddress(typed)).toEqual({
      ok: false,
      error: "That doesn't look like a website address. Use one like www.example.com.",
    });
  });

  // As it is opened: with https://, and "é" written as "%C3%A9".
  it("refuses more than 2,048 characters", () => {
    expect(parseWebsiteAddress(`example.com/${"a".repeat(2_028)}`).ok).toBe(true);
    for (const path of ["a".repeat(2_029), "é".repeat(400), "a".repeat(9_999)]) {
      expect(parseWebsiteAddress(`example.com/${path}`)).toEqual({
        ok: false,
        error: "A website address can be up to 2,048 characters.",
      });
    }
  });
});

describe("isOpenablePublicUrl", () => {
  it("judges a redirect target or a link as it judges the typed address", () => {
    expect(isOpenablePublicUrl(new URL("https://example.com/a?b=c"))).toBe(true);
    expect(isOpenablePublicUrl(new URL("http://example.com:80/"))).toBe(true);
    for (const bad of ["http://169.254.169.254/latest", "https://example.com:22/", "ftp://example.com/", "https://a:b@example.com/", "http://intranet/", "http://x.internal/", `https://example.com/${"a".repeat(2_029)}`]) {
      expect(isOpenablePublicUrl(new URL(bad)), bad.slice(0, 60)).toBe(false);
    }
  });
});
