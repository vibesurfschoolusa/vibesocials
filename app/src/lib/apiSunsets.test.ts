import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OPERATOR_LINE_MAX } from "@/server/notifications/operatorNotice";

import {
  OPENAI_RETIRING_MODELS,
  PINNED_VERSIONS,
  PINNED_VERSION_WARN_DAYS,
  pinnedVersionLines,
  pinnedVersionsTable,
} from "./apiSunsets";
import { LINKEDIN_API_VERSION } from "./linkedinApi";
import { DEFAULT_OPENAI_MODELS, llmModelSetting } from "./llm";
import { META_GRAPH_VERSION } from "./metaGraph";

/**
 * R118-AI: every pinned API version and model, with the day it ends, in one
 * list. The daily self-check reads it, OPERATING.md shows it, and each entry
 * is checked against what the code pins, so the list can't drift from the
 * code without a test failing.
 */

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
/** The model the code falls back to, and the guard for a setting that still names a retiring one. */
const DEFAULT = "OpenAI's default";
const RETIRED = "OpenAI's gpt-4o";
const entryOf = (name: string) => {
  const entry = PINNED_VERSIONS.find((item) => item.what.startsWith(name));
  expect(entry, name).toBeTruthy();
  return entry!;
};
const endOf = (name: string): Date => {
  const entry = entryOf(name);
  expect(entry.ends, name).toBeTruthy();
  return new Date(`${entry.ends}T00:00:00Z`);
};

