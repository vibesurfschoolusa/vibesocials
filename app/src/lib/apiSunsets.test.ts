import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { OPERATOR_LINE_MAX } from "@/server/notifications/operatorNotice";

import { PINNED_VERSIONS, PINNED_VERSION_WARN_DAYS, pinnedVersionLines, pinnedVersionsTable } from "./apiSunsets";

/**
 * R118-AI: every pinned API version and model, with the day it ends, in one
 * list. The daily self-check reads it, OPERATING.md shows it, and each entry
 * is checked against the file that pins it, so the list can't drift from the
 * code without a test failing.
 */

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;
const endOf = (name: string): Date => {
  const entry = PINNED_VERSIONS.find((item) => item.what.startsWith(name));
  expect(entry?.ends, name).toBeTruthy();
  return new Date(`${entry!.ends}T00:00:00Z`);
};

describe("PINNED_VERSIONS", () => {
  it("lists the OpenAI models, LinkedIn, Meta Graph, X's v1.1 media upload and Node in CI", () => {
    const pinned = PINNED_VERSIONS.flatMap((item) => item.pinned);
    expect(pinned).toEqual(
      expect.arrayContaining(["gpt-4o-mini", "gpt-4o", "202610", "v26.0", "upload.twitter.com/1.1/media/upload.json", "node-version: 22"]),
    );
    expect(endOf("OpenAI").toISOString().slice(0, 10)).toBe("2027-01-14");
    expect(endOf("LinkedIn").toISOString().slice(0, 10)).toBe("2027-10-15");
    expect(endOf("Node.js").toISOString().slice(0, 10)).toBe("2027-04-30");
  });

  it("each pinned value is in the file the entry names (change the code, change the list)", () => {
    for (const item of PINNED_VERSIONS) {
      const source = readFileSync(join(REPO, item.file), "utf8");
      for (const value of item.pinned) expect(source, `${value} in ${item.file}`).toContain(value);
    }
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
  const openAiEnd = endOf("OpenAI");

  it("61 days before an end date: no line", () => {
    expect(pinnedVersionLines(new Date(openAiEnd.getTime() - 61 * DAY))).toEqual([]);
  });

  it("59 days before: one line naming it, the date, the file and what to change", () => {
    const lines = pinnedVersionLines(new Date(openAiEnd.getTime() - 59 * DAY));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("gpt-4o-mini");
    expect(lines[0]).toContain("2027-01-14");
    expect(lines[0]).toContain("in 59 days");
    expect(lines[0]).toContain("app/src/lib/llm.ts");
    expect(lines[0]).toContain("DEFAULT_OPENAI_MODELS");
  });

  it("the window is 60 days, counted in whole days up to the end date", () => {
    expect(PINNED_VERSION_WARN_DAYS).toBe(60);
    expect(pinnedVersionLines(new Date(openAiEnd.getTime() - 60 * DAY))).toHaveLength(1);
  });

  it("after the end date: the line says it has ended", () => {
    const lines = pinnedVersionLines(new Date(openAiEnd.getTime() + 3 * DAY));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("ended on 2027-01-14");
  });

  it("an entry with no announced date never makes a line", () => {
    const lines = pinnedVersionLines(new Date("2040-01-01T00:00:00Z"));
    expect(lines.length).toBe(PINNED_VERSIONS.filter((item) => item.ends !== null).length);
    expect(lines.join(" ")).not.toContain("v26.0");
  });

  it("each dated entry's line fits an operator notice line", () => {
    for (const item of PINNED_VERSIONS.filter((entry) => entry.ends !== null)) {
      const end = new Date(`${item.ends}T00:00:00Z`).getTime();
      for (const now of [end - 59 * DAY, end + 999 * DAY]) {
        for (const line of pinnedVersionLines(new Date(now))) expect(line.length, line).toBeLessThanOrEqual(OPERATOR_LINE_MAX);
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
