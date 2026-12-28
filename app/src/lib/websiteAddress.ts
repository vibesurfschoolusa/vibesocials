/**
 * The address a person typed as their website, judged before anything is
 * opened ("Read my website" in Settings). Pure, so the page and the server say
 * the same thing. The server must never open its own network, so the same rule
 * holds for every redirect target and every link it follows
 * (server/website/readPage.ts); server/website/publicAddress.ts then checks
 * the IP address behind the name.
 */

const WEBSITE_ADDRESS_MAX_LENGTH = 2_048;

const EMPTY_MESSAGE = "Type your website in Company website above first, like www.example.com.";
const TOO_LONG_MESSAGE = "A website address can be up to 2,048 characters.";
const INVALID_MESSAGE = "That doesn't look like a website address. Use one like www.example.com.";

/** 422 `code` of POST /api/settings/read-website when the site gave nothing to write from. */
export const WEBSITE_UNREADABLE_CODE = "WEBSITE_UNREADABLE";
/** The route's sentence for any other failure, and the page's for an answer it can't read. */
export const READ_WEBSITE_FAILED_MESSAGE = "The AI couldn't write this. Try again, or type a few lines yourself.";

export type WebsiteAddress =
  | { ok: true; url: string; /** For showing to people. */ host: string; schemeTyped: boolean }
  | { ok: false; error: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;
const PRIVATE_NAME = /\.(?:local|internal|localhost)$/;

export function parseWebsiteAddress(text: unknown): WebsiteAddress {
  const typed = typeof text === "string" ? text.trim() : "";
  if (!typed) return { ok: false, error: EMPTY_MESSAGE };
  if (typed.length > WEBSITE_ADDRESS_MAX_LENGTH) return { ok: false, error: TOO_LONG_MESSAGE };

  const schemeTyped = SCHEME.test(typed);
  const address = schemeTyped ? typed : `https://${typed}`;
  if (!URL.canParse(address)) return { ok: false, error: INVALID_MESSAGE };
  const url = new URL(address);
  if (url.href.length > WEBSITE_ADDRESS_MAX_LENGTH) return { ok: false, error: TOO_LONG_MESSAGE };
  if (!isOpenablePublicUrl(url)) return { ok: false, error: INVALID_MESSAGE };
  // The parser turns café.example into xn--caf-dma.example; people read what they typed.
  const typedHost = address.replace(SCHEME, "").split(/[/?#\\]/, 1)[0].replace(/\s+/g, "").replace(/:\d*$/, "").toLowerCase();
  return { ok: true, url: url.href, host: typedHost || url.hostname, schemeTyped };
}

/**
 * A public web address by its form: http or https on its normal port, no user
 * name or password, not endless (every link of a page is read against the
 * page's own address), and a name with a dot in it, not a number. The URL
 * parser has already written every notation of an IPv4 address (2130706433,
 * 0x7f.1) as four numbers, and an IPv6 address in brackets.
 */
export function isOpenablePublicUrl(url: URL): boolean {
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password || url.port || url.href.length > WEBSITE_ADDRESS_MAX_LENGTH) return false;
  // "printer.local." is the same name as "printer.local".
  const name = url.hostname.replace(/\.$/, "");
  return name.includes(".") && !name.startsWith("[") && !IPV4.test(name) && !PRIVATE_NAME.test(name);
}
