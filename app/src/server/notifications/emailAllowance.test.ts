import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// R92-E: every email the app sends shares one Resend account and its daily
// quota. One counter per UTC day, in the rate-limit store, keeps the last 40%
// of the day for essential emails. Resend is mocked (no network), and the store
// is an in-memory stand-in with the database's rules for the calls used.
const { sendMock, ResendMock } = vi.hoisted(() => {
  const sendMock = vi.fn();
  const ResendMock = vi.fn().mockImplementation(function ResendCtor() {
    return { emails: { send: sendMock } };
  });
  return { sendMock, ResendMock };
});
vi.mock("resend", () => ({ Resend: ResendMock }));

const { loggerWarnMock } = vi.hoisted(() => ({ loggerWarnMock: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: loggerWarnMock, error: vi.fn() },
}));

type Row = { key: string; count: number; expiresAt: Date };
type Where = { key?: string | { in: string[] }; count?: { lt: number }; expiresAt?: { lte: Date } };
const { rows, store } = vi.hoisted(() => ({ rows: new Map<string, Row>(), store: { failing: false, hanging: false } }));
vi.mock("@/lib/db", () => {
  // R100-I: a store that never answers (a Neon outage whose connections hang).
  const guard = async () => {
    if (store.hanging) await new Promise(() => {});
    if (store.failing) throw new Error("connection refused");
  };
  const matches = (row: Row, where: Where) => {
    if (typeof where.key === "string" && row.key !== where.key) return false;
    if (typeof where.key === "object" && !where.key.in.includes(row.key)) return false;
    if (where.count && !(row.count < where.count.lt)) return false;
    if (where.expiresAt && !(row.expiresAt.getTime() <= where.expiresAt.lte.getTime())) return false;
    return true;
  };
  const apply = (row: Row, data: { count?: number | { increment: number }; expiresAt?: Date }) => {
    const count = typeof data.count === "object" ? row.count + data.count.increment : (data.count ?? row.count);
    const next = { ...row, count, expiresAt: data.expiresAt ?? row.expiresAt };
    rows.set(row.key, next);
    return next;
  };
  return {
    prisma: {
      rateLimitEntry: {
        updateMany: async ({ where, data }: { where: Where; data: Parameters<typeof apply>[1] }) => {
          await guard();
          const hit = [...rows.values()].filter((row) => matches(row, where));
          for (const row of hit) apply(row, data);
          return { count: hit.length };
        },
        create: async ({ data }: { data: Row }) => {
          await guard();
          if (rows.has(data.key)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
          rows.set(data.key, { ...data });
          return data;
        },
        upsert: async ({ where, create, update }: { where: { key: string }; create: Row; update: Parameters<typeof apply>[1] }) => {
          await guard();
          const row = rows.get(where.key);
          if (!row) {
            rows.set(create.key, { ...create });
            return create;
          }
          return apply(row, update);
        },
        findUnique: async ({ where }: { where: { key: string } }) => {
          await guard();
          return rows.get(where.key) ?? null;
        },
        findMany: async ({ where }: { where: Where }) => {
          await guard();
          return [...rows.values()].filter((row) => matches(row, where));
        },
        deleteMany: async () => ({ count: 0 }),
      },
    },
  };
});
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperatorAfterResponse: vi.fn(async () => {}) }));

import { deliverAccountEmail } from "@/lib/accountEmails";
import { sendEmail, sendEmailOutcome } from "@/server/notifications/email";
import {
  countAcceptedEmail,
  EMAIL_STORE_BOUND_MS,
  emailAllowanceSelfCheckLine,
  emailAllowed,
  emailPriority,
  POST_SUCCESS_EMAIL_LABEL,
} from "@/server/notifications/emailAllowance";

