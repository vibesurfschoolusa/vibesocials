import { pictureFont } from "./font";

/** The picture's measures, and how large its words can be. */

export const WIDTH = 1080;
export const HEIGHT = 1350;
export const PADDING = 96;
export const TEXT_WIDTH = WIDTH - 2 * PADDING;
export const FOOT_HEIGHT = 144;
export const DETAIL_SIZE = 46;
export const DETAIL_LINE_HEIGHT = 1.34;
export const DETAIL_GAP = 48;
/** Letter spacing of the words, in em. */
export const WORDS_TRACKING = -0.02;
export const WORDS_LINE_HEIGHT = 1.1;

/** From the largest; words that don't fit at the last would be hard to read on a phone. */
const WORDS_SIZES = [150, 136, 124, 112, 100, 90, 80, 70, 60, 52];
const WORDS_MAX_HEIGHT = 620;
/** The words are drawn with an outline to look bold; it needs this much more room, in em. */
const OUTLINE_ROOM = 0.03;
const DETAIL_LINE = 62;

const NAME_SIZE = 40;
const NAME_MIN_SIZE = 22;

function widthAt(text: string, size: number, tracking: number): number {
  return (pictureFont.widthOf(text) + tracking * [...text].length) * size;
}

/**
 * The spaces at which the drawing library starts no new line, tried with every
 * pair of signs around one: before . , : ; ! ? / ) ] }, after an opening sign,
 * and between a quote mark and an opening sign (Unicode's line breaking rules).
 */
const JOINING_SPACE = /(?<=[([{¿¡„‚]) | (?=[.,:;!?/)\]}])|(?<=["'“”‘’«»‹›]) (?=[([{¿¡„‚])/g;

/** The words, those the library never parts as one. */
const wordsOf = (text: string) =>
  text.replace(JOINING_SPACE, "\u00a0").split(" ").map((word) => word.replace(/\u00a0/g, " "));

/** Lines the text takes at a size, filled word by word as the drawing library does. */
function linesAt(text: string, size: number, tracking: number, width: number): number {
  const gap = widthAt(" ", size, tracking);
  let lines = 1;
  let filled = 0;
  for (const word of wordsOf(text)) {
    const wordWidth = widthAt(word, size, tracking);
    if (filled > 0 && filled + gap + wordWidth > width) {
      lines += 1;
      filled = wordWidth;
    } else {
      filled += (filled > 0 ? gap : 0) + wordWidth;
    }
  }
  return lines;
}

const longestWord = (text: string, size: number, tracking: number) =>
  Math.max(...wordsOf(text).map((word) => widthAt(word, size, tracking)));

/** The largest size at which every word fits the width and the block fits the height; null when none does. */
export function wordsSize(words: string, detail: string): number | null {
  if (detail && longestWord(detail, DETAIL_SIZE, 0) > TEXT_WIDTH) return null;
  const detailHeight = detail ? DETAIL_GAP + linesAt(detail, DETAIL_SIZE, 0, TEXT_WIDTH) * DETAIL_LINE : 0;
  const room = Math.min(HEIGHT - PADDING - (PADDING - 8) - FOOT_HEIGHT - 40 - detailHeight, WORDS_MAX_HEIGHT);
  const fits = (size: number) => {
    const outline = size * OUTLINE_ROOM;
    return (
      longestWord(words, size, WORDS_TRACKING) + outline <= TEXT_WIDTH &&
      linesAt(words, size, WORDS_TRACKING, TEXT_WIDTH - outline) * size * WORDS_LINE_HEIGHT <= room
    );
  };
  return WORDS_SIZES.find(fits) ?? null;
}

/** A long name gets smaller, and below the smallest size it wraps. */
export function nameSize(name: string, room: number): number {
  let size = NAME_SIZE;
  while (size > NAME_MIN_SIZE && widthAt(name, size, 0) > room) size -= 2;
  return size;
}
