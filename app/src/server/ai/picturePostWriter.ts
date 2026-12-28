import { checkWorkspaceAiQuota, isAiTimeoutError } from "@/lib/aiGuards";
import { businessNameOf, factLines } from "@/lib/businessFacts";
import { flattenToOneLine } from "@/lib/captionVariety";
import { prisma } from "@/lib/db";
import { LLM_NOT_CONFIGURED_MESSAGE, resolveLlmConfig, type LlmConfig, type LlmModelKind } from "@/lib/llm";
import { truncateUtf16AtWord } from "@/lib/truncate";
import { parseWebsiteAddress } from "@/lib/websiteAddress";
import type { PictureLook } from "@/server/pictures/picturePost";
import { readWebsite } from "@/server/website/readWebsite";

import { readRecentCaptions } from "./captionWriter";
import { checkPosts, takeTurns } from "./picturePostWriterChecks";
import {
  CHECKER_SYSTEM_PROMPT,
  checkerPrompt,
  WRITER_SYSTEM_PROMPT,
  writerPrompt,
  type PictureSource,
} from "./picturePostWriterPrompts";
import { askWritingModel } from "./writingModel";

/**
 * The words of picture posts, written from the business's website and "About
 * your business". The log holds counts and reasons, never the texts or the
 * address.
 */

export interface PictureText {
  kind: "question" | "service" | "tip";
  words: string;
  detail: string;
  caption: string;
  look: PictureLook;
}

export type PictureTexts =
  /** 1 to `wanted`. */
  | { ok: true; texts: PictureText[] }
  /** The business's own text is the reason. */
  | { ok: false; reason: "no_source" | "nothing_to_say" | "language" }
  | { ok: false; reason: "ai_budget"; quota: Awaited<ReturnType<typeof checkWorkspaceAiQuota>> }
  | {
      ok: false;
      reason: "ai_unavailable";
      status?: number;
      errorData?: unknown;
      refused?: boolean;
      model?: string;
      modelKind?: LlmModelKind;
    };

const LOG_LABEL = "[Picture Posts]";
const HOME_MAX_CHARACTERS = 4_000;
const TOTAL_MAX_CHARACTERS = 12_000;
/** Shorter than one useful fact. */
const SOURCE_MIN_CHARACTERS = 40;
const LANGUAGE_CAPTIONS = 5;
const NO_REPEAT_MS = 26 * 7 * 86_400_000;
/** Two a week make 52 in that time; cancelled ones add a few. */
const EARLIER_PICTURES = 100;
const EARLIER_WORDS_MAX_LENGTH = 200;
const POSTS_ASKED = 6;
/** For each model asked. */
const WRITER_TIMEOUT_MS = 45_000;
const CHECKER_TIMEOUT_MS = 30_000;

/** Reads the website, writes, checks. Never throws for an AI that fails or times out. */
export async function writePicturePosts({
  workspaceId,
  wanted,
  route,
}: {
  workspaceId: string;
  wanted: number;
  route: string;
}): Promise<PictureTexts> {
  const llm = resolveLlmConfig();
  if (!llm) {
    console.error(`${LOG_LABEL} ${LLM_NOT_CONFIGURED_MESSAGE}`);
    return { ok: false, reason: "ai_unavailable" };
  }
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { name: true, companyWebsite: true, businessFacts: true },
  });
  const facts = factLines(workspace?.businessFacts ?? "").join("\n");
  const website = await websiteText(workspace?.companyWebsite ?? null, TOTAL_MAX_CHARACTERS - facts.length);
  if (facts.length + website.length < SOURCE_MIN_CHARACTERS) return done({ ok: false, reason: "no_source" });

  const [captions, earlier] = await Promise.all([readRecentCaptions(workspaceId), earlierPictures(workspaceId)]);
  const source: PictureSource = {
    businessName: businessNameOf(workspace?.name ?? null),
    facts,
    website,
    captions: captions.slice(0, LANGUAGE_CAPTIONS),
  };
  const ask = (request: Omit<AiRequest, "llm" | "route" | "workspaceId">) => askForPosts({ ...request, llm, route, workspaceId });

  const written = await ask({
    system: WRITER_SYSTEM_PROMPT,
    user: writerPrompt(source, earlier.words),
    temperature: 0.7,
    maxTokens: 3_000,
    timeoutMs: WRITER_TIMEOUT_MS,
  });
  if (!written.ok) return done(written);
  const checked = checkPosts(written.posts.slice(0, POSTS_ASKED), {
    text: `${facts}\n${website}`,
    earlierWords: earlier.words,
    regulated: written.regulated,
  });
  const counts = { written: written.posts.length, dropped: checked.dropped, regulated: written.regulated };
  if (checked.kept.length === 0) {
    return done({ ok: false, reason: checked.isLanguage ? "language" : "nothing_to_say" }, counts);
  }

  const verdict = await ask({
    system: CHECKER_SYSTEM_PROMPT,
    user: checkerPrompt(source, checked.kept),
    temperature: 0,
    maxTokens: 500,
    timeoutMs: CHECKER_TIMEOUT_MS,
  });
  if (!verdict.ok) return done(verdict, counts);
  const keeps = keptNumbers(verdict.posts);
  if (!keeps) return done({ ok: false, reason: "ai_unavailable" }, counts);
  const good = checked.kept.filter((post, index) => keeps.has(index + 1) && !(verdict.regulated && post.kind === "tip"));

  const texts = takeTurns(good, earlier.made, wanted);
  const checkedCounts = { ...counts, checked: checked.kept.length, good: good.length };
  return done(texts.length > 0 ? { ok: true, texts } : { ok: false, reason: "nothing_to_say" }, checkedCounts);
}