const DAY = "2026-12-04";
const NOW = new Date(`${DAY}T09:00:00.000Z`);
const SENT_KEY = `emails-sent:${DAY}`;
const message = { to: "owner@example.com", subject: "Hi", html: "<p>hi</p>" };
const routine = { label: POST_SUCCESS_EMAIL_LABEL };
const essential = { label: "approval-decision" };

/** The day's count as if `count` emails had gone already. */
function sentToday(count: number, day = DAY) {
  rows.set(`emails-sent:${day}`, { key: `emails-sent:${day}`, count, expiresAt: new Date(`${day}T23:59:59.999Z`) });
}
const count = (key: string) => rows.get(key)?.count ?? 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubEnv("EMAIL_DAILY_LIMIT", "");
  vi.stubEnv("LIMIT_ACCOUNT_EMAILS_PER_DAY", "");
  rows.clear();
  store.failing = false;
  store.hanging = false;
  sendMock.mockReset();
  sendMock.mockResolvedValue({ data: { id: "email_1" }, error: null });
  loggerWarnMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("emailPriority", () => {
  it("post successes, new review alerts, client-upload notices and monthly reports are routine; every other kind is essential", () => {
    expect(emailPriority(POST_SUCCESS_EMAIL_LABEL)).toBe("routine");
    expect(emailPriority("reviews")).toBe("routine");
    expect(emailPriority("client-upload")).toBe("routine");
    // R105-B: the 1st's reports must not use the room password resets need.
    expect(emailPriority("monthly-report")).toBe("routine");
    expect(emailPriority("monday-email")).toBe("routine");
    expect(emailPriority("member-joined")).toBe("routine");
    for (const kind of [
      "post-outcome",
      "post-outcome-pair",
      "account-email",
      "approval-decision",
      "approval-requested",
      "digest",
      "reconnect",
      "operator-notice",
      "unlabelled",
    ]) {
      expect(emailPriority(kind), kind).toBe("essential");
    }
  });
});

