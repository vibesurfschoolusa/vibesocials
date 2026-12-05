import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendEmailMock, loggerErrorMock, store, giveBackMock } = vi.hoisted(() => ({
  giveBackMock: vi.fn(),
  sendEmailMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  /** The database's once-per-window claims (sendOncePer): up, down (answers failed at once) or slow (never answers). */
  store: {
    mode: "up" as "up" | "down" | "slow" | "delayed",
    claimed: new Set<string>(),
    days: new Map<string, number>(),
    dayCalls: 0,
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: sendEmailMock }));
// after(): a request scope collects the task; outside one, Next's after() throws.
const { afterMock } = vi.hoisted(() => ({ afterMock: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: afterMock,
}));
vi.mock("@/server/notifications/onceADay", () => ({
  sendOncePer: async (window: { key: string }, send: (started: () => void) => Promise<boolean>) => {
    if (store.mode === "down") return "failed";
    if (store.mode === "slow") return new Promise(() => {});
    // R100-I fix round: a store that answers, but only after 250 ms.
    if (store.mode === "delayed") await new Promise((resolve) => setTimeout(resolve, 250));
    if (store.claimed.has(window.key)) return "skipped";
    store.claimed.add(window.key);
    if (await send(() => {})) return "sent";
    store.claimed.delete(window.key);
    return "failed";
  },
  // R101-N item 1: the day's place given back after a send that did not go.
  giveBackOneUse: giveBackMock,
}));
/** The store's give-back, as onceADay's giveBackOneUse does it; a test may make it hang or fail. */
async function storeGiveBack(key: string): Promise<void> {
  if (store.mode !== "up") return;
  const count = store.days.get(key) ?? 0;
  if (count > 0) store.days.set(key, count - 1);
}
// R100-I item 2: the day's count per kind is a fixed window in the same store.
vi.mock("@/lib/rateLimit", () => ({
  consumeFixedWindow: async ({ key, limit }: { key: string; limit: number }) => {
    // Not fail-closed: a store error allows, as consumeFixedWindow does.
    if (store.mode === "down") return { allowed: true };
    if (store.mode === "slow") return new Promise(() => {});
    store.dayCalls += 1;
    if (store.mode === "delayed") await new Promise((resolve) => setTimeout(resolve, 250));
    const count = (store.days.get(key) ?? 0) + 1;
    store.days.set(key, count);
    return count > limit ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true };
  },
}));
vi.mock("@/lib/logger", () => ({
  logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import {
  OPERATOR_LINES_MAX,
  OPERATOR_NOTICE_CLAIM_BOUND_MS,
  OPERATOR_NOTICE_QUICK_BOUND_MS,
  OPERATOR_NOTICE_QUICK_CLAIM_BOUND_MS,
  OPERATOR_NOTICE_SEND_BOUND_MS,
  OPERATOR_NOTICES_PER_KIND_PER_DAY,
  notifyOperator,
  notifyOperatorAfterResponse,
  operatorNoticeRecentlySent,
  resetOperatorNoticesForTest,
  scrubOperatorLine,
} from "./operatorNotice";

// R82-OP: the one way the operator hears about trouble. It must work with the
// database down, so it is kept in memory: at most one email per kind an hour.
describe("notifyOperator", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
    store.mode = "up";
    store.claimed.clear();
    store.days.clear();
    store.dayCalls = 0;
    sendEmailMock.mockReset();
    sendEmailMock.mockResolvedValue(true);
    loggerErrorMock.mockReset();
    vi.stubEnv("ADMIN_EMAILS", "Ops@Example.com, second@example.com");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("sends once to every ADMIN_EMAILS address, with a fixed label", async () => {
    await notifyOperator("server-error", "A page failed", ["Route: /queue"]);

    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(["ops@example.com", "second@example.com"]);
    const [params, options] = sendEmailMock.mock.calls[0];
    expect(params.subject).toContain("A page failed");
    expect(params.html).toContain("Route: /queue");
    expect(options).toMatchObject({ label: "operator-notice" });
  });

  it("skips a second notice of the same kind within the hour", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T10:00:00Z") });
    await notifyOperator("server-error", "A page failed", ["one"]);
    vi.setSystemTime(new Date("2026-12-04T10:59:00Z"));
    await notifyOperator("server-error", "A page failed", ["two"]);
    expect(sendEmailMock).toHaveBeenCalledTimes(2); // two operators, one notice
    expect(operatorNoticeRecentlySent("server-error")).toBe(true);

    vi.setSystemTime(new Date("2026-12-04T11:00:01Z"));
    expect(operatorNoticeRecentlySent("server-error")).toBe(false);
    await notifyOperator("server-error", "A page failed", ["three"]);
    expect(sendEmailMock).toHaveBeenCalledTimes(4);
  });

  it("sends another kind in the same hour", async () => {
    await notifyOperator("server-error", "A page failed", ["one"]);
    await notifyOperator("pool-refused", "The daily limit refused a post", ["two"]);
    expect(sendEmailMock).toHaveBeenCalledTimes(4);
  });

  it("writes to the support address when ADMIN_EMAILS is unset", async () => {
    vi.stubEnv("ADMIN_EMAILS", "");
    await notifyOperator("server-error", "A page failed", ["one"]);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0].to).toBe(SUPPORT_EMAIL);
  });

  it("never throws when the send throws, and logs one error", async () => {
    sendEmailMock.mockRejectedValue(new Error("boom"));
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(false);
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
  });

  it("logs one error when the send does not go", async () => {
    sendEmailMock.mockResolvedValue(false);
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(false);
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
  });

  it("never waits past the bound when the send hangs", async () => {
    sendEmailMock.mockReturnValue(new Promise(() => {}));
    const started = Date.now();
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(false);
    const waited = Date.now() - started;
    expect(OPERATOR_NOTICE_SEND_BOUND_MS).toBeLessThanOrEqual(5_000);
    expect(waited).toBeLessThan(OPERATOR_NOTICE_SEND_BOUND_MS + 1_000);
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
  }, 8_000);

  it("hides an address, a bearer value and a key even in the subject", async () => {
    await notifyOperator("server-error", "Failed for someone@customer.example", ["Error: Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123456789"]);
    const { subject, html } = sendEmailMock.mock.calls[0][0];
    expect(`${subject}\n${html}`).not.toContain("someone@customer.example");
    expect(`${subject}\n${html}`).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("cuts each line at a word, and counts the lines past the email's cap instead of dropping them", async () => {
    const lines = Array.from({ length: OPERATOR_LINES_MAX + 3 }, (_, i) => `line ${i} ${"word ".repeat(100)}`);
    await notifyOperator("self-check", "Daily self-check", lines);
    const { html } = sendEmailMock.mock.calls[0][0] as { html: string };
    expect(html).toContain("line 0 word word");
    expect(html).not.toContain("word ".repeat(70));
    expect(html).toContain(`line ${OPERATOR_LINES_MAX - 1} `);
    expect(html).not.toContain(`line ${OPERATOR_LINES_MAX} `);
    expect(html).toContain("And 3 more lines.");
  });

  it("escapes HTML in a line", async () => {
    await notifyOperator("server-error", "A page failed", ["<script>alert(1)</script>"]);
    expect(sendEmailMock.mock.calls[0][0].html).not.toContain("<script>");
  });
});

// Fix round 1, item 1: redact what is secret, keep what is structure. Real call-site strings.
describe("scrubOperatorLine", () => {
  const CUID = "cmabcdefg0123456789xyzuvw";

  it("keeps a dynamic route path, the admin link and long error codes", () => {
    expect(scrubOperatorLine(`Route: POST /api/posts/${CUID}/publish`)).toBe(`Route: POST /api/posts/${CUID}/publish`);
    expect(scrubOperatorLine(`Look at it: /admin/workspaces/${CUID}`)).toBe(`Look at it: /admin/workspaces/${CUID}`);
    expect(scrubOperatorLine("INSTAGRAM_CAROUSEL_PROCESSING_ERROR 6, X_CREDITS_EXHAUSTED 5")).toBe(
      "INSTAGRAM_CAROUSEL_PROCESSING_ERROR 6, X_CREDITS_EXHAUSTED 5",
    );
    expect(scrubOperatorLine(`Workspace: ${CUID}`)).toBe(`Workspace: ${CUID}`);
  });

  it("hides a link page's token and a query string, keeping the rest of the path", () => {
    const out = scrubOperatorLine("Route: GET /v/Ab3dE_fGh1jKlMn0pQrStUvWxYz12345/report?month=2026-11&email=a");
    expect(out).toContain("/v/[token]/report");
    expect(out).not.toContain("Ab3dE_fGh1jKlMn0pQrStUvWxYz12345");
    expect(out).not.toContain("2026-11");
  });

  it("hides an email address, a JWT and an OpenAI-style key", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const key = "sk-proj-AbCdEf0123456789GhIjKlMnOpQrStUv";
    const out = scrubOperatorLine(`owner jane.doe@shop.example sent ${jwt} with ${key}`);
    expect(out).not.toContain("jane.doe@shop.example");
    expect(out).not.toContain("eyJhbGci");
    expect(out).not.toContain("SflKxwRJ");
    expect(out).not.toContain("AbCdEf0123456789");
    expect(out).toContain("owner [address] sent [hidden] with [hidden]");
  });

  it("hides a long mixed-case base64 secret that is not a path", () => {
    expect(scrubOperatorLine("signature AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+= done")).toBe("signature [hidden] done");
  });
});

