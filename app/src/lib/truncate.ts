/**
 * Grapheme-safe text truncation.
 *
 * Slicing a string by UTF-16 code unit (e.g. `String.prototype.substring`) can
 * cut through the middle of a user-perceived character — splitting an emoji's
 * surrogate pair, tearing a ZWJ sequence (`👨‍👩‍👧`) apart, or orphaning a
 * combining mark from its base letter. The broken half is then an invalid /
 * lone surrogate that platform APIs may reject or render as `�`.
 *
 * These helpers count and cut by EXTENDED GRAPHEME CLUSTER using the built-in
 * `Intl.Segmenter` (UAX #29), so a multi-code-unit grapheme is always kept
 * whole. No dependencies; synchronous.
 */

// A single shared, stateless segmenter. `.segment()` does not mutate it, so one
// instance is safe to reuse across calls (constructing one per call is wasteful).
// Locale is left as the runtime default: extended-grapheme-cluster boundaries
// are not locale-tailored, so the default is correct for every platform here.
const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

/** Split `text` into its extended grapheme clusters, in order. */
function toGraphemes(text: string): string[] {
  return Array.from(graphemeSegmenter.segment(text), (segment) => segment.segment);
}

/** The number of extended grapheme clusters in `text`. */
export function graphemeCount(text: string): number {
  return toGraphemes(text).length;
}

export interface TruncateOptions {
  /**
   * Suffix appended when (and only when) truncation actually occurs — e.g.
   * `"..."`. Room is reserved for it: the returned string, INCLUDING the
   * ellipsis, is guaranteed to be at most `maxGraphemes` graphemes. The
   * ellipsis is itself measured in graphemes, so a `"…"` (1 grapheme) reserves
   * less room than `"..."` (3).
   */
  ellipsis?: string;
}

/**
 * Truncate `text` to at most `maxGraphemes` user-perceived graphemes without
 * ever splitting one.
 *
 * - If `text` already fits (<= `maxGraphemes` graphemes) it is returned
 *   unchanged and no ellipsis is added.
 * - Otherwise the leading graphemes are kept. With `opts.ellipsis`, enough
 *   trailing graphemes are dropped that `result + ellipsis` still fits within
 *   `maxGraphemes` graphemes.
 * - `maxGraphemes` is clamped to a non-negative integer; `0` (or less) always
 *   yields `""`.
 * - Degenerate case — the ellipsis alone is >= `maxGraphemes` graphemes (so no
 *   content can fit): the ellipsis itself is returned, grapheme-truncated to
 *   `maxGraphemes` so the length guarantee still holds.
 *
 * The invariant `graphemeCount(result) <= maxGraphemes` holds in every case.
 */
export function truncateGraphemes(
  text: string,
  maxGraphemes: number,
  opts?: TruncateOptions,
): string {
  const max = Math.max(0, Math.floor(maxGraphemes));
  if (max === 0) {
    return "";
  }

  const graphemes = toGraphemes(text);
  if (graphemes.length <= max) {
    return text;
  }

  const ellipsis = opts?.ellipsis ?? "";
  if (ellipsis === "") {
    return graphemes.slice(0, max).join("");
  }

  const ellipsisGraphemes = toGraphemes(ellipsis);
  const budget = max - ellipsisGraphemes.length;
  if (budget <= 0) {
    // The ellipsis by itself fills (or overflows) the budget: return it, cut to
    // `max` graphemes so we never exceed the limit.
    return ellipsisGraphemes.slice(0, max).join("");
  }

  return graphemes.slice(0, budget).join("") + ellipsis;
}

/** How many code points `text` holds: a surrogate pair counts once. */
function codePointsIn(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if ((text.codePointAt(index) ?? 0) > 0xffff) index += 1;
    count += 1;
  }
  return count;
}

/**
 * R66: the leading whole graphemes of `text` that fit in `maxCodePoints` code
 * points, for input with no other size cap (a brand voice, a public sender's
 * note). A grapheme that would cross the bound is dropped whole, so one letter
 * with any number of combining marks can never exceed it, and no emoji is
 * split. Text that fits comes back unchanged.
 */
export function truncateGraphemesWithinCodePoints(text: string, maxCodePoints: number): string {
  const max = Math.max(0, Math.floor(maxCodePoints));
  if (codePointsIn(text) <= max) return text;

  let used = 0;
  let end = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const size = codePointsIn(segment);
    if (used + size > max) break;
    used += size;
    end += segment.length;
  }
  return text.slice(0, end);
}

