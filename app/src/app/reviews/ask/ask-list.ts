import { isWorkspaceChanged, workspaceChangedText } from "@/components/reviews/workspace-changed";
import { answerLostText } from "@/lib/answerLost";
import { fetchOrNoAnswer } from "@/lib/requestNoAnswer";
import type { ReviewAskView } from "@/lib/reviewAsk";

/**
 * The page's list of people asked, and its saves. Outside React because an
 * answer can come after the page was left for Messages or for another page.
 */

export interface ListedAsk extends ReviewAskView {
  /** Not answered yet: `id` is this page's own, not the server's. */
  pending?: true;
}

interface Problem {
  /** The entry it is about, or NEW_NAME. */
  about: string;
  text: string;
}

/** A name that never made it onto the list has no entry. */
const NEW_NAME = "new";

export interface AskListState {
  /** Newest first. */
  asks: ListedAsk[];
  /** What went wrong. A sentence stays until a press on what it is about: it may be the only sign. */
  problems: Problem[];
  /** The shared sentence, once a save was refused for a page of another workspace. */
  workspaceChanged: string | null;
}

export interface AskList {
  get: () => AskListState;
  subscribe: (listener: () => void) => () => void;
  update: (change: (state: AskListState) => Partial<AskListState>) => void;
}

export function createAskList(asks: ListedAsk[]): AskList {
  let state: AskListState = { asks, problems: [], workspaceChanged: null };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update: (change) => {
      state = { ...state, ...change(state) };
      listeners.forEach((listener) => listener());
    },
  };
}

let lastShown: { load: string; list: AskList } | null = null;

/**
 * The list of the page loaded as `load`. Pressing Back draws the page again
 * from what the server sent the first time: without this, a name asked since
 * would be missing and a reminder already sent would be offered again. Never
 * kept on the server, where it would hold customers' names between requests.
 */
export function askListFor(load: string, asks: ListedAsk[]): AskList {
  if (typeof window === "undefined") return createAskList(asks);
  if (lastShown?.load !== load) lastShown = { load, list: createAskList(asks) };
  return lastShown.list;
}

type Answer =
  | { kind: "ok"; ask: ReviewAskView | null }
  | { kind: "workspace"; sentence: string }
  | { kind: "gone" }
  | { kind: "refused"; error: string | null }
  | { kind: "lost" };

