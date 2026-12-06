/**
 * R24 JJ2 follow-up: what Create's Post button says when the press fails
 * before an answer. A request whose fetch rejected may still have been saved.
 * R111-N: Create sends its draft's key with every post (lib/createDraft.ts),
 * and the server makes one post per key, so pressing again is safe: a post
 * that was saved is answered as already created, never made twice.
 */

import { answerLostText } from "./answerLost";
import { UploadRefusedError } from "./uploadFailure";
import { fetchOrNoAnswer } from "./requestNoAnswer";

const CONNECTION_LOST_TEXT = answerLostText(
  "the post may have been saved",
  "Send it again: if it was saved, it won't be posted twice.",
);

const SUBMIT_FAILED_MESSAGE = "Unexpected error while creating post.";

/** The post request's fetch rejected: no answer came. */
export class PostConnectionLostError extends Error {
  constructor() {
    super("The post request got no answer.");
    this.name = "PostConnectionLostError";
  }
}

/**
 * R26 LL3: a 5xx carrying the route's own JSON (an `error` or `code` string).
 * A gateway's 502/504 page is not one, and it can come after the post was
 * created (the function timed out while the hand-off or an email hung).
 */
export async function isRouteAnswer(response: Response): Promise<boolean> {
  try {
    return isRouteBody(JSON.parse(await response.clone().text()));
  } catch {
    return false;
  }
}

/** The same test on a body already read (lib/scheduleDraft.ts reads it once). */
export function isRouteBody(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) return false;
  const { error, code } = parsed as Record<string, unknown>;
  return (typeof error === "string" && error !== "") || (typeof code === "string" && code !== "");
}

/**
 * POST /api/posts with `body`; any answer comes back as it is, except a 5xx
 * that isn't the route's JSON: like no answer at all, the post may exist.
 */
export async function sendPostRequest(body: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  let response: Response;
  try {
    response = await fetchOrNoAnswer("/api/posts", { method: "POST", headers: { "Content-Type": "application/json" }, body }, fetchImpl);
  } catch {
    throw new PostConnectionLostError();
  }
  if (response.status >= 500 && !(await isRouteAnswer(response))) throw new PostConnectionLostError();
  return response;
}

/** An explained upload failure or a lost post request says why; anything else, today's text. */
export function submitErrorText(error: unknown): string {
  if (error instanceof UploadRefusedError) return error.message;
  if (error instanceof PostConnectionLostError) return CONNECTION_LOST_TEXT;
  return SUBMIT_FAILED_MESSAGE;
}
