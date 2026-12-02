import { fetchWithinLimit } from "@/lib/fetchWithTimeout";
import {
  pinterestApiBaseUrl,
  parsePinterestBoards,
  type PinterestBoard,
} from "@/lib/pinterestApi";

/**
 * Reading a Pinterest account at connect time (2026-11-10): who it is
 * (GET /user_account, scope user_accounts:read) and the boards a Pin can go on
 * (GET /boards, scope boards:read). API description 5.28.0.
 */

/** Boards per request: the API's maximum page size. */
export const PINTEREST_BOARD_PAGE_SIZE = 250;
/** Pages of boards read at connect: 1,000 boards is more than the chooser can use. */
export const PINTEREST_BOARD_MAX_PAGES = 4;
const PINTEREST_CONNECT_TIMEOUT_MS = 15_000;

export interface PinterestAccount {
  id: string;
  username: string;
  /** BUSINESS or PINNER; null when Pinterest didn't say. */
  accountType: string | null;
}

const UNREADABLE = Symbol("unreadable");

function bearer(accessToken: string): { headers: Record<string, string> } {
  return { headers: { Authorization: `Bearer ${accessToken}` } };
}

/**
 * The account behind `accessToken`, or null when Pinterest answers with an
 * error or without a username (logged, never with the token). A network failure
 * throws.
 */
export async function fetchPinterestAccount(accessToken: string): Promise<PinterestAccount | null> {
  // R36 review: bounded headers and body; an answer that never ends reads as unreadable (null).
  const response = await fetchWithinLimit(
    `${pinterestApiBaseUrl()}/user_account`,
    bearer(accessToken),
    PINTEREST_CONNECT_TIMEOUT_MS,
  );
  if (!response.ok) {
    console.error("[Pinterest OAuth] Could not read the account", { status: response.status });
    return null;
  }
  const body = (await response.json().catch(() => null)) as {
    id?: unknown;
    username?: unknown;
    account_type?: unknown;
  } | null;
  if (typeof body?.username !== "string" || body.username.trim() === "") {
    console.error("[Pinterest OAuth] The account answer has no username");
    return null;
  }
  return {
    id: typeof body.id === "string" ? body.id : "",
    username: body.username.trim(),
    accountType: typeof body.account_type === "string" ? body.account_type : null,
  };
}

/**
 * The account's boards (its own, and group boards it collaborates on), in
 * Pinterest's order, following the bookmark for up to
 * {@link PINTEREST_BOARD_MAX_PAGES} pages. Null when any page fails (R65 L1:
 * never a partial list, as for Meta and LinkedIn, so a missing board can't look
 * like the full choice). A network failure on the first page throws.
 */
export async function listPinterestBoards(accessToken: string): Promise<PinterestBoard[] | null> {
  const boards: PinterestBoard[] = [];
  const seen = new Set<string>();
  let bookmark: string | null = null;

  for (let page = 0; page < PINTEREST_BOARD_MAX_PAGES; page++) {
    const url = new URL(`${pinterestApiBaseUrl()}/boards`);
    url.searchParams.set("page_size", String(PINTEREST_BOARD_PAGE_SIZE));
    if (bookmark) url.searchParams.set("bookmark", bookmark);

    let response: Response;
    try {
      response = await fetchWithinLimit(url.toString(), bearer(accessToken), PINTEREST_CONNECT_TIMEOUT_MS);
    } catch (error) {
      if (page === 0) throw error;
      console.error("[Pinterest OAuth] Could not reach a later boards page", { page });
      return null;
    }
    if (!response.ok) {
      console.error("[Pinterest OAuth] Could not list boards", { status: response.status, page });
      return null;
    }
    const body: unknown = await response.json().catch(() => UNREADABLE);
    // R36 review: a page that can't be read (a body that stalled past the
    // limit, or broken JSON) is a failed read, never "no boards".
    if (body === UNREADABLE) {
      console.error("[Pinterest OAuth] Could not read the boards answer", { page });
      return null;
    }
    const parsed = parsePinterestBoards(body);
    for (const board of parsed.boards) {
      if (seen.has(board.id)) continue;
      seen.add(board.id);
      boards.push(board);
    }
    if (!parsed.bookmark) break;
    bookmark = parsed.bookmark;
  }
  return boards;
}

/** The board test mode makes in a sandbox that has none. */
export const PINTEREST_TEST_MODE_BOARD_NAME = "Vibe Socials";

/**
 * Test mode only (2 Dec 2026): a new API Sandbox has no boards, and a Pin has to
 * go on one, so the connect makes one (POST /boards, scope boards:write). The
 * board, or null when Pinterest refuses or answers without one (logged, never
 * with the token). Live mode never calls this: the app never creates a board on
 * a real account.
 */
export async function createPinterestTestModeBoard(accessToken: string): Promise<PinterestBoard | null> {
  let response: Response;
  try {
    response = await fetchWithinLimit(
      `${pinterestApiBaseUrl()}/boards`,
      {
        method: "POST",
        headers: { ...bearer(accessToken).headers, "Content-Type": "application/json" },
        body: JSON.stringify({ name: PINTEREST_TEST_MODE_BOARD_NAME, privacy: "PUBLIC" }),
      },
      PINTEREST_CONNECT_TIMEOUT_MS,
    );
  } catch {
    console.error("[Pinterest OAuth] Could not reach Pinterest to create the test-mode board");
    return null;
  }
  if (!response.ok) {
    console.error("[Pinterest OAuth] Could not create the test-mode board", { status: response.status });
    return null;
  }
  const body: unknown = await response.json().catch(() => null);
  const [board] = parsePinterestBoards({ items: [body] }).boards;
  if (!board) {
    console.error("[Pinterest OAuth] The test-mode board answer has no board");
    return null;
  }
  return board;
}
