import { chatCompletionSettings, type LlmConfig } from "@/lib/llm";
import { logger } from "@/lib/logger";

/** One call ranks up to 30 files; a slow provider gets this long before the run gives up. */
export const PICK_TIMEOUT_MS = 90_000;

/** The most calls one pick makes while it looks for the pictures the provider refuses. */
export const PICK_MAX_CALLS = 24;

/** Once something is ranked, the search starts no call after this long, so the second tries fit in PICK_TIMEOUT_MS. */
const PICK_SEARCH_MS = 60_000;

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
Give photos the same "group" number when they show the same outing or session and would work together as one post people swipe through. Photos of different subjects get different numbers, and a video always gets its own.
Answer only with JSON of this shape and nothing else: { "picks": [{ "image": 1, "mayShowChild": false, "group": 1 }] }
"image" is the number in the label before each image.`;

/** Room for 30 picks at about 20 tokens each; an answer cut short can't be read, and then nothing is booked. */
const PICK_MAX_TOKENS = 1_000;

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
 * fence or a sentence. Out-of-range and repeated numbers are dropped. `groups`
 * is the group number of each image that has a usable one; without it the image
 * is simply posted alone.
 */
export function parsePickAnswer(
  text: string,
  count: number,
): { order: number[]; mayShowChild: number[]; groups: Map<number, number> } | null {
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
  const groups = new Map<number, number>();
  for (const pick of picks) {
    if (!pick || typeof pick !== "object") continue;
    const { image, mayShowChild: child, group } = pick as { image?: unknown; mayShowChild?: unknown; group?: unknown };
    if (typeof image !== "number" || !Number.isInteger(image) || image < 1 || image > count) continue;
    if (order.includes(image)) continue;
    order.push(image);
    if (child === true) mayShowChild.push(image);
    if (typeof group === "number" && Number.isInteger(group)) groups.set(image, group);
  }
  // An empty list is an answer: the AI kept none. Only invalid picks are not.
  return order.length > 0 || picks.length === 0 ? { order, mayShowChild, groups } : null;
}

/** `shoots`: a key per file, the same for files the AI would put in one post. */
type Ranked = { orderedIds: string[]; mayShowChildIds: string[]; shoots: Map<string, string> };
/** `unreadableIds`: the files the provider refused twice, each alone, while it ranked others. */
type Picked = Ranked & { unreadableIds: string[] };

/** The provider refused the request itself (400): what one unreadable picture causes. */
export class PickRefusedError extends Error {}

/**
 * Review 2026-12-25: starts the error's message when the provider refused every
 * group it was shown, whether or not the calls lasted to single files. The run's failure handler gets only that message (Inngest), and the
 * could-not-fill email then says the files are the likely reason. They are not
 * marked: a provider that refuses everything may be the one at fault.
 */
export const NO_FILE_READABLE = "The AI could read none of the files.";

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
 *
 * Red team follow-up 2026-12-24: a file refused alone is asked about once more
 * at the end, since a 400 also comes when the provider couldn't download a
 * good file just then. Refused again, it is named in `unreadableIds`, so the
 * run can leave it out for good; never when nothing was ranked, which may be
 * the provider's own trouble. `mayCallAgain` is asked before every call after
 * the first (the caller counted that one): it counts the call against the AI
 * budget, and "no" ends the pick with what is ranked.
 *
 * Until something is ranked the search tries the largest groups first: bad
 * files often sit together (one phone's uploads), and a run that ranks nothing
 * books nothing. Then it takes the smallest group first, to reach a bad file
 * it can name, so the next run has less to search; and it keeps one call for
 * each second try. `maxCalls` lowers PICK_MAX_CALLS when the day's AI calls
 * are few. The calls it saves are for captions, so while there is nothing to
 * caption the search may use them, up to `maxCallsToRank`.
 */
export async function pickBestFiles(
  llm: LlmConfig,
  candidates: PickCandidate[],
  mayCallAgain: () => Promise<boolean> = async () => true,
  maxCalls: number = PICK_MAX_CALLS,
  maxCallsToRank: number = PICK_MAX_CALLS,
): Promise<Picked> {
  const startedAt = Date.now();
  const signal = AbortSignal.timeout(PICK_TIMEOUT_MS);
  const ranked: Ranked[] = [];
  const refusedAlone: PickCandidate[] = [];
  const queue: PickCandidate[][] = [candidates];
  let refusal: PickRefusedError | null = null;
  let calls = 0;
  const anyRanked = () => ranked.some((done) => done.orderedIds.length > 0);
  /** Whether one more call may go, leaving `keep` calls for later. The first always may. */
  const mayCall = async (keep = 0) => {
    const callLimit = Math.min(anyRanked() ? maxCalls : maxCallsToRank, PICK_MAX_CALLS);
    if (calls > 0 && (calls + 1 + keep > callLimit || !(await mayCallAgain()))) return false;
    calls += 1;
    return true;
  };
  while (queue.length > 0) {
    // Halves join the end, so the front is the largest group not tried yet.
    let next = 0;
    let secondTries = 0;
    if (anyRanked()) {
      if (Date.now() - startedAt >= PICK_SEARCH_MS) break;
      queue.forEach((group, i) => {
        if (group.length < queue[next].length) next = i;
      });
      // A file on its own may be refused, and then needs a second try too.
      secondTries = refusedAlone.length + (queue[next].length === 1 ? 1 : 0);
    }
    if (!(await mayCall(secondTries))) break;
    const [group] = queue.splice(next, 1);
    try {
      ranked.push(await rankGroup(llm, group, signal));
    } catch (error) {
      if (!(error instanceof PickRefusedError)) {
        // A timeout or an outage part way: book from what is ranked already.
        if (!anyRanked()) throw error;
        queue.unshift(group);
        break;
      }
      refusal = error;
      if (group.length === 1) {
        logger.warn("[autoFill] The AI refused a file, so this pick leaves it out", { mediaItemId: group[0].id });
        refusedAlone.push(group[0]);
        continue;
      }
      const half = Math.ceil(group.length / 2);
      queue.push(group.slice(0, half), group.slice(half));
    }
  }
  const unreadableIds: string[] = [];
  if (ranked.length > 0) {
    for (const file of refusedAlone) {
      if (!(await mayCall())) break;
      try {
        ranked.push(await rankGroup(llm, [file], signal));
      } catch (error) {
        if (!(error instanceof PickRefusedError)) break;
        unreadableIds.push(file.id);
      }
    }
  }
  if (queue.length > 0) {
    logger.warn("[autoFill] The pick stopped early; some files were not ranked", {
      files: queue.reduce((sum, group) => sum + group.length, 0),
    });
  }
  if (!anyRanked()) {
    throw ranked.length === 0 && refusal ? new PickRefusedError(`${NO_FILE_READABLE} ${refusal.message}`) : new Error(`${llm.providerLabel} kept none of the files.`);
  }
  const orderedIds: string[] = [];
  const longest = Math.max(...ranked.map((group) => group.orderedIds.length));
  for (let place = 0; place < longest; place += 1) {
    for (const group of ranked) if (place < group.orderedIds.length) orderedIds.push(group.orderedIds[place]);
  }
  return {
    orderedIds,
    mayShowChildIds: ranked.flatMap((group) => group.mayShowChildIds),
    // Each call numbers its own groups from 1, so the call is part of the key.
    shoots: new Map(ranked.flatMap((group, call) => [...group.shoots].map(([id, n]) => [id, `${call}-${n}`] as const))),
    unreadableIds,
  };
}

async function rankGroup(llm: LlmConfig, candidates: PickCandidate[], signal: AbortSignal): Promise<Ranked> {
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
      ...chatCompletionSettings(llm.provider, llm.visionModel, { temperature: 0.2, maxTokens: PICK_MAX_TOKENS }),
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
    shoots: new Map([...parsed.groups].map(([n, group]) => [candidates[n - 1].id, String(group)])),
  };
}
