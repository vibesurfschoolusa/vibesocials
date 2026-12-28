/**
 * R118-AI: every API version and model the app pins, with the day it ends and
 * the file that pins it. Before this the dates sat only in comments, and the
 * OpenAI models' end (2027-01-14) was in none.
 *
 * The daily self-check (server/jobs/selfCheck.ts) names an entry every morning
 * from PINNED_VERSION_WARN_DAYS before its end date until the code moves on;
 * docs/OPERATING.md "Pinned versions" shows the same table (a test keeps the
 * two equal, and checks each pinned value against the code). When a
 * provider announces a date, or the code moves to a new version, change the
 * entry here and paste pinnedVersionsTable() into OPERATING.md.
 */

import { DEFAULT_OPENAI_MODELS, llmModelSetting, resolveLlmConfig } from "./llm";

const OPENAI_DEFAULTS = [...new Set(Object.values(DEFAULT_OPENAI_MODELS))].join(", ");

/**
 * OpenAI's deprecations page: these shut down on 2027-01-14 (replacement
 * gpt-6-luna). The undated names are the aliases of those snapshots.
 */
export const OPENAI_RETIRING_MODELS: readonly string[] = [
  "gpt-4o",
  "gpt-4o-2024-08-06",
  "gpt-4o-2024-11-20",
  "gpt-4o-mini",
  "gpt-4o-mini-2024-07-18",
];

/**
 * Fix round 1: the retiring OpenAI models production would call today, each
 * with the setting that chose it, or null when none is in use (xAI is the
 * provider, no AI key is set, or every setting names a current model).
 */
function retiringOpenAiModelsInUse(): string | null {
  const llm = resolveLlmConfig();
  if (llm?.provider !== "openai") return null;
  const named: string[] = [];
  for (const [kind, model] of [
    ["writing", llm.writingModel],
    ["text", llm.textModel],
    ["vision", llm.visionModel],
  ] as const) {
    if (!model || !OPENAI_RETIRING_MODELS.includes(model)) continue;
    const setting = llmModelSetting("openai", kind);
    named.push(`${model} (${setting}${process.env[setting]?.trim() ? "" : ", unset: the default"})`);
  }
  const last = named.pop();
  if (!last) return null;
  return `OpenAI's ${named.length > 0 ? `${named.join(", ")} and ` : ""}${last}`;
}

export type PinnedVersion = {
  /** What is pinned, as the operator reads it. */
  what: string;
  /** The values in the code (tests check them against the code). */
  pinned: readonly string[];
  /** The file that pins it, from the repository root. */
  file: string;
  /** The day it ends (YYYY-MM-DD, UTC), or null when none is announced. */
  ends: string | null;
  /** What it means and what to change. */
  change: string;
  /** The page the date comes from. */
  source: string;
  /**
   * For a pin a setting can override: what is actually in use, as the line's
   * subject, or null when nothing ending is in use (then no line).
   */
  inUse?: () => string | null;
};

export const PINNED_VERSIONS: readonly PinnedVersion[] = [
  {
    what: "OpenAI's default AI models",
    pinned: [...new Set(Object.values(DEFAULT_OPENAI_MODELS))],
    file: "app/src/lib/llm.ts",
    ends: null,
    change:
      "OpenAI has named no end date for either. When it does, put the date in app/src/lib/apiSunsets.ts and move DEFAULT_OPENAI_MODELS in app/src/lib/llm.ts to the model OpenAI names. Redeploy.",
    source: "https://developers.openai.com/api/docs/deprecations",
  },
  // The defaults moved off gpt-4o on 2026-12-14, but a Vercel setting can
  // still name a retiring model; this entry names it until the setting changes.
  {
    what: "OpenAI's gpt-4o and gpt-4o-mini, if a setting names one",
    pinned: [llmModelSetting("openai", "writing"), llmModelSetting("openai", "text"), llmModelSetting("openai", "vision")],
    file: "app/src/lib/llm.ts",
    ends: "2027-01-14",
    change: `It stops answering then. In Vercel, remove the setting or set a current model (${OPENAI_DEFAULTS}). Redeploy.`,
    source: "https://developers.openai.com/api/docs/deprecations",
    inUse: retiringOpenAiModelsInUse,
  },
  {
    what: "Node.js in CI",
    pinned: ["node-version: 22"],
    file: ".github/workflows/ci.yml",
    ends: "2027-04-30",
    change:
      "Node 22 gets no fixes after that. Set node-version to 24 (supported to 2028-04-30) in both jobs, and check the Node.js version in Vercel's project settings.",
    source: "https://github.com/nodejs/Release/blob/main/schedule.json",
  },
  {
    what: "LinkedIn API version",
    pinned: ["202610"],
    file: "app/src/lib/linkedinApi.ts",
    ends: "2027-10-15",
    change:
      "LinkedIn refuses a sunset version. Read its changelog, move LINKEDIN_API_VERSION on, then make one live post with an image and one with a video.",
    source: "https://learn.microsoft.com/en-us/linkedin/marketing/integrations/migrations",
  },
  {
    what: "Meta Graph API version",
    pinned: ["v26.0"],
    file: "app/src/lib/metaGraph.ts",
    ends: null,
    change:
      "Meta retires a version about two years after its release (v26.0: 2026-07-29). When Meta dates it, put the date in app/src/lib/apiSunsets.ts and move META_GRAPH_VERSION as metaGraph.ts says.",
    source: "https://developers.facebook.com/docs/graph-api/changelog/versions/",
  },
  {
    what: "X media upload, API v1.1",
    pinned: ["upload.twitter.com/1.1/media/upload.json"],
    file: "app/src/server/platforms/xClient.ts",
    ends: null,
    change: "X's v2 media upload replaces it, and X has named no end date. When X names one, put it in app/src/lib/apiSunsets.ts and move the uploads to v2.",
    source: "https://docs.x.com/x-api/media/quickstart/media-upload-chunked",
  },
];

/** How many days before an end date the self-check starts naming it. */
export const PINNED_VERSION_WARN_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The self-check's lines: one per entry that ends within
 * PINNED_VERSION_WARN_DAYS of `now` (whole days, rounded up), or has ended,
 * and, for an entry with `inUse`, only while that names something in use.
 */
export function pinnedVersionLines(now: Date, list: readonly PinnedVersion[] = PINNED_VERSIONS): string[] {
  const lines: string[] = [];
  for (const item of list) {
    if (item.ends === null) continue;
    const days = Math.ceil((Date.parse(`${item.ends}T00:00:00Z`) - now.getTime()) / DAY_MS);
    if (days > PINNED_VERSION_WARN_DAYS) continue;
    const subject = item.inUse ? item.inUse() : `${item.what} (${item.pinned.join(", ")}, in ${item.file})`;
    if (subject === null) continue;
    const when = days > 0 ? `end date ${item.ends}, in ${days} ${days === 1 ? "day" : "days"}` : `ended on ${item.ends}`;
    lines.push(`${subject}: ${when}. ${item.change}`);
  }
  return lines;
}

/** The Markdown table docs/OPERATING.md shows under "Pinned versions". */
export function pinnedVersionsTable(list: readonly PinnedVersion[] = PINNED_VERSIONS): string {
  const rows = list.map(
    (item) =>
      `| ${item.what} | ${item.pinned.map((value) => `\`${value}\``).join(", ")} | \`${item.file}\` | ${item.ends ?? "none announced"} | ${item.change} | ${item.source} |`,
  );
  return ["| What | Pinned | File | Ends | What to change | Source |", "| --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}
