import { chatCompletionSettings, type LlmConfig } from "@/lib/llm";
import { logger } from "@/lib/logger";

/** One call ranks up to 30 files; a slow provider gets this long before the run gives up. */
export const PICK_TIMEOUT_MS = 90_000;

/** The most calls one pick makes while it looks for the pictures the provider refuses. */
export const PICK_MAX_CALLS = 24;

export interface PickCandidate {
  id: string;
  /**
   * A photo's storage location, or a video's stored stills in order (up to 3).
   * R18: with no approval step the pick is the only child screen, so a video
   * is shown by every still, not its first alone.
   */
  imageUrls: string[];
}

const SYSTEM_PROMPT = `You choose photos and video stills for a local business's social media.
Each numbered image is one photo, or one video shown as up to 3 stills in order: the stills of one video belong together and count as one image.
Rank the images by how good a social media post each would make for a local business, best first.
Leave out images that are blurry, very dark, or near-duplicates of another image; of two near-duplicates keep the better one.
Favour variety: do not put several very similar images at the top.
For every image you keep, set "mayShowChild" to true when a person who may be under 18 is visible in it, in any of a video's stills, otherwise false.
Answer only with JSON of this shape and nothing else: { "picks": [{ "image": 1, "mayShowChild": false }] }
"image" is the number in the label before each image.`;

export function buildPickMessages(candidates: PickCandidate[]): unknown[] {
  const content: unknown[] = [
    { type: "text", text: "Rank these images for posting. Answer only with the JSON." },
  ];
  candidates.forEach((candidate, index) => {
    const stills = candidate.imageUrls.length;
    // A photo is one URL; more than one is a video's stills under its one label.
    content.push({
      type: "text",
      text: stills > 1 ? `Image ${index + 1}: a video, ${stills} stills from it in order` : `Image ${index + 1}`,
    });
    for (const url of candidate.imageUrls) {
      content.push({ type: "image_url", image_url: { url, detail: "low" } });
    }
  });
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content },
  ];
}

/**
 * Reads the first JSON object in the answer; models often wrap it in a code
 * fence or a sentence. Out-of-range and repeated numbers are dropped.
 */
export function parsePickAnswer(
  text: string,
  count: number,
): { order: number[]; mayShowChild: number[] } | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let parsed: unknown = null;
  // Try each closing brace from the first to the last so trailing prose with
  // its own braces cannot hide a valid object.
  for (let end = text.indexOf("}", start); end !== -1; end = text.indexOf("}", end + 1)) {
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
      break;
    } catch {
      // keep widening
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const picks = (parsed as { picks?: unknown }).picks;
  if (!Array.isArray(picks)) return null;

  const order: number[] = [];
  const mayShowChild: number[] = [];
  for (const pick of picks) {
    if (!pick || typeof pick !== "object") continue;
    const { image, mayShowChild: child } = pick as { image?: unknown; mayShowChild?: unknown };
    if (typeof image !== "number" || !Number.isInteger(image) || image < 1 || image > count) continue;
    if (order.includes(image)) continue;
    order.push(image);
    if (child === true) mayShowChild.push(image);
  }
  // An empty list is an answer: the AI kept none. Only invalid picks are not.
  return order.length > 0 || picks.length === 0 ? { order, mayShowChild } : null;
}

type Picked = { orderedIds: string[]; mayShowChildIds: string[] };

/** The provider refused the request itself (400): what one unreadable picture causes. */
class PickRefusedError extends Error {}

/**
 * Throws on a provider error, a timeout or an answer that cannot be read: the
 * run decides what that means.
 *
 * Red team 2026-12-24: one picture the provider can't read (damaged, or a
 * HEIC named .jpg) refuses the whole call, which stopped a workspace's
 * auto-fill until the file was gone. So a refused group is halved until the
 * refused file is alone, and only that one is left out. Bounded by
 * PICK_MAX_CALLS and by the one PICK_TIMEOUT_MS for all calls together; files
 * not reached by then are left out of this run. The groups' rankings are
 * merged best with best, since they can't be compared.
 */
export async function pickBestFiles(llm: LlmConfig, candidates: PickCandidate[]): Promise<Picked> {
  const signal = AbortSignal.timeout(PICK_TIMEOUT_MS);
  const ranked: Picked[] = [];
  const queue: PickCandidate[][] = [candidates];
  let refusal: PickRefusedError | null = null;
  for (let calls = 0; calls < PICK_MAX_CALLS && queue.length > 0; calls += 1) {
    const group = queue.shift() as PickCandidate[];
    try {
      ranked.push(await rankGroup(llm, group, signal));
    } catch (error) {
      if (!(error instanceof PickRefusedError)) {
        // A timeout or an outage part way: book from what is ranked already.
        if (!ranked.some((done) => done.orderedIds.length > 0)) throw error;
        queue.unshift(group);
        break;
      }
      refusal = error;
      if (group.length === 1) {
        logger.warn("[autoFill] The AI refused a file, so this pick leaves it out", { mediaItemId: group[0].id });
        continue;
      }
      const half = Math.ceil(group.length / 2);
      queue.push(group.slice(0, half), group.slice(half));
    }
  }
  if (queue.length > 0) {
    logger.warn("[autoFill] The pick stopped early; some files were not ranked", {
      files: queue.reduce((sum, group) => sum + group.length, 0),
    });
  }
  if (!ranked.some((group) => group.orderedIds.length > 0)) {
    throw ranked.length === 0 && refusal ? refusal : new Error(`${llm.providerLabel} kept none of the files.`);
  }
  const orderedIds: string[] = [];
  const longest = Math.max(...ranked.map((group) => group.orderedIds.length));
  for (let place = 0; place < longest; place += 1) {
    for (const group of ranked) if (place < group.orderedIds.length) orderedIds.push(group.orderedIds[place]);
  }
  return { orderedIds, mayShowChildIds: ranked.flatMap((group) => group.mayShowChildIds) };
}

async function rankGroup(llm: LlmConfig, candidates: PickCandidate[], signal: AbortSignal): Promise<Picked> {
  // bare-fetch-ok: AI provider call, headers and body bounded by its own AbortSignal.timeout.
  const response = await fetch(`${llm.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llm.apiKey}`,
    },
    body: JSON.stringify({
      model: llm.visionModel,
      messages: buildPickMessages(candidates),
      ...chatCompletionSettings(llm.provider, llm.visionModel, { temperature: 0.2, maxTokens: 600 }),
    }),
    signal,
  });
  if (!response.ok) {
    const message = `${llm.providerLabel} could not rank the files (status ${response.status}).`;
    throw response.status === 400 ? new PickRefusedError(message) : new Error(message);
  }
  const data = await response.json();
  const content = data.choices?.[0]?.message?.content;
  const parsed = parsePickAnswer(typeof content === "string" ? content : "", candidates.length);
  if (!parsed) throw new Error(`${llm.providerLabel} answered the ranking in a form that could not be read.`);
  return {
    orderedIds: parsed.order.map((n) => candidates[n - 1].id),
    mayShowChildIds: parsed.mayShowChild.map((n) => candidates[n - 1].id),
  };
}
