/**
 * R118-AI: every API version and model the app pins, with the day it ends and
 * the file that pins it. Before this the dates sat only in comments, and the
 * OpenAI models' end (2027-01-14) was in none.
 *
 * The daily self-check (server/jobs/selfCheck.ts) names an entry every morning
 * from PINNED_VERSION_WARN_DAYS before its end date until the code moves on;
 * docs/OPERATING.md "Pinned versions" shows the same table (a test keeps the
 * two equal, and checks each pinned value is still in its file). When a
 * provider announces a date, or the code moves to a new version, change the
 * entry here and paste pinnedVersionsTable() into OPERATING.md.
 */

export type PinnedVersion = {
  /** What is pinned, as the operator reads it. */
  what: string;
  /** The values in the code; each must appear in `file` as written. */
  pinned: readonly string[];
  /** The file that pins it, from the repository root. */
  file: string;
  /** The day it ends (YYYY-MM-DD, UTC), or null when none is announced. */
  ends: string | null;
  /** What it means and what to change. */
  change: string;
  /** The page the date comes from. */
  source: string;
};

export const PINNED_VERSIONS: readonly PinnedVersion[] = [
  {
    what: "OpenAI's default AI models",
    pinned: ["gpt-4o-mini", "gpt-4o"],
    file: "app/src/lib/llm.ts",
    ends: "2027-01-14",
    change:
      "AI captions, Improve, descriptions and replies stop then. Change DEFAULT_OPENAI_MODELS to models OpenAI still offers (it names gpt-6-luna), then redeploy.",
    source: "https://developers.openai.com/api/docs/deprecations",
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
 * PINNED_VERSION_WARN_DAYS of `now` (whole days, rounded up), or has ended.
 */
export function pinnedVersionLines(now: Date, list: readonly PinnedVersion[] = PINNED_VERSIONS): string[] {
  const lines: string[] = [];
  for (const item of list) {
    if (item.ends === null) continue;
    const days = Math.ceil((Date.parse(`${item.ends}T00:00:00Z`) - now.getTime()) / DAY_MS);
    if (days > PINNED_VERSION_WARN_DAYS) continue;
    const when = days > 0 ? `end date ${item.ends}, in ${days} ${days === 1 ? "day" : "days"}` : `ended on ${item.ends}`;
    lines.push(`${item.what} (${item.pinned.join(", ")}, in ${item.file}): ${when}. ${item.change}`);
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