/** keepalive: the phone may leave this page for Messages the moment after. */
async function send(method: "POST" | "PATCH" | "DELETE", url: string, body: Record<string, unknown>): Promise<Answer> {
  try {
    const response = await fetchOrNoAnswer(url, {
      method,
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer = (await response.json().catch(() => null)) as { ask?: ReviewAskView; error?: unknown; code?: unknown } | null;
    if (response.ok) return { kind: "ok", ask: answer?.ask ?? null };
    if (isWorkspaceChanged(answer)) return { kind: "workspace", sentence: workspaceChangedText(answer) };
    if (response.status === 404) return { kind: "gone" };
    return { kind: "refused", error: typeof answer?.error === "string" ? answer.error : null };
  } catch {
    return { kind: "lost" };
  }
}

/**
 * After the browser followed the pressed link: a list that changed in the same
 * tick would take the link off the page, or change it, before that.
 */
const linkFollowed = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const without = (asks: ListedAsk[], id: string) => asks.filter((ask) => ask.id !== id);
const replaced = (asks: ListedAsk[], id: string, next: ListedAsk) => asks.map((ask) => (ask.id === id ? next : ask));
const putBack = (asks: ListedAsk[], ask: ListedAsk) =>
  [...without(asks, ask.id), ask].sort((a, b) => Date.parse(b.askedAt) - Date.parse(a.askedAt));
const has = (list: AskList, id: string) => list.get().asks.some((ask) => ask.id === id);

const others = (problems: Problem[], about: string) => problems.filter((problem) => problem.about !== about);

function say(list: AskList, about: string, text: string) {
  list.update(({ problems }) => ({ problems: [...problems, { about, text }] }));
}

const RELOAD_TO_SEE = "Reload this page to see.";
let pendingCount = 0;

export async function addAsk(list: AskList, workspaceId: string, firstName: string, locationName: string | null): Promise<void> {
  const answered = send("POST", "/api/reviews/ask", { workspaceId, firstName, locationName });
  await linkFollowed();
  const id = `pending-${++pendingCount}`;
  const askedAt = new Date().toISOString();
  const pending: ListedAsk = { id, firstName, askedAt, remindedAt: null, closedAt: null, locationName, pending: true };
  list.update(({ asks, problems }) => ({ asks: [pending, ...asks], problems: others(problems, NEW_NAME) }));

  const answer = await answered;
  // Remove pressed while this was being saved.
  const removed = !has(list, id);
  if (answer.kind === "ok" && answer.ask) {
    const saved = answer.ask;
    if (removed) return deleteAsk(list, workspaceId, saved);
    list.update(({ asks }) => ({ asks: replaced(asks, id, saved) }));
    return;
  }
  list.update(({ asks }) => ({ asks: without(asks, id) }));
  if (answer.kind === "workspace") list.update(() => ({ workspaceChanged: answer.sentence }));
  if (answer.kind === "lost" || answer.kind === "ok") {
    say(list, NEW_NAME, answerLostText(`${firstName} may or may not be on your list`, `The message isn't affected. ${RELOAD_TO_SEE}`));
  } else if (!removed) {
    const why = answer.kind === "refused" && answer.error ? ` ${answer.error}` : "";
    say(list, NEW_NAME, `The message isn't affected, but ${firstName} couldn't be added to your list.${why}`);
  }
}

export async function markAsk(list: AskList, workspaceId: string, ask: ListedAsk, action: "reminded" | "closed"): Promise<void> {
  const { id, firstName } = ask;
  const answered = send("PATCH", `/api/reviews/ask/${encodeURIComponent(id)}`, { workspaceId, action });
  await linkFollowed();
  const now = new Date().toISOString();
  const marked: ListedAsk = action === "reminded" ? { ...ask, remindedAt: now } : { ...ask, closedAt: now };
  list.update(({ asks, problems }) => ({ asks: replaced(asks, id, marked), problems: others(problems, id) }));

  const answer = await answered;
  if (answer.kind === "workspace") list.update(() => ({ workspaceChanged: answer.sentence }));
  // Remove pressed while this was being saved: nothing left to say about somebody who is gone.
  if (!has(list, id)) return;
  if (answer.kind === "ok") {
    const saved = answer.ask;
    if (saved) list.update(({ asks }) => ({ asks: replaced(asks, id, saved) }));
  } else if (answer.kind === "gone") {
    list.update(({ asks }) => ({ asks: without(asks, id) }));
  } else if (answer.kind === "lost") {
    // Stays marked: offered again, the customer could get a second reminder.
    const mayBe = action === "reminded" ? `${firstName} may or may not be marked as reminded` : `No need for ${firstName} may or may not be saved`;
    say(list, id, answerLostText(mayBe, RELOAD_TO_SEE));
  } else if (action === "reminded") {
    // Stays marked too: the text went, and the page promises one reminder.
    const why = answer.kind === "refused" ? ` ${answer.error ?? RELOAD_TO_SEE}` : "";
    say(list, id, `The message isn't affected, but ${firstName} couldn't be marked as reminded.${why}`);
  } else {
    list.update(({ asks }) => ({ asks: replaced(asks, id, ask) }));
    if (answer.kind === "refused") say(list, id, `Couldn't save No need for ${firstName}. ${answer.error ?? "Try again in a minute."}`);
  }
}

export async function removeAsk(list: AskList, workspaceId: string, ask: ListedAsk): Promise<void> {
  list.update(({ asks, problems }) => ({ asks: without(asks, ask.id), problems: others(problems, ask.id) }));
  // Still being saved: addAsk deletes it once it knows the server's id.
  if (!ask.pending) await deleteAsk(list, workspaceId, ask);
}

async function deleteAsk(list: AskList, workspaceId: string, ask: ListedAsk): Promise<void> {
  const answer = await send("DELETE", `/api/reviews/ask/${encodeURIComponent(ask.id)}`, { workspaceId });
  if (answer.kind === "ok" || answer.kind === "gone") return;
  list.update(({ asks }) => ({ asks: putBack(asks, ask) }));
  if (answer.kind === "workspace") list.update(() => ({ workspaceChanged: answer.sentence }));
  else if (answer.kind === "lost") say(list, ask.id, answerLostText(`${ask.firstName} may or may not have been removed`, RELOAD_TO_SEE));
  else say(list, ask.id, `Couldn't remove ${ask.firstName}. ${answer.error ?? "Try again in a minute."}`);
}
