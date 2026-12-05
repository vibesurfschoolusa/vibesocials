import { afterEach, describe, expect, it, vi } from "vitest";

import {
  browserLanguage,
  KEEP_CAPTION_LANGUAGE_RULE,
  languageName,
  writtenLanguageRule,
} from "./aiLanguage";

afterEach(() => vi.unstubAllGlobals());

describe("languageName", () => {
  it("names the language of a browser tag", () => {
    expect(languageName("es-US")).toBe("Spanish");
    expect(languageName("es")).toBe("Spanish");
    expect(languageName("en-US")).toBe("English");
    expect(languageName("pt-BR")).toBe("Portuguese");
  });

  it("is null for nothing or a tag that is not a language", () => {
    expect(languageName(undefined)).toBeNull();
    expect(languageName("")).toBeNull();
    expect(languageName("not a tag")).toBeNull();
    expect(languageName("zz")).toBeNull();
  });
});

describe("browserLanguage", () => {
  it("reads navigator.language", () => {
    vi.stubGlobal("navigator", { language: "es-US" });
    expect(browserLanguage()).toBe("es-US");
  });

  it("is nothing without a browser", () => {
    vi.stubGlobal("navigator", undefined);
    expect(browserLanguage()).toBeUndefined();
  });
});

describe("writtenLanguageRule", () => {
  it("the business's own captions decide when there are any", () => {
    expect(writtenLanguageRule("caption", true, "en-US")).toBe(
      "Write the caption in the language of this business's own captions shown here. If they use more than one language, use the one most of them use.",
    );
  });

  it("otherwise the browser's language, by name", () => {
    expect(writtenLanguageRule("caption", false, "es-US")).toBe("Write the caption in Spanish.");
    expect(writtenLanguageRule("description", false, "es-MX")).toBe("Write the description in Spanish.");
  });

  it("an English browser gets English, and so does a request without a language", () => {
    expect(writtenLanguageRule("caption", false, "en-US")).toBe("Write the caption in English.");
    expect(writtenLanguageRule("description", false, undefined)).toBe("Write the description in English.");
  });
});

describe("KEEP_CAPTION_LANGUAGE_RULE", () => {
  it("keeps the caption's language", () => {
    expect(KEEP_CAPTION_LANGUAGE_RULE).toBe("Write it in the same language as this caption. Never translate it.");
  });
});
