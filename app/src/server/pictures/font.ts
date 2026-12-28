import { GEIST_REGULAR_BASE64 } from "./geistFont";

/**
 * What the drawing needs to know about its font: which letters it has and how
 * wide they are. A letter the font lacks must never reach next/og, which would
 * fetch a font for it from outside.
 */

interface Font {
  /** For the drawing library. */
  bytes: Buffer;
  hasLetter: (letter: string) => boolean;
  /** The text's width at size 1. */
  widthOf: (text: string) => number;
}

/** Reads the parts of a TrueType file named below (https://learn.microsoft.com/typography/opentype/spec/otff). */
function readFont(bytes: Buffer): Font {
  const tables = new Map<string, number>();
  for (let index = 0; index < bytes.readUInt16BE(4); index += 1) {
    const at = 12 + index * 16;
    const tag = bytes.toString("latin1", at, at + 4);
    tables.set(tag, bytes.readUInt32BE(at + 8));
    // The adjustments between pairs of letters, hidden under a name nobody reads: the drawing
    // library measures words without them and draws with them, which leaves uneven gaps.
    if (tag === "GPOS" || tag === "kern") bytes.write("xxxx", at, "latin1");
  }
  const table = (tag: string): number => {
    const at = tables.get(tag);
    if (at === undefined) throw new Error(`The font has no ${tag} table`);
    return at;
  };

  const unitsPerEm = bytes.readUInt16BE(table("head") + 18);
  const widthCount = bytes.readUInt16BE(table("hhea") + 34);
  const widths = table("hmtx");
  const glyphs = readGlyphs(bytes, table("cmap"));
  const glyphWidth = (glyph: number) => bytes.readUInt16BE(widths + Math.min(glyph, widthCount - 1) * 4) / unitsPerEm;
  return {
    bytes,
    hasLetter: (letter) => glyphs.has(letter.codePointAt(0) ?? 0),
    widthOf: (text) => [...text].reduce((width, letter) => width + glyphWidth(glyphs.get(letter.codePointAt(0) ?? 0) ?? 0), 0),
  };
}

/** Each character's glyph, from the character map's format 4 parts. */
function readGlyphs(bytes: Buffer, cmap: number): Map<number, number> {
  const glyphs = new Map<number, number>();
  for (let index = 0; index < bytes.readUInt16BE(cmap + 2); index += 1) {
    const part = cmap + bytes.readUInt32BE(cmap + 4 + index * 8 + 4);
    if (bytes.readUInt16BE(part) !== 4) continue;
    const size = bytes.readUInt16BE(part + 6); // twice the number of ranges
    const ends = part + 14;
    const starts = ends + size + 2;
    const deltas = starts + size;
    const offsets = deltas + size;
    for (let range = 0; range < size; range += 2) {
      const first = bytes.readUInt16BE(starts + range);
      const last = bytes.readUInt16BE(ends + range);
      const delta = bytes.readUInt16BE(deltas + range);
      const offset = bytes.readUInt16BE(offsets + range);
      for (let code = first; code <= last && code !== 0xffff; code += 1) {
        const glyph = offset === 0 ? code : bytes.readUInt16BE(offsets + range + offset + (code - first) * 2);
        const moved = (glyph + delta) & 0xffff;
        if (glyph !== 0 && moved !== 0) glyphs.set(code, moved);
      }
    }
  }
  return glyphs;
}

export const pictureFont = readFont(Buffer.from(GEIST_REGULAR_BASE64, "base64"));

/** One line with plain spaces and hyphens: the font lacks the special ones. */
export function plainLine(text: string): string {
  return text.normalize("NFC").replace(/\u2011/g, "-").replace(/\s+/g, " ").trim();
}

/** Whether the picture can show every character of the text. */
export function hasEveryLetter(text: string): boolean {
  return [...plainLine(text)].every(pictureFont.hasLetter);
}