/** Production's AI setup: OpenAI with every model left to the defaults. */
function openAiDefaults() {
  vi.stubEnv("XAI_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "openai-key");
  vi.stubEnv("OPENAI_WRITING_MODEL", "");
  vi.stubEnv("OPENAI_TEXT_MODEL", "");
  vi.stubEnv("OPENAI_VISION_MODEL", "");
}

beforeEach(openAiDefaults);
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("PINNED_VERSIONS", () => {
  it("lists the OpenAI models, LinkedIn, Meta Graph, X's v1.1 media upload and Node in CI", () => {
    const pinned = PINNED_VERSIONS.flatMap((item) => item.pinned);
    expect(pinned).toEqual(
      expect.arrayContaining([
        "gpt-6.1-terra",
        "gpt-6-luna",
        "OPENAI_WRITING_MODEL",
        "OPENAI_TEXT_MODEL",
        "OPENAI_VISION_MODEL",
        "202610",
        "v26.0",
        "upload.twitter.com/1.1/media/upload.json",
        "node-version: 22",
      ]),
    );
    expect(entryOf(DEFAULT).ends).toBeNull();
    expect(endOf(RETIRED).toISOString().slice(0, 10)).toBe("2027-01-14");
    expect(endOf("LinkedIn").toISOString().slice(0, 10)).toBe("2027-10-15");
    expect(endOf("Node.js").toISOString().slice(0, 10)).toBe("2027-04-30");
  });

  // Fix round 1: the code's own constants, not a search of file text (the
  // model names also sit in llm.ts's comments, so a search could never fail).
  it("the default entry is exactly DEFAULT_OPENAI_MODELS, and none of them is one OpenAI retires", () => {
    expect([...entryOf(DEFAULT).pinned].sort()).toEqual([...new Set(Object.values(DEFAULT_OPENAI_MODELS))].sort());
    for (const model of entryOf(DEFAULT).pinned) expect(OPENAI_RETIRING_MODELS, model).not.toContain(model);
  });

  it("the retiring models' entry names the three settings that can still choose one", () => {
    expect(entryOf(RETIRED).pinned).toEqual([llmModelSetting("openai", "writing"), llmModelSetting("openai", "text"), llmModelSetting("openai", "vision")]);
    expect(entryOf(RETIRED).file).toBe(entryOf(DEFAULT).file);
  });

  it("the LinkedIn and Meta entries are the pinned constants", () => {
    expect(entryOf("LinkedIn").pinned).toEqual([LINKEDIN_API_VERSION]);
    expect(entryOf("Meta").pinned).toEqual([META_GRAPH_VERSION]);
  });

  it("X's and Node's pinned values are in the files the entries name", () => {
    for (const name of ["X media upload", "Node.js"]) {
      const item = entryOf(name);
      const source = readFileSync(join(REPO, item.file), "utf8");
      for (const value of item.pinned) expect(source, `${value} in ${item.file}`).toContain(value);
    }
  });

  it("OPENAI_RETIRING_MODELS: gpt-4o and gpt-4o-mini and their dated snapshots on OpenAI's list", () => {
    expect([...OPENAI_RETIRING_MODELS].sort()).toEqual(
      ["gpt-4o", "gpt-4o-2024-08-06", "gpt-4o-2024-11-20", "gpt-4o-mini", "gpt-4o-mini-2024-07-18"].sort(),
    );
  });

  it("each end date is a real day or null (none announced)", () => {
    for (const item of PINNED_VERSIONS) {
      if (item.ends === null) continue;
      expect(item.ends).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(new Date(`${item.ends}T00:00:00Z`).toISOString().slice(0, 10)).toBe(item.ends);
    }
  });
});

describe("pinnedVersionLines (the daily self-check's line)", () => {
  const openAiEnd = endOf(RETIRED);
  const at = (days: number) => new Date(openAiEnd.getTime() - days * DAY);

  it("with the defaults: no line, before or after gpt-4o's date", () => {
    expect(pinnedVersionLines(at(59))).toEqual([]);
    expect(pinnedVersionLines(at(-3))).toEqual([]);
  });

  describe("a Vercel setting that still names a retiring model", () => {
    beforeEach(() => {
      vi.stubEnv("OPENAI_TEXT_MODEL", "gpt-4o-mini");
    });

    it("61 days before its end date: no line", () => {
      expect(pinnedVersionLines(at(61))).toEqual([]);
    });

    it("59 days before: one line naming the model, its setting, the date and what to change", () => {
      const lines = pinnedVersionLines(at(59));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("gpt-4o-mini (OPENAI_TEXT_MODEL)");
      expect(lines[0]).not.toContain("unset");
      expect(lines[0]).not.toContain("OPENAI_VISION_MODEL");
      expect(lines[0]).toContain("2027-01-14");
      expect(lines[0]).toContain("in 59 days");
      expect(lines[0]).toContain("gpt-6-luna");
    });

    it("the window is 60 days, counted in whole days up to the end date", () => {
      expect(PINNED_VERSION_WARN_DAYS).toBe(60);
      expect(pinnedVersionLines(at(60))).toHaveLength(1);
    });

    it("after the end date: the line says it has ended", () => {
      const lines = pinnedVersionLines(at(-3));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("ended on 2027-01-14");
    });

    it("xAI is the provider: no line", () => {
      vi.stubEnv("XAI_API_KEY", "xai-key");
      expect(pinnedVersionLines(at(59))).toEqual([]);
      expect(pinnedVersionLines(at(-3))).toEqual([]);
    });

    it("no AI key at all: no line", () => {
      vi.stubEnv("OPENAI_API_KEY", "");
      expect(pinnedVersionLines(at(59))).toEqual([]);
    });

    it("both settings name a retiring model: one line naming both", () => {
      vi.stubEnv("OPENAI_VISION_MODEL", "gpt-4o");
      const lines = pinnedVersionLines(at(59));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("gpt-4o-mini (OPENAI_TEXT_MODEL) and gpt-4o (OPENAI_VISION_MODEL)");
    });

    it("all three settings name a retiring model: one line naming all three", () => {
      vi.stubEnv("OPENAI_WRITING_MODEL", "gpt-4o");
      vi.stubEnv("OPENAI_VISION_MODEL", "gpt-4o");
      const lines = pinnedVersionLines(at(59));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("OpenAI's gpt-4o (OPENAI_WRITING_MODEL), gpt-4o-mini (OPENAI_TEXT_MODEL) and gpt-4o (OPENAI_VISION_MODEL)");
    });
  });

  // 2026-12-27: the model that writes captions and replies has its own setting.
  it("only the writing setting names a retiring model: the line names it alone", () => {
    vi.stubEnv("OPENAI_WRITING_MODEL", "gpt-4o");
    const [line] = pinnedVersionLines(at(59));
    expect(line).toContain("OpenAI's gpt-4o (OPENAI_WRITING_MODEL): end date 2027-01-14");
    expect(line).not.toContain("OPENAI_TEXT_MODEL");
  });

  it("every setting names a current model: no line, before or after the date", () => {
    vi.stubEnv("OPENAI_WRITING_MODEL", "gpt-6-luna");
    vi.stubEnv("OPENAI_TEXT_MODEL", "gpt-6.1-terra");
    vi.stubEnv("OPENAI_VISION_MODEL", "gpt-6.1-terra");
    expect(pinnedVersionLines(at(59))).toEqual([]);
    expect(pinnedVersionLines(at(-3))).toEqual([]);
  });

  it("only the vision setting names a dated snapshot: the line names it, as set, and nothing else", () => {
    vi.stubEnv("OPENAI_VISION_MODEL", "gpt-4o-2024-11-20");
    const [line] = pinnedVersionLines(at(59));
    expect(line).toContain("gpt-4o-2024-11-20 (OPENAI_VISION_MODEL)");
    expect(line).not.toContain("OPENAI_TEXT_MODEL");
  });

  it("an entry with no announced date never makes a line", () => {
    vi.stubEnv("OPENAI_TEXT_MODEL", "gpt-4o-mini");
    const lines = pinnedVersionLines(new Date("2040-01-01T00:00:00Z"));
    expect(lines.length).toBe(PINNED_VERSIONS.filter((item) => item.ends !== null).length);
    expect(lines.join(" ")).not.toContain("v26.0");
  });

  it("each dated entry's line fits an operator notice line, with the longest OpenAI settings", () => {
    for (const [writing, text, vision] of [
      ["", "", ""],
      ["", "gpt-4o-mini-2024-07-18", "gpt-4o-2024-08-06"],
      ["", "gpt-4o-mini-2024-07-18", ""],
      ["gpt-4o-mini-2024-07-18", "gpt-4o-mini-2024-07-18", "gpt-4o-mini-2024-07-18"],
    ]) {
      vi.stubEnv("OPENAI_WRITING_MODEL", writing);
      vi.stubEnv("OPENAI_TEXT_MODEL", text);
      vi.stubEnv("OPENAI_VISION_MODEL", vision);
      for (const item of PINNED_VERSIONS.filter((entry) => entry.ends !== null)) {
        const end = new Date(`${item.ends}T00:00:00Z`).getTime();
        for (const now of [end - 59 * DAY, end + 999 * DAY]) {
          for (const line of pinnedVersionLines(new Date(now))) expect(line.length, line).toBeLessThanOrEqual(OPERATOR_LINE_MAX);
        }
      }
    }
  });
});

describe("docs/OPERATING.md, Pinned versions", () => {
  it("its table is the list's table, row for row", () => {
    const doc = readFileSync(join(REPO, "docs", "OPERATING.md"), "utf8");
    const start = doc.indexOf("\n## Pinned versions\n");
    expect(start, "docs/OPERATING.md has a Pinned versions section").toBeGreaterThanOrEqual(0);
    const next = doc.indexOf("\n## ", start + 1);
    const section = next === -1 ? doc.slice(start) : doc.slice(start, next);
    const table = section
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .join("\n");
    expect(table).toBe(pinnedVersionsTable());
  });
});
