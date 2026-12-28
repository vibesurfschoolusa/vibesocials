import { truncateUtf16AtWord } from "@/lib/truncate";
import type { WebsiteAddress } from "@/lib/websiteAddress";

import { choosePages, sameSite } from "./choosePages";
import { pageText } from "./pageText";
import { readPage as readRealPage, type PageRead } from "./readPage";

/**
 * A business's own website as the AI gets it ("Read my website"): its home
 * page and up to five more pages, as lines of text. Nothing is kept or logged.
 */

/** Everything together; the AI's answer has to fit the same request after it. */
const TOTAL_MS = 18_000;
/** The home page's part, so a slow one leaves time for the others. */
const HOME_MS = 10_000;
const PAGE_MAX_CHARACTERS = 8_000;
const TOTAL_MAX_CHARACTERS = 24_000;
/** Less than this is a page drawn by scripts, or a "coming soon". */
const TOTAL_MIN_CHARACTERS = 200;

export interface WebsitePage {
  address: string;
  /** Its title and description first, one line each. */
  text: string;
}

export type WebsiteRead =
  | { ok: true; host: string; pages: WebsitePage[] }
  | { ok: false; reason: "unreachable" | "refused" | "empty" };

interface Deps {
  readPage?: (url: URL, options: { signal: AbortSignal }) => Promise<PageRead>;
  totalMs?: number;
  homeMs?: number;
}

export async function readWebsite(
  address: Extract<WebsiteAddress, { ok: true }>,
  { readPage = readRealPage, totalMs = TOTAL_MS, homeMs = HOME_MS }: Deps = {},
): Promise<WebsiteRead> {
  const signal = AbortSignal.timeout(totalMs);
  const homeSignal = AbortSignal.any([signal, AbortSignal.timeout(homeMs)]);
  const homeUrl = new URL(address.url);
  let home = await readPage(homeUrl, { signal: homeSignal });
  if (!home.ok && home.reason === "unreachable" && !address.schemeTyped) {
    // https was our guess, and a few old sites answer only http.
    const plain = new URL(homeUrl);
    plain.protocol = "http:";
    home = await readPage(plain, { signal: homeSignal });
  }
  if (!home.ok) return { ok: false, reason: home.reason === "refused" ? "refused" : "unreachable" };

  const site = home.url;
  const first = pageText(home.html);
  const answers = await Promise.all(choosePages(site, first.links).map((url) => readPage(url, { signal })));
  // A link that ends on a booking or map site would add another company's words.
  const others = answers.flatMap((answer) => (answer.ok && sameSite(answer.url, site) ? [answer] : []));

  const seen = new Set<string>();
  let room = TOTAL_MAX_CHARACTERS;
  const pages: WebsitePage[] = [];
  const keep = (url: URL, page: ReturnType<typeof pageText>, max: number) => {
    const lines = [page.title, page.description, ...page.text.split("\n"), ...page.structured.split("\n")];
    const text = newLines(lines, seen, Math.min(PAGE_MAX_CHARACTERS, max));
    if (!text) return;
    room -= text.length;
    pages.push({ address: url.href, text });
  };
  keep(site, first, room);
  // Each page's even share of what is left, so long first pages don't use up the last ones' room.
  others.forEach(({ url, html }, index) => keep(url, pageText(html), Math.floor(room / (others.length - index))));

  if (TOTAL_MAX_CHARACTERS - room < TOTAL_MIN_CHARACTERS) return { ok: false, reason: "empty" };
  return { ok: true, host: address.host, pages };
}

/** Up to this length a line can be about the one above it: "Sunday", then "Closed". */
const SHORT_LINE = 40;

/**
 * The lines not read before (menus and footers repeat), while they fit `max`;
 * the one that doesn't is cut at a word. A short line counts as read only under
 * the same line, and stays under a new one: "Closed" is news on another day.
 */
function newLines(lines: readonly string[], seen: Set<string>, max: number): string {
  let text = "";
  let above = "";
  let aboveIsNew = false;
  for (const line of lines) {
    if (!line || line === above) continue;
    const short = line.length <= SHORT_LINE;
    const key = short ? `${above}\n${line}` : line;
    const isNew = !seen.has(key);
    const keep = isNew || (short && aboveIsNew);
    above = line;
    aboveIsNew = isNew;
    if (!keep) continue;
    seen.add(key);
    const start = text ? `${text}\n` : "";
    const room = max - start.length;
    if (room <= 0) break;
    text = start + truncateUtf16AtWord(line, room);
    if (line.length > room) break;
  }
  return text.trimEnd();
}
