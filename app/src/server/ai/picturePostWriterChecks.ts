import { flattenToOneLine } from "@/lib/captionVariety";
import { hasEveryLetter, plainLine } from "@/server/pictures/font";
import { canDrawPicture, type PictureLook } from "@/server/pictures/picturePost";

import { cleanFactsAnswer } from "./businessFactsWriter";

/**
 * What the code itself checks in the posts the AI wrote, before the second
 * reading: nobody looks at a picture post before it goes out.
 */

export const PICTURE_KINDS = ["question", "tip", "service"] as const;
export type PictureKind = (typeof PICTURE_KINDS)[number];

export const PICTURE_TEXT_LIMITS = { words: 70, detail: 110, caption: 220 } as const;

export interface WrittenPost {
  kind: PictureKind;
  words: string;
  detail: string;
  caption: string;
}

/** Far over every limit: a text is refused for its length, never cut. */
const READ_MAX = 2_000;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\p{Variation_Selector}\u200D\u20E3]/gu;
const SIGNS = /[\p{Sc}%#@]/u;
/** The codes a small business writes beside a price. TRY is left out: it is a word. */
const CURRENCY_CODE =
  /(?<!\p{L})(?:USD|EUR|GBP|CAD|AUD|NZD|CHF|JPY|CNY|INR|MXN|BRL|ARS|CLP|COP|ZAR|SEK|NOK|DKK|PLN|CZK|HUF|RON|BGN|RSD|UAH|RUB|KZT|ILS|AED|SAR|SGD|HKD|TWD|KRW|VND|THB|IDR|MYR|PHP)(?!\p{L})/u;
/** Currencies that have a short form instead of a sign, before or after the number. */
const besideNumber = (short: string, flags: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${short})\\.?\\s?\\p{N}|\\p{N}\\s?(?:${short})(?!\\p{L})`, flags);
const CURRENCY_SHORT = besideNumber("kr|zł|kč|lei|лв|руб|грн|RM|Fr|Rp|KSh|TSh|USh|Dhs?", "iu");
/** Only in these letters: BS 7671 is a standard, RS3 and 1250 GS are vehicles. */
const CURRENCY_EXACT = besideNumber("[Rr]s|Bs|Gs", "u");
/** The South African rand: "R450", and not the droid R2-D2. */
const RAND = /(?<![\p{L}\p{N}])R\.?\s?\p{Nd}+(?![\p{L}\p{N}]|-\p{L})/u;
/** No pounds: in the US they are a weight. */
const CURRENCY_WORD =
  /\p{N}[\s-]?(?:euros?|dollars?|dólares|rand|pesos?|reais|francs?|franken|kronor|kroner|kronen|zloty|złotych|korun|forint|rupees|rupiah|ringgit|baht|dirhams?|shillings|naira|yen|yuan|cents?)(?!\p{L})/iu;
/** An old opening time sends people to a closed door. */
const CLOCK_TIME =
  /(?<!\p{Nd})(?:\p{Nd}{1,2}:[0-5]\p{Nd}(?!\p{Nd})|(?:0?[1-9]|1[0-2])(?:[.,h ]?[0-5]\p{Nd})?\s?[ap](?:\.\s?)?m(?!\p{L}))|\p{Nd}\s?(?:uhr|o['’]clock)(?!\p{L})/iu;
const PRICES_AND_TIMES = [CURRENCY_CODE, CURRENCY_SHORT, CURRENCY_EXACT, RAND, CURRENCY_WORD, CLOCK_TIME];
const NUMBER = /\p{Nd}+(?:[.,:]\p{Nd}+)*|[\p{No}\p{Nl}]/gu;

export const isPictureKind = (value: unknown): value is PictureKind => PICTURE_KINDS.some((kind) => kind === value);

/** Whether the texts are there and no longer than a picture post may have. */
export function withinTextLimits({ words, detail, caption }: Pick<WrittenPost, "words" | "detail" | "caption">): boolean {
  return (
    words.length > 0 &&
    words.length <= PICTURE_TEXT_LIMITS.words &&
    detail.length <= PICTURE_TEXT_LIMITS.detail &&
    caption.length > 0 &&
    caption.length <= PICTURE_TEXT_LIMITS.caption
  );
}

/** Text as it is compared: without case, line breaks, quote marks of a prompt, and with plain quotes and dashes. */
function comparable(text: string): string {
  return plainLine(
    text
      .replace(/>/g, " ")
      .replace(/[‘’‚‛′]/g, "'")
      .replace(/[“”„‟″«»]/g, '"')
      .replace(/[‐-―−]/g, "-"),
  ).toLowerCase();
}

const numbersOf = (text: string) => text.match(NUMBER) ?? [];
const wordsOf = (text: string) => text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** One or two words are in almost any text. */
const SOURCE_MIN_WORDS = 3;
const LONGER_WORD = 4;
const REPEAT_SHARE = 0.7;

/**
 * Whether the words say what other words said: the same ones, or most of the
 * longer ones of both. One longer word tells nothing: "Can I bring my dog?"
 * and "What should I bring?" are two questions.
 */
export function isRepeat(words: string, other: string): boolean {
  const mine = wordsOf(words);
  const theirs = wordsOf(other);
  if (mine.join(" ") === theirs.join(" ")) return true;
  const [longer, known] = [mine, theirs].map((list) => new Set(list.filter((word) => word.length >= LONGER_WORD)));
  const most = Math.max(longer.size, known.size);
  return most > 1 && [...longer].filter((word) => known.has(word)).length >= most * REPEAT_SHARE;
}

type Drop = "form" | "letters" | "size" | "forbidden" | "source" | "tip" | "repeat";

export interface CheckedPosts {
  kept: WrittenPost[];
  /** How many were left out, by reason: for the log. */
  dropped: Partial<Record<Drop, number>>;
  /** Nothing is left, and most posts have letters that can't be drawn: it is the language, not the text. */
  isLanguage: boolean;
}

/** The one line a text is, or null for something that is no text. */
const lineOf = (value: unknown) => (typeof value === "string" ? flattenToOneLine(value, READ_MAX) : null);

export function checkPosts(
  posts: readonly unknown[],
  { text, earlierWords, regulated }: { text: string; earlierWords: readonly string[]; regulated: boolean },
): CheckedPosts {
  const source = comparable(text);
  const knownNumbers = new Set(numbersOf(text));
  const kept: WrittenPost[] = [];
  const dropped: CheckedPosts["dropped"] = {};
  let unread = 0;

  const reasonAgainst = (post: WrittenPost, restsOn: string): Drop | null => {
    if (!withinTextLimits(post)) return "form";
    // A picture that asks must answer.
    if (post.kind === "question" && !post.detail) return "form";
    if (!canDrawPicture(post)) return "size";
    const parts = [post.words, post.detail, post.caption].filter(Boolean);
    const forbidden = (part: string) =>
      SIGNS.test(part) ||
      PRICES_AND_TIMES.some((pattern) => pattern.test(part.normalize("NFC"))) ||
      // It keeps no line with a web address, an email address or a phone number.
      cleanFactsAnswer(part) === "";
    if (parts.some(forbidden)) return "forbidden";
    const numbers = parts.flatMap(numbersOf);
    if (post.kind === "tip") {
      if (regulated || restsOn || numbers.length > 0) return "tip";
    } else if (wordsOf(restsOn).length < SOURCE_MIN_WORDS || !source.includes(restsOn) || numbers.some((number) => !knownNumbers.has(number))) {
      return "source";
    }
    const said = [...earlierWords, ...kept.map(({ words }) => words)];
    return said.some((words) => isRepeat(post.words, words)) ? "repeat" : null;
  };
  const drop = (reason: Drop) => {
    dropped[reason] = (dropped[reason] ?? 0) + 1;
  };

  for (const entry of posts) {
    const answer = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const [words, detail, caption] = [lineOf(answer.words), lineOf(answer.detail), lineOf(answer.caption)];
    if (!isPictureKind(answer.kind) || words === null || detail === null || caption === null) {
      drop("form");
      continue;
    }
    const post: WrittenPost = {
      kind: answer.kind,
      words: plainLine(words.replace(EMOJI, "")),
      detail: plainLine(detail.replace(EMOJI, "")),
      caption,
    };
    if (!hasEveryLetter(post.words) || !hasEveryLetter(post.detail)) {
      unread += 1;
      drop("letters");
      continue;
    }
    const reason = reasonAgainst(post, comparable(lineOf(answer.source) ?? ""));
    if (reason) drop(reason);
    else kept.push(post);
  }
  return { kept, dropped, isLanguage: kept.length === 0 && unread > 0 && unread * 2 >= posts.length };
}

/**
 * The posts to use: the kinds take turns, and so do the two looks. `made` is
 * how many pictures the app ever made for the business, so each week goes on
 * where the last one stopped.
 */
export function takeTurns(posts: readonly WrittenPost[], made: number, wanted: number): (WrittenPost & { look: PictureLook })[] {
  const waiting = PICTURE_KINDS.map((kind) => posts.filter((post) => post.kind === kind));
  const chosen: (WrittenPost & { look: PictureLook })[] = [];
  let turn = made;
  while (chosen.length < wanted && waiting.some((ofKind) => ofKind.length > 0)) {
    const next = waiting[turn % PICTURE_KINDS.length].shift();
    if (next) chosen.push({ ...next, look: (made + chosen.length) % 2 === 0 ? "solid" : "light" });
    turn += 1;
  }
  return chosen;
}