const WHITESPACE = /^\s+$/u;
/** How far back a word end is looked for (R62 review low 1): a script without spaces is cut by graphemes. */
const WORD_LOOKBACK = 100;

/**
 * `truncateGraphemes` cut at the last whole word that fits (R62
 * platform-clients L1, Instagram): a word, so a #tag or @mention, is never
 * sent in part. Counted in graphemes, with room kept for the ellipsis as
 * `truncateGraphemes` keeps it. Text with no space in the 100 graphemes before
 * the limit keeps the plain grapheme cut. Text that fits comes back unchanged.
 */
export function truncateGraphemesAtWord(text: string, maxGraphemes: number, opts?: TruncateOptions): string {
  const max = Math.max(0, Math.floor(maxGraphemes));
  const graphemes = toGraphemes(text);
  if (graphemes.length <= max) return text;

  const ellipsis = opts?.ellipsis ?? "";
  const budget = max - toGraphemes(ellipsis).length;
  if (budget <= 0) return truncateGraphemes(text, max, opts);

  // The limit falls on a space: the cut already ends a word.
  let end = budget;
  if (!WHITESPACE.test(graphemes[budget])) {
    const stop = Math.max(0, budget - WORD_LOOKBACK);
    let space = budget - 1;
    while (space > stop && !WHITESPACE.test(graphemes[space])) space -= 1;
    if (space > 0 && WHITESPACE.test(graphemes[space])) end = space;
  }
  while (end > 0 && WHITESPACE.test(graphemes[end - 1])) end -= 1;
  // Only spaces before the limit: nothing whole to keep, so the plain cut.
  if (end === 0) return truncateGraphemes(text, max, opts);
  return graphemes.slice(0, end).join("") + ellipsis;
}

/**
 * `truncateGraphemesAtWord` counted in UTF-16 code units (R65, TikTok: "maximum
 * length is 2200 in UTF-16 runes"), the strict reading, so it is safe whether
 * TikTok means code units or code points. Whole graphemes are kept while they
 * fit, so no grapheme or surrogate pair is split, then the cut ends at the last
 * whole word, with the same 100-grapheme look-back. The ellipsis is counted in
 * units too. Text that fits comes back unchanged.
 */
export function truncateUtf16AtWord(text: string, maxUnits: number, opts?: TruncateOptions): string {
  const max = Math.max(0, Math.floor(maxUnits));
  if (text.length <= max) return text;

  const ellipsis = opts?.ellipsis ?? "";
  const budget = max - ellipsis.length;
  if (budget <= 0) return "";

  // R68 publishing-flow L1: only the graphemes that fit and the one after them
  // are needed (the look-back stays among those that fit), so the walk stops
  // there: a 4 MB alt text is cut in a few ms, not split whole first.
  const graphemes: string[] = [];
  let fit = 0;
  let used = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    graphemes.push(segment);
    if (!(used + segment.length <= budget)) break;
    used += segment.length;
    fit += 1;
  }

  // The next grapheme is a space: the cut already ends a word.
  let end = fit;
  if (!WHITESPACE.test(graphemes[fit])) {
    const stop = Math.max(0, fit - WORD_LOOKBACK);
    let space = fit - 1;
    while (space > stop && !WHITESPACE.test(graphemes[space])) space -= 1;
    if (space > 0 && WHITESPACE.test(graphemes[space])) end = space;
  }
  while (end > 0 && WHITESPACE.test(graphemes[end - 1])) end -= 1;
  // Only spaces before the limit: nothing whole to keep, so the plain unit cut.
  if (end === 0) end = fit;
  return graphemes.slice(0, end).join("") + ellipsis;
}

const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });

/**
 * Fit text into a title of at most `max` graphemes without cutting it
 * mid-sentence (2026-11-08, YouTube; shared with Pinterest since 2026-11-10): on
 * one line; whole if it fits; else the whole sentences that fit; else one
 * sentence cut at its last whole word, with "…". A single word longer than the
 * limit is cut where it must be, with "…".
 *
 * R88-P: `unit` "utf16" counts UTF-16 code units instead (YouTube's title, whose
 * docs don't say how they count): an emoji counts 2 or more, so the title fits
 * every way of counting, and whole graphemes are still kept.
 */
