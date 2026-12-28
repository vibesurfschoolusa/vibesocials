/**
 * R124-A: rules every AI prompt shares, and checks on what the AI hands back.
 * Pure: no database, no request.
 */

/** In all four prompts (caption, Improve/Adapt, photo description, review reply). */
export const NO_INVENTED_FACTS_RULE =
  "Never invent prices, discounts, dates, times, certifications, awards, safety claims or guarantees. Use only facts given in this request.";

/**
 * R124-A: the publish footer (lib/captionFooter.ts) adds the website, so a
 * caption that names it shows it twice (on YouTube, in the title). Only when
 * the workspace has a website. 27 Dec 2026: it used to end with "You may say
 * things like "book online"", and nearly every caption then did.
 */
export const WEBSITE_LEFT_OUT_RULE = "Do NOT add the website address. The post puts it on its own line at the end.";

/** 27 Dec 2026: what makes a caption read like a person's, in the caption prompt and in Improve. */
export const SOUNDS_LIKE_A_PERSON_RULE =
  'Sound like a person who works there, not like an advertisement. No slogans, and no filler such as "Ready to", "Look no further", "Unlock" or "Elevate"';

/**
 * 28 Dec 2026: in the caption prompt when About your business is filled in.
 * Without it, five live captions in a row used none of it and could have been
 * any business's.
 */
export const USE_A_BUSINESS_FACT_RULE =
  "Connect the picture to one fact about this business when one fits: what it offers, where, who it is for, or what customers ask. Choose a different one from the recent captions, and leave them out when none fits";

/** The length captions are written to. X (280) still has room for the website line after it. */
export const CAPTION_LENGTH_RULE = "1 to 3 short sentences, at most about 200 characters";

// A host in any script: labels, then an ending of two or more letters.
const HOST = String.raw`(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,24}`;
// What an address may run on with, up to a space, a bracket or a quote mark.
const URL_CHARS = String.raw`[^\s<>()[\]{}"'“”]`;
const EMAIL = new RegExp(String.raw`[\p{L}\p{N}._%+-]+@(${HOST})(?![\p{L}\p{N}_-])`, "gu");
const SCHEME_LINK = new RegExp(String.raw`\bhttps?:\/\/${URL_CHARS}+`, "giu");
// A bare host, then what follows it when that starts with a port, path, query or fragment.
const BARE_HOST = new RegExp(
  String.raw`(?<![\p{L}\p{N}_@./-])(${HOST})(?![\p{L}\p{N}_-])((?::\d{1,5}|[/?#])${URL_CHARS}*)?`,
  "giu",
);
const TRAILING_PUNCTUATION = /[.,!?;:]+$/u;
// Endings common enough to count in any case ("Surfdeal.Com"). No country
// ending that is also a word ("great.So", "lessons.It").
const COMMON_ENDINGS = new Set([
  "com", "net", "org", "info", "biz", "io", "co", "app", "shop", "store", "online", "site", "xyz", "surf", "club", "page", "link",
]);
// Hosts where many businesses have a profile (www. is dropped before the check, m. too).
const SHARED_HOSTS = new Set([
  "instagram.com", "facebook.com", "tiktok.com", "x.com", "twitter.com", "youtube.com", "linktr.ee", "linkedin.com", "pinterest.com",
]);

/** An address's host (lowercase, no "www.") and path (lowercase, no trailing "/"), or null. */
function siteOf(address: string): { host: string; path: string } | null {
  try {
    const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
    return {
      host: url.hostname.toLowerCase().replace(/^www\./, ""),
      path: url.pathname.toLowerCase().replace(/\/+$/, ""),
    };
  } catch {
    return null;
  }
}

/**
 * A bare host counts when it looks like an address: "www.", a port, path,
 * query or fragment after it, a lowercase or common ending, or all capitals.
 * "St.Augustine" and "great.See" (a missing space) do not.
 */
function bareHostCounts(host: string, tail: string): boolean {
  if (tail || /^www\./i.test(host)) return true;
  const ending = host.slice(host.lastIndexOf(".") + 1);
  return ending === ending.toLowerCase() || COMMON_ENDINGS.has(ending.toLowerCase()) || host === host.toUpperCase();
}

/**
 * The web addresses and emails in an AI draft that are not on the business's
 * own domain (or a subdomain of it), each once, for a warning by the reply
 * box. The draft itself is never changed: removing text after the fact
 * damaged ordinary words, and the owner reads the draft anyway. A wrong hit
 * costs only a warning, so this errs toward finding too much. With no
 * website set, every address is listed.
 */
export function findForeignAddresses(text: string, ownWebsite: string | null | undefined): string[] {
  const own = ownWebsite?.trim() ? siteOf(ownWebsite.trim()) : null;
  // The own host and its subdomains, whatever the website's path. Only a
  // profile on a shared host (instagram.com/vibesurf) owns just its path and
  // below; no email on a shared host is the business's own.
  const ownShared = own ? SHARED_HOSTS.has(own.host.replace(/^m\./, "")) : false;
  // m.facebook.com/vibesurf is the same profile as facebook.com/vibesurf.
  const ownHost = own && ownShared ? own.host.replace(/^m\./, "") : own?.host;
  const isOwn = (site: { host: string; path: string } | null, isEmail: boolean) => {
    if (!site || !own) return false;
    if (site.host !== ownHost && !site.host.endsWith(`.${ownHost}`)) return false;
    if (!ownShared || !own.path) return true;
    if (isEmail) return false;
    return site.path === own.path || site.path.startsWith(`${own.path}/`);
  };

  const found: string[] = [];
  const seen = new Set<string>();
  const add = (address: string, site: { host: string; path: string } | null, isEmail = false) => {
    const key = address.toLowerCase();
    if (isOwn(site, isEmail) || seen.has(key)) return;
    seen.add(key);
    found.push(address);
  };
  // Each kind is blanked out once found, so an email's domain or a link's
  // host is not listed a second time as a bare host.
  const blank = (match: string) => " ".repeat(match.length);

  let rest = text.replace(EMAIL, (email: string, domain: string) => {
    add(email, siteOf(domain), true);
    return blank(email);
  });
  rest = rest.replace(SCHEME_LINK, (link: string) => {
    const address = link.replace(TRAILING_PUNCTUATION, "");
    add(address, siteOf(address));
    return blank(link);
  });
  rest.replace(BARE_HOST, (match: string, host: string, tail: string | undefined) => {
    const cleanTail = (tail ?? "").replace(TRAILING_PUNCTUATION, "");
    if (bareHostCounts(host, cleanTail)) add(host + cleanTail, siteOf(host + cleanTail));
    return match;
  });
  return found;
}

const QUOTE_PAIRS: ReadonlyArray<[string, string]> = [
  ['"', '"'],
  ["“", "”"],
];

/**
 * An answer the model wrapped in one pair of quote marks (the prompt shows the
 * caption in quotes), unwrapped. Only when the whole answer is one quoted
 * piece: a quote at one end only, or quotes inside, leave it as it is.
 */
export function unwrapWholeQuotes(text: string): string {
  for (const [open, close] of QUOTE_PAIRS) {
    if (text.length < 2 || !text.startsWith(open) || !text.endsWith(close)) continue;
    const inner = text.slice(open.length, text.length - close.length);
    if (inner.includes(open) || inner.includes(close)) return text;
    return inner.trim();
  }
  return text;
}
