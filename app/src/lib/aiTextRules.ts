/**
 * R124-A: rules every AI prompt shares, and checks on what the AI hands back.
 * Pure: no database, no request.
 */

/** In all four prompts (caption, Improve/Adapt, photo description, review reply). */
export const NO_INVENTED_FACTS_RULE =
  "Never invent prices, discounts, dates, times, certifications, awards, safety claims or guarantees. Use only facts given in this request.";

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// A link with a scheme, or a bare host such as surfdeal.example or www.x.com,
// either with an optional path. The path never ends in punctuation, so the
// full stop after an address stays with the sentence.
const ADDRESS =
  /\bhttps?:\/\/[^\s]*[^\s.,!?;:)\]"'”]|(?<![\w@.-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?![\w-])(?:\/(?:[^\s]*[^\s.,!?;:)\]"'”])?)?/gi;

/**
 * A host written without a scheme or "www." is an address only when its last
 * label is lowercase or the whole host is uppercase, so a missing space after
 * a full stop ("great.See", "St.Augustine") keeps its words.
 */
function looksLikeAddress(match: string): boolean {
  if (/^(?:https?:\/\/|www\.)/i.test(match)) return true;
  const host = match.split("/")[0];
  const lastLabel = host.slice(host.lastIndexOf(".") + 1);
  return lastLabel === lastLabel.toLowerCase() || host === host.toUpperCase();
}

function hostOf(address: string): string | null {
  try {
    const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * A review can ask the reply to carry another business's address, and the
 * owner may skim the draft before posting it. Every email goes (no email is
 * set for a workspace), and every web address whose host is not the
 * workspace's own website. The owner still sees and edits what is left.
 */
export function removeForeignAddresses(text: string, ownWebsite: string | null | undefined): string {
  const ownHost = ownWebsite?.trim() ? hostOf(ownWebsite.trim()) : null;
  const removed = text
    .replace(EMAIL, "")
    .replace(ADDRESS, (address) =>
      !looksLikeAddress(address) || (ownHost && hostOf(address) === ownHost) ? address : "",
    );
  if (removed === text) return text;
  return removed
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,!?;:])/g, "$1")
    .trim();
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