describe("the day's email allowance, through sendEmail", () => {
  it("a routine email is sent when the day's count is 59 of 100, and held (not sent, not an error) at 60", async () => {
    sentToday(59);
    await expect(sendEmail(message, routine)).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(60);

    await expect(sendEmail(message, { ...routine, throwOnRetryable: true })).resolves.toBe(false);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(count(SENT_KEY)).toBe(60);
    expect(count(`emails-held:${DAY}`)).toBe(1);
  });

  it("a new review alert and a client-upload notice are held at 60 too", async () => {
    sentToday(60);
    await expect(sendEmail(message, { idempotencyKey: "reviews/u1/loc/2026-12-04", throwOnRetryable: true })).resolves.toBe(false);
    await expect(sendEmail(message, { idempotencyKey: "client-upload/l1/h/u1", throwOnRetryable: true })).resolves.toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
    expect(count(`emails-held:${DAY}`)).toBe(2);
  });

  it("a monthly report is held at 60 too (R105-B)", async () => {
    sentToday(60);
    await expect(
      sendEmail(message, { idempotencyKey: "monthly-report/ws-1/2026-11/u1", throwOnRetryable: true }),
    ).resolves.toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
    expect(count(`emails-held:${DAY}`)).toBe(1);
  });

  it("an essential email is sent at 79 of 100 and not at 80", async () => {
    sentToday(79);
    await expect(sendEmail(message, essential)).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(80);

    await expect(sendEmailOutcome(message, essential)).resolves.toEqual({ sent: false, reason: "try_later" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(count(SENT_KEY)).toBe(80);
    // Held routine and held essential emails are counted apart.
    expect(count(`emails-held:${DAY}`)).toBe(0);
    expect(count(`emails-held-essential:${DAY}`)).toBe(1);
  });

  it("a password reset is sent after 70 success emails (60 went, 10 were held)", async () => {
    // R93-F: ten different emails held; the same one held again counts once (below).
    for (let i = 0; i < 70; i += 1) await sendEmail({ ...message, to: `owner${i}@example.com` }, routine);
    expect(sendMock).toHaveBeenCalledTimes(60);
    expect(count(`emails-held:${DAY}`)).toBe(10);

    await expect(deliverAccountEmail("ana@example.com", { subject: "Reset", html: "<p>r</p>", text: "r" }, "password-reset")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(61);
    expect(count(SENT_KEY)).toBe(61);
  });

  // R100-I item 4: a security notice (the old address's only undo link) is never held, and still counts.
  it("a security notice is never held by the day's allowance, at 100 or past it, and still counts in the day", async () => {
    sentToday(100);
    await expect(deliverAccountEmail("ana@example.com", { subject: "Changed", html: "<p>c</p>", text: "c" }, "notice")).resolves.toBe(true);
    sentToday(150);
    await expect(deliverAccountEmail("ana@example.com", { subject: "Changed", html: "<p>c</p>", text: "c" }, "notice")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(count(SENT_KEY)).toBe(151);
    expect(count(`emails-held-essential:${DAY}`)).toBe(0);
  });

  it("the other account emails are still held at 100", async () => {
    sentToday(100);
    await expect(deliverAccountEmail("ana@example.com", { subject: "Reset", html: "<p>r</p>", text: "r" }, "password-reset")).resolves.toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
  });

  // Fix round 1 (L): the routes word a held account email as the day's limit ("after midnight UTC").
  it("an account email the day's allowance holds is reported as skipped for the service's day", async () => {
    sentToday(100);
    const onSkipped = vi.fn();
    await expect(
      deliverAccountEmail("ana@example.com", { subject: "Verify", html: "<p>v</p>", text: "v" }, "verify", { onSkipped }),
    ).resolves.toBe(false);
    expect(onSkipped).toHaveBeenCalledWith("service-day");
    expect(sendMock).not.toHaveBeenCalled();
  });

  // Red team follow-up 2026-12-24: throwaway accounts could use the whole day
  // of email, so its last 20% is kept for the emails people can't do without.
  it("at 80% of the day other essential emails stop; account, billing and operator emails go until the limit", async () => {
    const kept = [
      { label: "account-email" },
      { label: "operator-notice" },
      { idempotencyKey: "free-run-ceiling/d/0" },
      { idempotencyKey: "billing/trial-ending/w1/u1/t" },
      { idempotencyKey: "stripe-payment-failed/in_1/u1" },
    ];
    sentToday(79);
    await expect(sendEmail(message, essential)).resolves.toBe(true);
    await expect(sendEmail(message, essential)).resolves.toBe(false);
    for (const options of kept) {
      sentToday(99);
      await expect(sendEmail(message, options)).resolves.toBe(true);
      await expect(sendEmail(message, options)).resolves.toBe(false);
    }
    await expect(sendEmail(message, { label: "security-notice" })).resolves.toBe(true);
  });

  it("the count is per UTC day: a full day does not hold the first email after 00:00 UTC", async () => {
    sentToday(100);
    vi.setSystemTime(new Date(`${DAY}T23:59:59.000Z`));
    await expect(sendEmail(message, essential)).resolves.toBe(false);

    vi.setSystemTime(new Date("2026-12-05T00:00:00.000Z"));
    await expect(sendEmail(message, routine)).resolves.toBe(true);
    expect(count("emails-sent:2026-12-05")).toBe(1);
    expect(count(SENT_KEY)).toBe(100);
  });

  it("EMAIL_DAILY_LIMIT sets the day: at 300, routine emails go until 180 and essential ones until 240", async () => {
    vi.stubEnv("EMAIL_DAILY_LIMIT", "300");
    sentToday(179);
    await expect(sendEmail(message, routine)).resolves.toBe(true);
    await expect(sendEmail(message, routine)).resolves.toBe(false);
    sentToday(239);
    await expect(sendEmail(message, essential)).resolves.toBe(true);
    await expect(sendEmail(message, essential)).resolves.toBe(false);
  });

  // R93-F item 2: a held email is counted once a day per identity, so a notice
  // tried again (onceADay.ts lets its claim go when nothing went out) is not
  // counted again.
  it("the same held notice tried 25 times counts once per recipient", async () => {
    sentToday(60);
    const notice = (to: string) =>
      sendEmail({ ...message, to }, { idempotencyKey: `client-upload/l1/h/${to}`, throwOnRetryable: true });
    for (let i = 0; i < 25; i += 1) {
      await notice("a@example.com");
      await notice("b@example.com");
    }
    expect(sendMock).not.toHaveBeenCalled();
    expect(count(`emails-held:${DAY}`)).toBe(2);
  });

  it("without an idempotency key, the same kind to the same recipient counts once; two different notices count two", async () => {
    sentToday(60);
    for (let i = 0; i < 25; i += 1) await sendEmail(message, routine);
    expect(count(`emails-held:${DAY}`)).toBe(1);
    await sendEmail(message, { label: "reviews" });
    expect(count(`emails-held:${DAY}`)).toBe(2);
  });

  it("a held essential email the same, and the marks name no address", async () => {
    sentToday(100);
    for (let i = 0; i < 25; i += 1) await sendEmail(message, essential);
    expect(count(`emails-held-essential:${DAY}`)).toBe(1);
    await sendEmail(message, { idempotencyKey: "reconnect/c1/2026-12-04/u1" });
    expect(count(`emails-held-essential:${DAY}`)).toBe(2);
    for (const key of rows.keys()) expect(key).not.toContain("owner@example.com");
    const marks = [...rows.values()].filter((row) => row.key.startsWith("email-held-once:"));
    expect(marks).toHaveLength(2);
    // Each mark outlives the day by no more than the counts do.
    for (const mark of marks) expect(mark.expiresAt.getTime()).toBeGreaterThan(new Date(`${DAY}T23:59:59.000Z`).getTime());
  });

  // R109-C fix round 1: the mark is a keyed hash (lib/emailLimitKey.ts), so an
  // address cannot be confirmed against it without the server secret.
  it("a held email's mark depends on the server secret", async () => {
    sentToday(60);
    vi.stubEnv("NEXTAUTH_SECRET", "secret-one");
    await sendEmail(message, routine);
    const first = [...rows.keys()].filter((key) => key.startsWith("email-held-once:"));
    rows.clear();
    sentToday(60);
    vi.stubEnv("NEXTAUTH_SECRET", "secret-two");
    await sendEmail(message, routine);
    const second = [...rows.keys()].filter((key) => key.startsWith("email-held-once:"));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe(first[0]);
  });

  it("the next day the same held notice counts again", async () => {
    sentToday(60);
    await sendEmail(message, routine);
    vi.setSystemTime(new Date("2026-12-05T09:00:00.000Z"));
    sentToday(60, "2026-12-05");
    await sendEmail(message, routine);
    expect(count(`emails-held:${DAY}`)).toBe(1);
    expect(count("emails-held:2026-12-05")).toBe(1);
  });

  it("a store that fails lets the email go", async () => {
    store.failing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sendEmail(message, routine)).resolves.toBe(true);
    await expect(emailAllowed("reviews")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  // R100-I item 1: in a Neon outage whose connections hang, the read of the
  // day's count and the accepted-count write each give up after
  // EMAIL_STORE_BOUND_MS, so the email still goes and the send answers.
  it("a store that never answers lets the email go, and the send answers within twice the store bound", async () => {
    store.hanging = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const started = performance.now();
    await expect(sendEmail(message, essential)).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(2 * EMAIL_STORE_BOUND_MS + 150);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(EMAIL_STORE_BOUND_MS).toBeLessThanOrEqual(300);
  }, 5_000);

  it("a store that never answers: emailAllowed and countAcceptedEmail each answer within the bound", async () => {
    store.hanging = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    let started = performance.now();
    await expect(emailAllowed("reviews")).resolves.toBe(true);
    expect(performance.now() - started).toBeLessThan(EMAIL_STORE_BOUND_MS + 100);
    started = performance.now();
    await expect(countAcceptedEmail("digest/u1/2026-12-04")).resolves.toBeUndefined();
    expect(performance.now() - started).toBeLessThan(EMAIL_STORE_BOUND_MS + 100);
  }, 5_000);

  it("a Resend quota refusal is counted for the day", async () => {
    sendMock.mockResolvedValue({
      data: null,
      error: { name: "daily_quota_exceeded", message: "You have reached your daily email sending quota.", statusCode: 429 },
    });
    await expect(sendEmail(message, { ...essential, throwOnRetryable: true })).resolves.toBe(false);
    await expect(sendEmail(message, essential)).resolves.toBe(false);
    expect(count(`emails-refused:${DAY}`)).toBe(2);
  });

  // Fix round 1 (M): only an email Resend accepted counts, and a keyed email counts once.
  it("a send Resend did not accept (5xx, rate limit, network error, refusal) does not count", async () => {
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "application_error", message: "down", statusCode: 500 } });
    await expect(sendEmail(message, essential)).resolves.toBe(false);
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "internal_server_error", message: "down", statusCode: 503 } });
    await expect(sendEmail(message, { idempotencyKey: "digest/u1/2026-12-04", throwOnRetryable: true })).rejects.toThrow();
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "rate_limit_exceeded", message: "slow", statusCode: 429 } });
    await expect(sendEmail(message, { idempotencyKey: "digest/u1/2026-12-04", throwOnRetryable: true })).rejects.toThrow();
    sendMock.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(sendEmail(message, { idempotencyKey: "digest/u1/2026-12-04", throwOnRetryable: true })).rejects.toThrow();
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "validation_error", message: "bad", statusCode: 422 } });
    await expect(sendEmail(message, essential)).resolves.toBe(false);
    expect(count(SENT_KEY)).toBe(0);
  });

  it("a Resend outage at 79 does not use the day: once Resend recovers, the essential email goes", async () => {
    sentToday(79);
    sendMock.mockResolvedValue({ data: null, error: { name: "application_error", message: "down", statusCode: 500 } });
    for (let i = 0; i < 5; i += 1) await sendEmail(message, essential);
    expect(count(SENT_KEY)).toBe(79);
    sendMock.mockResolvedValue({ data: { id: "email_2" }, error: null });
    await expect(sendEmail(message, essential)).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(80);
    await expect(sendEmail(message, essential)).resolves.toBe(false);
  });

  it("five retried failures of one keyed email, then a success, count 1", async () => {
    const options = { idempotencyKey: "post-outcome/job-1/first", throwOnRetryable: true };
    for (let i = 0; i < 5; i += 1) {
      sendMock.mockResolvedValueOnce({ data: null, error: { name: "internal_server_error", message: "down", statusCode: 502 } });
      await expect(sendEmail(message, options)).rejects.toThrow();
    }
    await expect(sendEmail(message, options)).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(1);
  });

  it("a Feed and Story pair (two halves sent under one key) counts 1", async () => {
    const options = { idempotencyKey: "post-outcome-pair/job-1/first", throwOnRetryable: true };
    await expect(sendEmail(message, options)).resolves.toBe(true);
    await expect(sendEmail(message, options)).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(1);
  });

  it("a replay of an accepted key, in a later run, counts 0", async () => {
    const options = { idempotencyKey: "reconnect/conn-1/2026-12-04/u1", throwOnRetryable: true };
    await sendEmail(message, options);
    expect(count(SENT_KEY)).toBe(1);
    vi.setSystemTime(new Date(`${DAY}T15:00:00.000Z`));
    await expect(sendEmail(message, options)).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(1);
  });

  it("Resend's already_sent answer counts 0", async () => {
    sendMock.mockResolvedValueOnce({ data: null, error: { name: "invalid_idempotent_request", message: "used", statusCode: 409 } });
    await expect(sendEmail(message, { idempotencyKey: "digest/u1/2026-12-04", throwOnRetryable: true })).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(0);
  });

  it("emails without a key count once per acceptance", async () => {
    await sendEmail(message, essential);
    await sendEmail(message, essential);
    expect(count(SENT_KEY)).toBe(2);
  });

  it("a key's mark lasts a day", async () => {
    await sendEmail(message, { idempotencyKey: "digest/u1/2026-12-04" });
    expect(rows.get("email-key:digest/u1/2026-12-04")!.expiresAt.getTime()).toBe(NOW.getTime() + 24 * 60 * 60 * 1000);
  });

  it("another Resend rejection is not counted as a quota refusal", async () => {
    sendMock.mockResolvedValue({ data: null, error: { name: "validation_error", message: "bad", statusCode: 422 } });
    await sendEmail(message, essential);
    expect(count(`emails-refused:${DAY}`)).toBe(0);
  });
});