// Fix round 1, item 3: one email per kind an hour for the whole service, claimed
// in the database; each process's own hour only when the database can't answer.
describe("notifyOperator across instances", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
    store.mode = "up";
    store.claimed.clear();
    store.days.clear();
    store.dayCalls = 0;
    sendEmailMock.mockReset();
    sendEmailMock.mockResolvedValue(true);
    loggerErrorMock.mockReset();
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a second instance in the same hour sends nothing when the first claimed it", async () => {
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(true);
    resetOperatorNoticesForTest(); // another process: its memory is empty
    await expect(notifyOperator("server-error", "A page failed", ["two"])).resolves.toBe(false);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("the database down: each process's own hour decides", async () => {
    store.mode = "down";
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(true);
    await expect(notifyOperator("server-error", "A page failed", ["two"])).resolves.toBe(false);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("the database slow: it sends after the claim bound, within the send bound", async () => {
    store.mode = "slow";
    const started = Date.now();
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(true);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(OPERATOR_NOTICE_CLAIM_BOUND_MS - 50);
    expect(waited).toBeLessThan(OPERATOR_NOTICE_SEND_BOUND_MS);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  }, 8_000);
});

// R100-I item 2: the notices share the day's email allowance with resets and
// failure emails, so each kind sends at most 4 a UTC day: counted in the
// database for the whole service, and in each process when the database is
// down or slow.
describe("notifyOperator: at most 4 of a kind a UTC day", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
    store.mode = "up";
    store.claimed.clear();
    store.days.clear();
    store.dayCalls = 0;
    sendEmailMock.mockReset();
    sendEmailMock.mockResolvedValue(true);
    loggerErrorMock.mockReset();
    giveBackMock.mockReset();
    giveBackMock.mockImplementation(storeGiveBack);
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  /** One notice of `kind` in each of `hours` (UTC, on 4 Dec); `newProcess`: each from a fresh process. */
  async function hourly(kind: "server-error" | "pool-refused", hours: number[], newProcess: boolean): Promise<boolean[]> {
    const sent: boolean[] = [];
    for (const hour of hours) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 4, hour, 5)));
      if (newProcess) resetOperatorNoticesForTest();
      sent.push(await notifyOperator(kind, "A page failed", [`hour ${hour}`]));
    }
    return sent;
  }

  it("four a day for the whole service while the database answers, one an hour each", async () => {
    expect(OPERATOR_NOTICES_PER_KIND_PER_DAY).toBe(4);
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    await expect(hourly("server-error", [1, 2, 3, 4, 5, 6], true)).resolves.toEqual([true, true, true, true, false, false]);
    expect(sendEmailMock).toHaveBeenCalledTimes(4);
    expect(loggerErrorMock).not.toHaveBeenCalled();

    // The next UTC day starts again.
    vi.setSystemTime(new Date("2026-12-05T00:10:00Z"));
    resetOperatorNoticesForTest();
    await expect(notifyOperator("server-error", "A page failed", ["next day"])).resolves.toBe(true);
    expect(sendEmailMock).toHaveBeenCalledTimes(5);
  });

  // R102: with two addresses, one refused every time and one reached, the notice
  // went: it keeps the hour and its day's place, so the four-a-day cap holds.
  it("one address reached and one refused: counted as sent, four a day still the cap", async () => {
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com, broken@example");
    sendEmailMock.mockImplementation(async (message: { to: string }) => message.to === "ops@example.com");
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    await expect(hourly("pool-refused", [1, 2, 3, 4, 5, 6], true)).resolves.toEqual([true, true, true, true, false, false]);
    // Four notices, each to both addresses; none after the day's four.
    expect(sendEmailMock).toHaveBeenCalledTimes(8);
  });

  // R100-I fix round: a quick notice (onRequestError's, 1 s in all) makes no
  // second database call for the day; its process's own four decide.
  it("a quick notice with a slow store (250 ms): the send starts right after the claim, the day's count stays in memory", async () => {
    store.mode = "delayed";
    store.dayCalls = 0;
    let startedAt = 0;
    const started = performance.now();
    sendEmailMock.mockImplementation(async () => {
      startedAt = performance.now() - started;
      return true;
    });
    await expect(notifyOperator("server-error", "A page failed", ["one"], { quick: true })).resolves.toBe(true);
    expect(store.dayCalls).toBe(0);
    expect(startedAt).toBeLessThan(250 + 150);
    expect(performance.now() - started).toBeLessThan(OPERATOR_NOTICE_QUICK_BOUND_MS);
  }, 5_000);

  it("quick notices keep their process's four a day while the database answers", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    const sent: boolean[] = [];
    for (const hour of [1, 2, 3, 4, 5]) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 4, hour, 5)));
      sent.push(await notifyOperator("server-error", "A page failed", [`hour ${hour}`], { quick: true }));
    }
    expect(sent).toEqual([true, true, true, true, false]);
    expect(store.dayCalls).toBe(0);
  });

  it("another kind has its own four", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    await hourly("server-error", [1, 2, 3, 4, 5], true);
    await expect(hourly("pool-refused", [6], true)).resolves.toEqual([true]);
  });

  // R101-N item 1: during a Resend outage four failed tries must not silence
  // the kind until 00:00 UTC: a place is used only by a notice that went.
  it("four failed sends then a good one: the good one goes (database answering, one process)", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    sendEmailMock.mockResolvedValue(false);
    await expect(hourly("server-error", [1, 2, 3, 4], false)).resolves.toEqual([false, false, false, false]);
    sendEmailMock.mockResolvedValue(true);
    await expect(hourly("server-error", [5], false)).resolves.toEqual([true]);
  });

  it("four failed sends then a good one: the good one goes (a new process each time)", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    sendEmailMock.mockRejectedValue(new Error("down"));
    await expect(hourly("server-error", [1, 2, 3, 4], true)).resolves.toEqual([false, false, false, false]);
    sendEmailMock.mockResolvedValue(true);
    await expect(hourly("server-error", [5, 6, 7, 8, 9], true)).resolves.toEqual([true, true, true, true, false]);
  });

  it("four failed sends then a good one: the good one goes (the database down, the process's count)", async () => {
    store.mode = "down";
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    sendEmailMock.mockResolvedValue(false);
    await expect(hourly("server-error", [1, 2, 3, 4], false)).resolves.toEqual([false, false, false, false]);
    sendEmailMock.mockResolvedValue(true);
    await expect(hourly("server-error", [5, 6, 7, 8, 9], false)).resolves.toEqual([true, true, true, true, false]);
  });

  it("quick notices: four failed sends then a good one, the good one goes", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    sendEmailMock.mockResolvedValue(false);
    const sent: boolean[] = [];
    for (const hour of [1, 2, 3, 4, 5]) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 4, hour, 5)));
      if (hour === 5) sendEmailMock.mockResolvedValue(true);
      sent.push(await notifyOperator("server-error", "A page failed", [`hour ${hour}`], { quick: true }));
    }
    expect(sent).toEqual([false, false, false, false, true]);
  });

  // R101-N fix round: the process's own count, too, holds only notices it sent.
  it("an instance that finds the hour held or skipped five times still sends its own notice later that day", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    const sent: boolean[] = [];
    for (const hour of [1, 2, 3, 4, 5]) {
      // Another instance claimed this hour's notice.
      store.claimed.add(`operator-notice:server-error:2026-12-04T${String(hour).padStart(2, "0")}`);
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 4, hour, 5)));
      sent.push(await notifyOperator("server-error", "A page failed", [`hour ${hour}`]));
    }
    expect(sent).toEqual([false, false, false, false, false]);
    await expect(hourly("server-error", [6], false)).resolves.toEqual([true]);
  });

  it("a give-back that hangs leaves the caller within the send bound", async () => {
    giveBackMock.mockReturnValue(new Promise(() => {}));
    sendEmailMock.mockResolvedValue(false);
    const started = Date.now();
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(false);
    expect(giveBackMock).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(OPERATOR_NOTICE_SEND_BOUND_MS + 500);
  }, 8_000);

  it("a give-back that fails leaves the caller within the send bound, with no throw", async () => {
    giveBackMock.mockRejectedValue(new Error("store down"));
    sendEmailMock.mockResolvedValue(false);
    const started = Date.now();
    await expect(notifyOperator("server-error", "A page failed", ["one"])).resolves.toBe(false);
    expect(giveBackMock).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(OPERATOR_NOTICE_SEND_BOUND_MS + 500);
  }, 8_000);

  it("a quick notice never gives back a database place (it took none)", async () => {
    sendEmailMock.mockResolvedValue(false);
    await expect(notifyOperator("server-error", "A page failed", ["one"], { quick: true })).resolves.toBe(false);
    expect(giveBackMock).not.toHaveBeenCalled();
  });

  it("the database down: each process keeps its own four", async () => {
    store.mode = "down";
    vi.useFakeTimers({ now: new Date("2026-12-04T00:00:00Z") });
    await expect(hourly("server-error", [1, 2, 3, 4, 5, 6], false)).resolves.toEqual([true, true, true, true, false, false]);
    expect(sendEmailMock).toHaveBeenCalledTimes(4);
    vi.setSystemTime(new Date("2026-12-05T00:10:00Z"));
    await expect(notifyOperator("server-error", "A page failed", ["next day"])).resolves.toBe(true);
  });
});