function done(result: PictureTexts, counts: Record<string, unknown> = {}): PictureTexts {
  console.log(`${LOG_LABEL} ${result.ok ? "Written" : "Not written"}`, {
    ...counts,
    ...(result.ok ? { texts: result.texts.length } : { reason: result.reason }),
  });
  return result;
}

/** The website's text within `room`: most from the home page, then each page's even share. "" when it can't be read. */
async function websiteText(website: string | null, room: number): Promise<string> {
  const address = parseWebsiteAddress(website);
  if (!address.ok) return "";
  const site = await readWebsite(address).catch(() => null);
  if (!site?.ok) {
    console.log(`${LOG_LABEL} The website couldn't be read`, { reason: site ? site.reason : "failed" });
    return "";
  }
  let left = room;
  return site.pages
    .map(({ text }, index) => {
      const share = index === 0 ? HOME_MAX_CHARACTERS : Math.floor(left / (site.pages.length - index));
      const part = truncateUtf16AtWord(text, Math.min(share, left));
      left -= part.length + 1; // and the line break after it
      return part;
    })
    .join("\n");
}

/**
 * The words not to say again, and how many pictures the app ever made for the
 * business. Deleted files and cancelled posts count: a deleted file's row stays.
 */
async function earlierPictures(workspaceId: string): Promise<{ words: string[]; made: number }> {
  const where = { workspaceId, pictureWords: { not: null } };
  const [rows, made] = await Promise.all([
    prisma.mediaItem.findMany({
      where: { ...where, createdAt: { gte: new Date(Date.now() - NO_REPEAT_MS) } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: EARLIER_PICTURES,
      select: { pictureWords: true },
    }),
    prisma.mediaItem.count({ where }),
  ]);
  const words = rows.map((row) => flattenToOneLine(row.pictureWords ?? "", EARLIER_WORDS_MAX_LENGTH)).filter(Boolean);
  return { words, made };
}

interface AiRequest {
  llm: LlmConfig;
  route: string;
  workspaceId: string;
  system: string;
  user: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}

type AiFailure = Extract<PictureTexts, { ok: false }>;

/** One request, counted first, and its answer's `posts`. */
async function askForPosts(request: AiRequest): Promise<{ ok: true; regulated: boolean; posts: unknown[] } | AiFailure> {
  const quota = await checkWorkspaceAiQuota(request.workspaceId);
  if (!quota.allowed) return { ok: false, reason: "ai_budget", quota };
  try {
    const answer = await askWritingModel({
      llm: request.llm,
      logLabel: LOG_LABEL,
      route: request.route,
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
      ],
      hasImages: false,
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      timeoutMs: request.timeoutMs,
    });
    const { model, modelKind } = answer;
    if (!answer.ok) {
      const { status, errorData, refused } = answer;
      return { ok: false, reason: "ai_unavailable", status, errorData, refused, model, modelKind };
    }
    const parsed = parseAnswer(answer.text);
    // Only a clear "false" allows tips: advice from such a business can do harm.
    return parsed
      ? { ok: true, regulated: parsed.regulated !== false, posts: parsed.posts }
      : { ok: false, reason: "ai_unavailable", model, modelKind };
  } catch (error: unknown) {
    console.error(`${LOG_LABEL} The AI did not answer`, { timedOut: isAiTimeoutError(error) });
    return { ok: false, reason: "ai_unavailable" };
  }
}

/** The JSON object in the answer, which some models wrap in a code block; null when there is none with posts. */
function parseAnswer(text: string): { regulated?: unknown; posts: unknown[] } | null {
  try {
    const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { regulated?: unknown; posts?: unknown };
    return Array.isArray(parsed.posts) ? { regulated: parsed.regulated, posts: parsed.posts } : null;
  } catch {
    return null;
  }
}

/** The numbers of the posts whose own entry says true and none says otherwise; null when no entry is one. */
function keptNumbers(entries: readonly unknown[]): Set<number> | null {
  const verdicts = entries.flatMap((entry) => {
    const { n, keep } = (typeof entry === "object" && entry !== null ? entry : {}) as { n?: unknown; keep?: unknown };
    return typeof n === "number" && typeof keep === "boolean" ? [{ n, keep }] : [];
  });
  if (verdicts.length === 0) return null;
  const refused = new Set(verdicts.filter(({ keep }) => !keep).map(({ n }) => n));
  return new Set(verdicts.filter(({ n, keep }) => keep && !refused.has(n)).map(({ n }) => n));
}
