import { truncateUtf16AtWord } from "@/lib/truncate";

/**
 * The words of a web page, for the AI to read ("Read my website"). A scanner
 * that walks the page once, not patterns that can backtrack: the page is
 * whatever a stranger's server sent, up to 3 MB
 * (lib/linearText.guard.test.ts). Pure.
 */

export interface PageLink {
  href: string;
  label: string;
}

export interface PageText {
  title: string;
  description: string;
  /** The page's JSON-LD, where many sites keep their hours and questions. */
  structured: string;
  /** One line per block of the page. */
  text: string;
  links: PageLink[];
}

const STRUCTURED_MAX_LENGTH = 4_000;
/** A page can hold a quarter of a million links, and choosePages parses each. Enough to reach a big menu's footer. */
const LINKS_MAX = 1_000;
const LABEL_MAX_LENGTH = 200;

/** Elements whose content is not words a visitor reads. */
const DROPPED = new Set(["script", "style", "noscript", "template", "svg", "iframe"]);
/** Tags that start a new line. Table cells and <dd> don't: a day and its hours belong on one line. */
const BLOCKS = new Set(
  ("address article aside blockquote body br button caption details dialog div dl dt fieldset figcaption figure footer " +
    "form h1 h2 h3 h4 h5 h6 head header hr html legend li main menu nav ol option p pre search section select summary " +
    "table tbody tfoot thead title tr ul").split(" "),
);
const SPACED = new Set(["dd", "td", "th"]);

/** Latin-1's letters and signs by name, in code order from 160: every Spanish, French, German and Portuguese letter. */
const LATIN1_NAMES = (
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro " +
  "para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil " +
  "Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave " +
  "Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml " +
  "igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute " +
  "thorn yuml"
).split(" ");
const NAMED_ENTITIES = new Map<string, string>([
  ...LATIN1_NAMES.map((name, index): [string, string] => [name, String.fromCharCode(160 + index)]),
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["OElig", "Œ"],
  ["oelig", "œ"],
  ["Yuml", "Ÿ"],
  ["euro", "€"],
  ["hellip", "…"],
  ["ndash", "–"],
  ["mdash", "—"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["sbquo", "‚"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["bdquo", "„"],
  ["lsaquo", "‹"],
  ["rsaquo", "›"],
  ["bull", "•"],
  ["trade", "™"],
  ["ensp", " "],
  ["emsp", " "],
  ["thinsp", " "],
]);

const ENTITY = /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z][a-z0-9]{1,30}));/gi;
/** Characters that show nothing: soft hyphens, zero-width spaces and marks, control characters. */
const INVISIBLE = /[\u00AD\u200B\u2060\uFEFF\u0000-\u0008\u000E-\u001F\u007F-\u009F]/g;

function codePointText(code: number): string {
  // Old sites write Windows' own numbers (&#146; for an apostrophe), as browsers know.
  if (code >= 0x80 && code <= 0x9f) return new TextDecoder("windows-1252").decode(new Uint8Array([code]));
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "";
  return String.fromCodePoint(code);
}

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY, (whole, hex?: string, decimal?: string, name?: string) => {
    if (hex) return codePointText(parseInt(hex, 16));
    if (decimal) return codePointText(Number(decimal));
    return NAMED_ENTITIES.get(name ?? "") ?? whole;
  });
}

/** One line: spaces and line breaks collapsed. */
function collapse(text: string): string {
  return text.replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
}

const NAME_START = /[a-z]/i;
const SPACE = /\s/;

interface Tag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attributes: Map<string, string>;
  /** The index after the tag's ">". */
  end: number;
}

/** The tag whose "<" is at `start`; null when the page ends inside it. */
function readTag(html: string, start: number): Tag | null {
  const closing = html[start + 1] === "/";
  let at = start + (closing ? 2 : 1);
  const nameStart = at;
  while (at < html.length && !SPACE.test(html[at]) && html[at] !== ">" && html[at] !== "/") at += 1;
  const name = html.slice(nameStart, at).toLowerCase();
  const attributes = new Map<string, string>();
  let selfClosing = false;

  while (at < html.length) {
    const ch = html[at];
    if (ch === ">") return { name, closing, selfClosing, attributes, end: at + 1 };
    if (SPACE.test(ch) || ch === "/") {
      selfClosing = ch === "/" || (selfClosing && SPACE.test(ch));
      at += 1;
      continue;
    }
    selfClosing = false;
    const keyStart = at;
    // A leading "=" is part of a (broken) name, so the walk always moves on.
    at += 1;
    while (at < html.length && !SPACE.test(html[at]) && html[at] !== "=" && html[at] !== ">" && html[at] !== "/") at += 1;
    const key = html.slice(keyStart, at).toLowerCase();
    while (at < html.length && SPACE.test(html[at])) at += 1;
    let value = "";
    if (html[at] === "=") {
      at += 1;
      while (at < html.length && SPACE.test(html[at])) at += 1;
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, at + 1);
        if (close === -1) return null;
        value = html.slice(at + 1, close);
        at = close + 1;
      } else {
        const valueStart = at;
        while (at < html.length && !SPACE.test(html[at]) && html[at] !== ">") at += 1;
        value = html.slice(valueStart, at);
      }
    }
    if (!attributes.has(key)) attributes.set(key, decodeEntities(value));
  }
  return null;
}