export function fitTitle(text: string, max: number, unit: "grapheme" | "utf16" = "grapheme"): string {
  const length = unit === "utf16" ? (part: string) => part.length : (part: string) => toGraphemes(part).length;
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (length(oneLine) <= max) return oneLine;

  let fitted = "";
  for (const { segment } of sentenceSegmenter.segment(oneLine)) {
    const next = fitted + segment;
    if (length(next.trim()) > max) break;
    fitted = next;
  }
  if (fitted.trim()) return fitted.trim();

  // Room is kept for the "…", one grapheme and one unit.
  const cut =
    unit === "utf16"
      ? leadingGraphemesWithin(oneLine, max - 1, (part) => part.length)
      : truncateGraphemes(oneLine, max, { ellipsis: "…" }).slice(0, -1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…";
}

/** The leading whole graphemes of `text` whose `size` adds up to at most `max`. */
function leadingGraphemesWithin(text: string, max: number, size: (grapheme: string) => number): string {
  let used = 0;
  let end = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const cost = size(segment);
    if (used + cost > max) break;
    used += cost;
    end += segment.length;
  }
  return text.slice(0, end);
}

/** What a cut needs to know about a link it keeps whole. */
export interface TextLink {
  /** Starts with http:// or https://. */
  hasScheme: boolean;
  /** The host starts with "www.". */
  hasWww: boolean;
  /** Has a path, query or fragment after the host. */
  hasPath: boolean;
  /** The host's last label, lower case ("com"). */
  tld: string;
}

/** One piece a cut may not split: a grapheme, or a whole link. */
export interface TextUnit {
  text: string;
  link: TextLink | null;
}