// Fix round 2, item 2a: in a request the notice goes after the response and
// the caller does not wait for it; with no request it is awaited.
describe("notifyOperatorAfterResponse", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
    store.mode = "up";
    store.claimed.clear();
    store.days.clear();
    store.dayCalls = 0;
    sendEmailMock.mockReset();
    sendEmailMock.mockResolvedValue(true);
    afterMock.mockReset();
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("inside a request scope: hands the send to after() and returns without sending", async () => {
    const tasks: Array<() => Promise<unknown>> = [];
    afterMock.mockImplementation((task: () => Promise<unknown>) => tasks.push(task));

    await notifyOperatorAfterResponse("ai-provider", "The AI provider refused Vibe Socials (401)", ["Route: /api/posts/auto-caption"]);

    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock).not.toHaveBeenCalled();
    await tasks[0]();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("outside a request scope (after() throws): sends before it returns", async () => {
    afterMock.mockImplementation(() => {
      throw new Error("`after` was called outside a request scope.");
    });

    await notifyOperatorAfterResponse("ai-provider", "The AI provider refused Vibe Socials (401)", ["Route: /api/posts/auto-caption"]);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });
});

// Fix round 2, item 3: a stored file's address ends in the customer's file name.
describe("scrubOperatorLine and blob addresses", () => {
  it.each([
    ["not encoded", "https://abc123.public.blob.vercel-storage.com/1764800000000-x7kq2-maria_lopez-surf-lesson.mp4"],
    ["encoded twice", "https://abc123.public.blob.vercel-storage.com/1764800000000-x7Kq2-Maria%2520Lopez%2520surf%2520lesson.mp4"],
    ["encoded", "https://abc123.public.blob.vercel-storage.com/1764800000000-x7Kq2-Maria%20Lopez%20surf%20lesson.mp4"],
  ])("cuts a %s Vercel Blob URL to its host and lead", (_kind, url) => {
    const out = scrubOperatorLine(`Error: fetch failed for ${url} (status 404)`);
    expect(out).not.toMatch(/maria|lopez|surf|lesson/i);
    expect(out).toContain("abc123.public.blob.vercel-storage.com/");
    expect(out).toContain("(status 404)");
  });
});