/** Where the content from `from` ends, and where the page goes on after its closing tag. */
function contentEnd(html: string, name: string, from: number): { end: number; next: number } {
  const close = new RegExp(`</${name}(?=[\\s/>])`, "gi");
  close.lastIndex = from;
  const found = close.exec(html);
  if (!found) return { end: html.length, next: html.length };
  const after = html.indexOf(">", found.index);
  return { end: found.index, next: after === -1 ? html.length : after + 1 };
}

/** JSON-LD on one line, its \u escapes written out; as it stands when it doesn't parse. */
function structuredText(source: string): string {
  try {
    return collapse(JSON.stringify(JSON.parse(source)));
  } catch {
    return collapse(source);
  }
}

export function pageText(html: string): PageText {
  /** null is a new line, which only a block tag makes: a line break in the source is a space. */
  const parts: (string | null)[] = [];
  const structured: string[] = [];
  const links: PageLink[] = [];
  let title = "";
  let description = "";
  let socialDescription = "";
  let link: { href: string; named: string; parts: string[] } | null = null;

  const add = (text: string) => {
    parts.push(text);
    link?.parts.push(text);
  };
  const closeLink = () => {
    if (link) {
      const label = collapse(link.parts.join("")) || collapse(link.named);
      links.push({ href: link.href, label: truncateUtf16AtWord(label, LABEL_MAX_LENGTH) });
    }
    link = null;
  };

  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open === -1) {
      add(decodeEntities(html.slice(at)));
      break;
    }
    if (open > at) add(decodeEntities(html.slice(at, open)));

    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close === -1) break;
      at = close + 3;
      continue;
    }
    const next = html[open + 1] ?? "";
    if (next === "!" || next === "?") {
      const close = html.indexOf(">", open);
      if (close === -1) break;
      at = close + 1;
      continue;
    }
    if (!NAME_START.test(next === "/" ? (html[open + 2] ?? "") : next)) {
      add("<");
      at = open + 1;
      continue;
    }

    const tag = readTag(html, open);
    if (!tag) break;
    at = tag.end;
    if (BLOCKS.has(tag.name)) {
      parts.push(null);
      link?.parts.push(" ");
    } else if (SPACED.has(tag.name)) add(" ");
    if (tag.name === "a") closeLink();
    if (tag.closing) continue;

    if (DROPPED.has(tag.name)) {
      if (tag.name === "svg" && tag.selfClosing) continue;
      const { end, next: after } = contentEnd(html, tag.name, at);
      if (tag.name === "script" && /^application\/ld\+json/i.test((tag.attributes.get("type") ?? "").trim())) {
        structured.push(structuredText(html.slice(at, end)));
      }
      at = after;
    } else if (tag.name === "title") {
      const { end, next: after } = contentEnd(html, "title", at);
      title ||= collapse(decodeEntities(html.slice(at, end)));
      at = after;
    } else if (tag.name === "meta") {
      const content = collapse(tag.attributes.get("content") ?? "");
      if (tag.attributes.get("name")?.toLowerCase() === "description") description ||= content;
      else if (tag.attributes.get("property")?.toLowerCase() === "og:description") socialDescription ||= content;
    } else if (tag.name === "a" && tag.attributes.has("href") && links.length < LINKS_MAX) {
      link = {
        href: tag.attributes.get("href") ?? "",
        named: tag.attributes.get("aria-label") ?? tag.attributes.get("title") ?? "",
        parts: [],
      };
    }
  }
  closeLink();

  return {
    title,
    description: description || socialDescription,
    structured: truncateUtf16AtWord(structured.filter(Boolean).join("\n"), STRUCTURED_MAX_LENGTH),
    text: linesOf(parts),
    links,
  };
}

/** The words as lines, without empty ones. A line that repeats stays: "Closed" is said of more than one day. */
function linesOf(parts: readonly (string | null)[]): string {
  const lines: string[] = [];
  let line: string[] = [];
  const end = () => {
    const text = collapse(line.join(""));
    if (text) lines.push(text);
    line = [];
  };
  for (const part of parts) {
    if (part === null) end();
    else line.push(part);
  }
  end();
  return lines.join("\n");
}