// A link: an optional http(s) scheme, a host of dotted labels ending in letters,
// then an optional path. Narrow on purpose: only ASCII, no brackets or quotes,
// so a cut never takes more than a platform would read as the link. It may not
// follow a word character, "@" (an email address), ".", "-" or "/".
const LINK =
  /(?<![\w@.\-/])(?:https?:\/\/)?(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+)?(?:[/?#][A-Za-z0-9\-._~:/?#@!$&*+,;=%]*)?/gi;
// Punctuation that ends a sentence is not part of the link before it: a link
// keeps only up to its last letter, digit or one of = _ # / - + &.
const LINK_KEEPS = /[A-Za-z0-9=_#/\-+&]/;

/**
 * `link` without its trailing punctuation. R47 pages-a L5: a backward walk to
 * the last kept character, linear in the link. The pattern it replaces
 * (/[^A-Za-z0-9=_#/\-+&]+$/) rescanned to the end from each stripped character,
 * so a long run of them before one kept character cost seconds.
 */
export function trimLinkTrailing(link: string): string {
  let end = link.length;
  while (end > 0 && !LINK_KEEPS.test(link[end - 1])) end -= 1;
  return link.slice(0, end);
}

function linkOf(text: string): TextLink {
  const hasScheme = /^https?:\/\//i.test(text);
  const rest = hasScheme ? text.replace(/^https?:\/\//i, "") : text;
  const host = rest.split(/[/?#:]/, 1)[0];
  return {
    hasScheme,
    hasWww: /^www\./i.test(host),
    hasPath: rest.length > host.length,
    tld: host.slice(host.lastIndexOf(".") + 1).toLowerCase(),
  };
}

export interface TextUnitsOptions {
  /**
   * R68 platform-clients L2: a link ends at the next grapheme boundary, so the
   * marks after its last letter ("vibesurf.com/1" + a keycap's U+FE0F U+20E3, or
   * "cafe" + U+0301) go with it, and the pieces' grapheme counts add up to the
   * text's. LinkedIn's cut asks for this, so it counts as its grapheme counter
   * does. X's count does not: twitter-text weighs those marks apart from the link.
   */
  wholeGraphemes?: boolean;
}

/**
 * Split `text` into the pieces a cut may not split (fix round 1, M4/M5):
 * extended grapheme clusters, and links (`https://…`, `www.example.com`,
 * `example.com/path`) as one piece each. Joined back, the pieces are `text`.
 */
export function textUnits(text: string, opts?: TextUnitsOptions): TextUnit[] {
  const units: TextUnit[] = [];
  let at = 0;
  const pushGraphemes = (part: string) => {
    for (const grapheme of toGraphemes(part)) units.push({ text: grapheme, link: null });
  };
  // One segmentation of the whole text, made only when a link needs it.
  let segments: Intl.Segments | null = null;
  for (const match of text.matchAll(LINK)) {
    let link = trimLinkTrailing(match[0]);
    // A match trimmed down to a bare "a.b" with no letters left is not a link.
    if (!/\.[A-Za-z]{2,}/.test(link)) continue;
    let end = match.index + link.length;
    if (opts?.wholeGraphemes && end < text.length) {
      segments ??= graphemeSegmenter.segment(text);
      const last = segments.containing(end - 1);
      if (last) end = last.index + last.segment.length;
      link = text.slice(match.index, end);
    }
    pushGraphemes(text.slice(at, match.index));
    units.push({ text: link, link: linkOf(link) });
    at = end;
  }
  pushGraphemes(text.slice(at));
  return units;
}

/**
 * Cut `text` to at most `max` by a platform's own measure (`weigh`, per piece),
 * never splitting a grapheme or a link: the pieces are kept in order while they
 * fit with `ellipsis`, and a piece that does not fit ends the text. Text that
 * already fits comes back unchanged.
 */
export function truncateUnits(
  text: string,
  max: number,
  weigh: (unit: TextUnit) => number,
  ellipsis = "",
): string {
  return cutUnits(text, max, weigh, ellipsis, false);
}

/**
 * `truncateUnits` cut at the last whole word that fits (R63 platform-clients
 * L1, LinkedIn), so a #tag or @mention is never sent in part; a link is still
 * one piece and goes with its word. As `truncateGraphemesAtWord`, a text with
 * no space in the 100 graphemes before the cut keeps the plain cut.
 */
export function truncateUnitsAtWord(
  text: string,
  max: number,
  weigh: (unit: TextUnit) => number,
  ellipsis = "",
): string {
  return cutUnits(text, max, weigh, ellipsis, true);
}

const isSpaceUnit = (unit: TextUnit) => unit.link === null && WHITESPACE.test(unit.text);

function cutUnits(
  text: string,
  max: number,
  weigh: (unit: TextUnit) => number,
  ellipsis: string,
  atWord: boolean,
  wholeGraphemes = false,
): string {
  const split = (value: string) => textUnits(value, { wholeGraphemes });
  const measure = (value: string) => split(value).reduce((sum, unit) => sum + weigh(unit), 0);
  const units = split(text);
  if (units.reduce((sum, unit) => sum + weigh(unit), 0) <= max) return text;

  const kept: TextUnit[] = [];
  let used = 0;
  const budget = max - measure(ellipsis);
  for (const unit of units) {
    const weight = weigh(unit);
    if (used + weight > budget) break;
    kept.push(unit);
    used += weight;
  }
  if (atWord && kept.length < units.length) {
    let end = kept.length;
    // The next piece is a space: the cut already ends a word.
    if (!isSpaceUnit(units[end])) {
      let back = 0;
      for (let i = end - 1; i >= 0 && back < WORD_LOOKBACK; i -= 1) {
        if (isSpaceUnit(units[i])) {
          end = i;
          break;
        }
        back += graphemeCount(units[i].text);
      }
    }
    while (end > 0 && isSpaceUnit(units[end - 1])) end -= 1;
    // Only spaces before the cut: nothing whole to keep, so the plain cut.
    if (end > 0) kept.length = end;
  }
  // The ellipsis can join the piece before it (a link that grows), so the
  // joined result is measured again and shortened until it fits.
  let result = kept.map((unit) => unit.text).join("") + ellipsis;
  while (kept.length > 0 && measure(result) > max) {
    kept.pop();
    result = kept.map((unit) => unit.text).join("") + ellipsis;
  }
  return measure(result) <= max ? result : "";
}

// A link weighs its graphemes, and every other piece is one grapheme.
const graphemeWeight = (unit: TextUnit) => (unit.link ? graphemeCount(unit.text) : 1);

/**
 * `truncateGraphemes` that never cuts inside a link: a link that does not fit
 * goes whole (review fix, LinkedIn). Text that fits comes back unchanged.
 */
export function truncateKeepingLinks(text: string, maxGraphemes: number, ellipsis = ""): string {
  return cutUnits(text, maxGraphemes, graphemeWeight, ellipsis, false, true);
}

/** `truncateKeepingLinks` cut at the last whole word (R63 platform-clients L1, LinkedIn). */
export function truncateKeepingLinksAtWord(text: string, maxGraphemes: number, ellipsis = ""): string {
  return cutUnits(text, maxGraphemes, graphemeWeight, ellipsis, true, true);
}
