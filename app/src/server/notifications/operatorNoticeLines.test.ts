import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R107-L: notifyOperator cuts each line (and the subject) at OPERATOR_LINE_MAX
 * characters (scrubOperatorLine), so a longer line loses its end, often the
 * part that says what to do. Every line every notice kind is built with must
 * fit, at its largest: the builders with their largest inputs, the daily
 * self-check's lines with large counts, and the lines written inline at each
 * call site (a 25-character placeholder stands for each interpolated value).
 */

const db = vi.hoisted(() => ({
  aggregate: vi.fn(),
  count: vi.fn(),
  resultGroupBy: vi.fn(),
  connectionGroupBy: vi.fn(),
  connectionFindMany: vi.fn(),
  rateFindMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: { aggregate: db.aggregate, count: db.count },
    postJobResult: { groupBy: db.resultGroupBy },
    socialConnection: { groupBy: db.connectionGroupBy, findMany: db.connectionFindMany },
    rateLimitEntry: { findMany: db.rateFindMany },
  },
}));

import { selfCheckLines } from "@/server/jobs/selfCheck";
import { storageHighNotice, storageUnmeasuredNotice } from "@/server/usage/storageCeiling";

import { OPERATOR_LINE_MAX, aiModelRefused, aiProviderNotice, platformCredentialsNotice } from "./operatorNotice";

const NOW = new Date("2026-12-07T07:35:00Z");
const BIG = 99_999;

function expectEachFits(lines: readonly string[], what: string) {
  for (const line of lines) {
    expect(line.length, `${what}: ${line}`).toBeLessThanOrEqual(OPERATOR_LINE_MAX);
  }
}

