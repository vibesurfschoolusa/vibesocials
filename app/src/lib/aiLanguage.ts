/**
 * R96-L: the language the AI writes in. Many customers run their business in
 * Spanish, and the AI used to write English unless a request named another
 * language, which no page did. The one rule: the business's own captions
 * decide when there are any; otherwise the language of the person's browser
 * (each page sends navigator.language as `language`); English only when
 * neither is known. Rewrites (Improve, Adapt) keep the caption's language, and
 * a review reply answers in the review's language.
 */

/**
 * The English name of a browser language tag's language, "es-US" -> "Spanish",
 * or null for anything that is not a known language tag.
 */
export function languageName(tag: string | null | undefined): string | null {
  if (typeof tag !== "string" || !tag.trim()) return null;
  try {
    const { language } = new Intl.Locale(tag.trim());
    const name = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" }).of(language);
    return name && name !== language ? name : null;
  } catch {
    return null;
  }
}

/** The browser's language tag (navigator.language), or nothing outside a browser. */
export function browserLanguage(): string | undefined {
  try {
    const tag = globalThis.navigator?.language;
    return typeof tag === "string" && tag ? tag : undefined;
  } catch {
    return undefined;
  }
}

/** The line for a new caption or photo description. */
export function writtenLanguageRule(
  what: "caption" | "description",
  hasOwnCaptions: boolean,
  browserTag: string | undefined,
): string {
  if (hasOwnCaptions) {
    return `Write the ${what} in the language of this business's own captions shown here. If they use more than one language, use the one most of them use.`;
  }
  return `Write the ${what} in ${languageName(browserTag) ?? "English"}.`;
}

/** Improve and Adapt: a rewrite keeps the caption's own language. */
export const KEEP_CAPTION_LANGUAGE_RULE =
  "Write it in the same language as this caption. Never translate it.";