// R83: onRequestError's path is also once an hour for the whole service when
// the database answers quickly (a broken page on 10 instances is one email, not
// ten: the emails share Resend's daily quota with customers' password resets),
// and still holds the failed request at most 1 s.
describe("notifyOperator quick (short database claim, at most 1 s)", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
    store.mode = "up";
    store.claimed.clear();
    store.days.clear();
    store.dayCalls = 0;
    sendEmailMock.mockReset();
    sendEmailMock.mockResolvedValue(true);
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a second instance in the same hour sends nothing when the first claimed it", async () => {
    await expect(notifyOperator("server-error", "A page failed", ["one"], { quick: true })).resolves.toBe(true);
    resetOperatorNoticesForTest(); // another process: its memory is empty
    await expect(notifyOperator("server-error", "A page failed", ["two"], { quick: true })).resolves.toBe(false);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("waits for the claim no longer than OPERATOR_NOTICE_QUICK_CLAIM_BOUND_MS before its own hour decides", async () => {
    store.mode = "slow";
    const started = Date.now();
    await expect(notifyOperator("server-error", "A page failed", ["one"], { quick: true })).resolves.toBe(true);
    expect(OPERATOR_NOTICE_QUICK_CLAIM_BOUND_MS).toBeLessThan(OPERATOR_NOTICE_QUICK_BOUND_MS);
    expect(Date.now() - started).toBeLessThan(OPERATOR_NOTICE_QUICK_BOUND_MS);
  });
});

// Fix round 2, item 4: onRequestError's own path: at most 1 s whatever the database does.
describe("notifyOperator quick (memory only)", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
    store.mode = "slow";
    store.claimed.clear();
    store.days.clear();
    store.dayCalls = 0;
    sendEmailMock.mockReset();
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not wait for a slow database's claim past its short bound, and sends", async () => {
    sendEmailMock.mockResolvedValue(true);
    const started = Date.now();
    await expect(notifyOperator("server-error", "A page failed", ["one"], { quick: true })).resolves.toBe(true);
    expect(Date.now() - started).toBeLessThan(OPERATOR_NOTICE_CLAIM_BOUND_MS);
  });

  it("gives up a hanging send within OPERATOR_NOTICE_QUICK_BOUND_MS", async () => {
    sendEmailMock.mockReturnValue(new Promise(() => {}));
    const started = Date.now();
    await expect(notifyOperator("server-error", "A page failed", ["one"], { quick: true })).resolves.toBe(false);
    expect(OPERATOR_NOTICE_QUICK_BOUND_MS).toBe(1_000);
    expect(Date.now() - started).toBeLessThan(OPERATOR_NOTICE_QUICK_BOUND_MS + 300);
  }, 5_000);
});