describe("every operator notice line fits OPERATOR_LINE_MAX", () => {
  it("storage-high, at its largest numbers", () => {
    const [subject, lines] = storageHighNotice({
      storedBytes: 999_999_999_999_999,
      limitBytes: 1_000_000_000_000_000,
      measuredAt: NOW,
    });
    expectEachFits([subject, ...lines], "storage-high");
  });

  it("storage-unmeasured, with and without a last measurement", () => {
    for (const last of [NOW, null]) {
      const [subject, lines] = storageUnmeasuredNotice(last);
      expectEachFits([subject, ...lines], "storage-unmeasured");
    }
  });

  it("ai-provider, for the longest route and provider", () => {
    const [subject, lines] = aiProviderNotice("/api/posts/auto-caption (alt text)", "SpaceXAI", 403);
    expectEachFits([subject, ...lines], "ai-provider");
  });

  it("ai-provider, for a model the provider does not know (R115-C), the longest setting and a long model name", () => {
    const [subject, lines] = aiProviderNotice("/api/posts/auto-caption (alt text)", "SpaceXAI", 404, {
      setting: "OPENAI_VISION_MODEL",
      value: "m".repeat(200),
    });
    expectEachFits([subject, ...lines], "ai-provider");
  });

  // R118-AI: the same notice comes when the model refuses a request setting
  // (OpenAI's unsupported_parameter / unsupported_value), so it names that cause too.
  it("ai-provider, for a model: names the model, the setting, and a request setting the model may not take", () => {
    const [, lines] = aiProviderNotice("/api/posts/enhance-caption", "OpenAI", 400, { setting: "OPENAI_TEXT_MODEL", value: "gpt-6-luna" });
    const text = lines.join(" ");
    expect(text).toContain("gpt-6-luna");
    expect(text).toContain("OPENAI_TEXT_MODEL");
    expect(text).toContain("app/src/lib/llm.ts");
    expect(text).not.toContain("does not know the model gpt-6-luna,");
  });

  // 27 Dec 2026: another model wrote the text, so nobody read that AI is unavailable.
  it("ai-writing-model, when a stand-in writes: names the refused model and the one writing, and fits", () => {
    const [subject, lines] = aiProviderNotice("/api/posts/auto-caption", "OpenAI", 403, {
      setting: "OPENAI_WRITING_MODEL",
      value: "gpt-6.1-terra",
      standIn: "gpt-6-luna",
    });
    expectEachFits([subject, ...lines], "ai-writing-model");
    expect(subject).toContain("gpt-6.1-terra");
    const text = lines.join(" ");
    expect(text).toContain("OPENAI_WRITING_MODEL");
    expect(text).toContain("gpt-6-luna writes meanwhile");
    expect(text).not.toContain("AI is unavailable");
  });

  it("aiModelRefused: a 403 about the model is the model's, any other 403 is not", () => {
    const refused = (message: string, code?: string) => aiModelRefused(403, { error: { message, code } });
    expect(refused("Project `proj_1` does not have access to model `gpt-6.1-terra`", "model_not_found")).toBe(true);
    expect(refused("Project `proj_1` does not have access to model `gpt-6.1-terra`")).toBe(true);
    expect(refused("Your organization must be verified to use the model `gpt-6.1-terra`.")).toBe(true);
    expect(refused("Country, region, or territory not supported", "unsupported_country_region_territory")).toBe(false);
  });

  it("platform-credentials, for both platforms that send it", () => {
    for (const [provider, platform, variables] of [
      ["Google", "google_business_profile", "GOOGLE_GBP_CLIENT_ID and GOOGLE_GBP_CLIENT_SECRET"],
      ["LinkedIn", "linkedin", "LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET"],
    ]) {
      const [subject, lines] = platformCredentialsNotice(provider, platform, variables);
      expectEachFits([subject, ...lines], "platform-credentials");
    }
  });

  describe("self-check, every line crossed with large counts", () => {
    beforeEach(() => {
      db.aggregate.mockResolvedValue({ _count: { _all: BIG }, _min: { scheduledFor: new Date("2026-12-06T23:00:00Z") } });
      db.count.mockResolvedValue(BIG);
      db.resultGroupBy.mockResolvedValue(
        ["instagram", "facebook", "linkedin", "x", "youtube", "tiktok", "pinterest", "google_business_profile"].flatMap((platform) => [
          { platform, status: "success", errorCode: null, _count: { _all: 1 } },
          ...Array.from({ length: 12 }, (_, i) => ({
            platform,
            status: "failed",
            errorCode: `SOME_LONG_PLATFORM_ERROR_CODE_${i}`,
            _count: { _all: BIG },
          })),
          { platform, status: "failed", errorCode: "SERVICE_DAILY_POST_LIMIT", _count: { _all: BIG } },
        ]),
      );
      db.connectionGroupBy.mockResolvedValue(
        ["instagram", "facebook", "linkedin", "x", "youtube", "tiktok", "pinterest", "google_business_profile"].map((platform) => ({
          platform,
          _count: { _all: BIG },
        })),
      );
      // R124-T: every platform with sign-ins the key can't open, many of each.
      db.connectionFindMany.mockResolvedValue(
        ["instagram", "facebook_page", "linkedin", "x", "youtube", "tiktok", "pinterest", "google_business_profile"].flatMap((platform) =>
          Array.from({ length: BIG }, () => ({ platform, accessToken: null })),
        ),
      );
      // Yesterday's held, held-important and refused email counts, all large.
      db.rateFindMany.mockImplementation(async ({ where }: { where: { key: { in: string[] } } }) =>
        where.key.in.map((key) => ({ key, count: BIG })),
      );
    });

    it("each line", async () => {
      const lines = await selfCheckLines(NOW);
      expect(lines.length).toBeGreaterThanOrEqual(7);
      expect(lines.some((line) => line.includes("TOKEN_ENCRYPTION_KEY"))).toBe(true);
      expectEachFits(lines, "self-check");
    });
  });

  it("every line written inline at a call site", () => {
    const src = fileURLToPath(new URL("../../", import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file))
      .map((file) => join(src, file));
    const call = /notifyOperator(?:AfterResponse)?\(/g;
    let checked = 0;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(call)) {
        // The call's arguments: up to its closing parenthesis.
        let depth = 0;
        let end = match.index! + match[0].length - 1;
        for (; end < text.length; end += 1) {
          if (text[end] === "(") depth += 1;
          if (text[end] === ")" && --depth === 0) break;
        }
        const args = text.slice(match.index! + match[0].length, end);
        for (const literal of args.match(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) ?? []) {
          // Each interpolated value counted as 25 characters, a cuid's length
          // (ids, counts, platform names); longer values are bounded where made.
          const shown = literal.slice(1, -1).replace(/\$\{[^}]*\}/g, "x".repeat(25));
          expect(shown.length, `${file}: ${shown}`).toBeLessThanOrEqual(OPERATOR_LINE_MAX);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });
});