describe("emailAllowanceSelfCheckLine", () => {
  const AT_CHECK = new Date("2026-12-05T07:35:00.000Z");

  const put = (kind: string, n: number) =>
    rows.set(`${kind}:${DAY}`, { key: `${kind}:${DAY}`, count: n, expiresAt: new Date("2026-12-07T00:00:00Z") });
  const TAIL = " If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT (now 100).";

  it("names yesterday's held routine emails, held important emails and Resend refusals", async () => {
    put("emails-held", 12);
    put("emails-held-essential", 4);
    put("emails-refused", 3);
    // Today's are not yesterday's.
    rows.set("emails-held:2026-12-05", { key: "emails-held:2026-12-05", count: 99, expiresAt: new Date("2026-12-08T00:00:00Z") });

    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe(
      "Yesterday 12 routine emails (post successes, review alerts, uploads, new members, reports) were held to keep room for important ones, 4 important emails were held at the limit, and 3 emails were refused by Resend." +
        TAIL,
    );
  });

  it("leaves out the parts that are zero", async () => {
    put("emails-held", 1);
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe(
      "Yesterday 1 routine email (post successes, review alerts, uploads, new members, reports) was held to keep room for important ones." + TAIL,
    );
    rows.clear();
    put("emails-held-essential", 1);
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe(
      "Yesterday 1 important email was held at the limit." + TAIL,
    );
    rows.clear();
    put("emails-refused", 2);
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe("Yesterday 2 emails were refused by Resend." + TAIL);
    rows.clear();
    put("emails-held", 5);
    put("emails-refused", 1);
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe(
      "Yesterday 5 routine emails (post successes, review alerts, uploads, new members, reports) were held to keep room for important ones, and 1 email was refused by Resend." +
        TAIL,
    );
  });

  // R115-C: the line states the limit in force, so a raise that did not take is seen.
  it("states the EMAIL_DAILY_LIMIT in force", async () => {
    vi.stubEnv("EMAIL_DAILY_LIMIT", "300");
    put("emails-refused", 2);
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe(
      "Yesterday 2 emails were refused by Resend. If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT (now 300).",
    );
  });

  it("is absent when both counts are zero", async () => {
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBeNull();
  });

  it("the counts written while sending are the ones read the next morning", async () => {
    sentToday(60);
    await sendEmail(message, routine);
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toMatch(/^Yesterday 1 routine email \(/);
  });

  it("keeps each count until the next day's check has read it", async () => {
    sentToday(60);
    await sendEmail(message, routine);
    expect(rows.get(`emails-held:${DAY}`)!.expiresAt.getTime()).toBeGreaterThan(AT_CHECK.getTime());
  });
});

// R92-E: the rule holds only if no email reaches Resend another way.
describe("every send path goes through the shared sender", () => {
  const SRC = fileURLToPath(new URL("../..", import.meta.url));
  const sourceFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
    });
  const files = sourceFiles(SRC).map((path) => ({
    file: relative(SRC, path).split("\\").join("/"),
    source: readFileSync(path, "utf8"),
  }));

  it("only server/notifications/email.ts uses the Resend client or its API", () => {
    const users = files
      .filter(({ source }) => /from\s+["']resend["']|require\(\s*["']resend["']\s*\)|api\.resend\.com|\.emails\.send\(/.test(source))
      .map(({ file }) => file);
    expect(users).toEqual(["server/notifications/email.ts"]);
  });

  it("account emails are sent with the shared sender", () => {
    const source = files.find(({ file }) => file === "lib/accountEmails.ts")!.source;
    expect(source).toMatch(/sendEmailOutcome\(/);
  });

  it("the routine kinds are the ones the review alert and client-upload senders use", () => {
    const keyOf = (file: string) => /idempotencyKey:\s*`([a-z-]+)\//.exec(files.find((f) => f.file === file)!.source)?.[1];
    expect(emailPriority(keyOf("server/jobs/reviewAlerts.ts")!)).toBe("routine");
    expect(emailPriority(keyOf("server/uploadLink.ts")!)).toBe("routine");
  });
});

// Red team 2026-12-24: any loop that emails someone (submit a post, reject it,
// submit again) could use the whole service's day. One address never gets
// more than 30% of it.
describe("one address's share of the day", () => {
  const send = (to: string, label: string) => sendEmail({ ...message, to }, { label });

  it("stops at 30 of 100 for one address, whatever the kinds and the letter case, and others still get theirs", async () => {
    for (let i = 0; i < 30; i += 1) {
      await expect(send(i % 2 ? "Owner@Example.com" : "owner@example.com", i % 3 ? "approval-requested" : "approval-decision")).resolves.toBe(true);
    }
    await expect(send("owner@example.com", "digest")).resolves.toBe(false);
    await expect(send("other@example.com", "digest")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(31);
    for (const key of rows.keys()) expect(key.toLowerCase()).not.toContain("example.com");
  });

  it("keeps room in it for important email: success emails stop at 18 of the 30, and a failure email still goes", async () => {
    for (let i = 0; i < 30; i += 1) await send("owner@example.com", POST_SUCCESS_EMAIL_LABEL);
    expect(sendMock).toHaveBeenCalledTimes(18);
    await expect(send("owner@example.com", "post-outcome")).resolves.toBe(true);
    await expect(send("other@example.com", POST_SUCCESS_EMAIL_LABEL)).resolves.toBe(true);
  });

  it("never holds account emails, security notices or operator notices for it, nor counts them", async () => {
    for (let i = 0; i < 30; i += 1) await send("owner@example.com", "approval-decision");
    for (const label of ["account-email", "security-notice", "operator-notice", "free-run-ceiling"]) {
      await expect(send("owner@example.com", label), label).resolves.toBe(true);
      await send("fresh@example.com", label);
    }
    expect([...rows.values()].filter((row) => row.key.startsWith("emails-to:"))).toHaveLength(1);
  });

  it("starts again the next UTC day, and grows with EMAIL_DAILY_LIMIT", async () => {
    for (let i = 0; i < 31; i += 1) await send("owner@example.com", "approval-decision");
    vi.setSystemTime(new Date("2026-12-05T09:00:00.000Z"));
    await expect(send("owner@example.com", "approval-decision")).resolves.toBe(true);
    vi.stubEnv("EMAIL_DAILY_LIMIT", "200");
    for (let i = 0; i < 59; i += 1) await expect(send("owner@example.com", "approval-decision")).resolves.toBe(true);
    await expect(send("owner@example.com", "approval-decision")).resolves.toBe(false);
  });
});
