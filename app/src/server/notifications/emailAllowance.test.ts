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
const { rows, store } = vi.hoisted(() => ({ rows: new Map<string, Row>(), store: { failing: false } }));
vi.mock("@/lib/db", () => {
  const guard = () => {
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
          guard();
          const hit = [...rows.values()].filter((row) => matches(row, where));
          for (const row of hit) apply(row, data);
          return { count: hit.length };
        },
        create: async ({ data }: { data: Row }) => {
          guard();
          if (rows.has(data.key)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
          rows.set(data.key, { ...data });
          return data;
        },
        upsert: async ({ where, create, update }: { where: { key: string }; create: Row; update: Parameters<typeof apply>[1] }) => {
          guard();
          const row = rows.get(where.key);
          if (!row) {
            rows.set(create.key, { ...create });
            return create;
          }
          return apply(row, update);
        },
        findMany: async ({ where }: { where: Where }) => {
          guard();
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
  emailAllowanceSelfCheckLine,
  emailPriority,
  POST_SUCCESS_EMAIL_LABEL,
  takeEmailAllowance,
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
  it("post successes, new review alerts and client-upload notices are routine; every other kind is essential", () => {
    expect(emailPriority(POST_SUCCESS_EMAIL_LABEL)).toBe("routine");
    expect(emailPriority("reviews")).toBe("routine");
    expect(emailPriority("client-upload")).toBe("routine");
    for (const kind of [
      "post-outcome",
      "post-outcome-pair",
      "account-email",
      "approval-decision",
      "approval-requested",
      "digest",
      "reconnect",
      "monthly-report",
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

  it("an essential email is sent at 99 of 100 and not at 100", async () => {
    sentToday(99);
    await expect(sendEmail(message, essential)).resolves.toBe(true);
    expect(count(SENT_KEY)).toBe(100);

    await expect(sendEmailOutcome(message, essential)).resolves.toEqual({ sent: false, reason: "try_later" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(count(SENT_KEY)).toBe(100);
    // Held routine emails are counted on their own; an essential one is not one of them.
    expect(count(`emails-held:${DAY}`)).toBe(0);
  });

  it("a password reset is sent after 70 success emails (60 went, 10 were held)", async () => {
    for (let i = 0; i < 70; i += 1) await sendEmail(message, routine);
    expect(sendMock).toHaveBeenCalledTimes(60);
    expect(count(`emails-held:${DAY}`)).toBe(10);

    await expect(deliverAccountEmail("ana@example.com", { subject: "Reset", html: "<p>r</p>", text: "r" }, "password-reset")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(61);
    expect(count(SENT_KEY)).toBe(61);
  });

  it("account emails count in the same day: a security notice is held at 100 like any essential email", async () => {
    sentToday(100);
    await expect(deliverAccountEmail("ana@example.com", { subject: "Changed", html: "<p>c</p>", text: "c" }, "notice")).resolves.toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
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

  it("EMAIL_DAILY_LIMIT sets the day: at 300, routine emails go until 180", async () => {
    vi.stubEnv("EMAIL_DAILY_LIMIT", "300");
    sentToday(179);
    await expect(sendEmail(message, routine)).resolves.toBe(true);
    await expect(sendEmail(message, routine)).resolves.toBe(false);
    sentToday(299);
    await expect(sendEmail(message, essential)).resolves.toBe(true);
    await expect(sendEmail(message, essential)).resolves.toBe(false);
  });

  it("a store that fails lets the email go", async () => {
    store.failing = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sendEmail(message, routine)).resolves.toBe(true);
    await expect(takeEmailAllowance("reviews")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("a Resend quota refusal is counted for the day", async () => {
    sendMock.mockResolvedValue({
      data: null,
      error: { name: "daily_quota_exceeded", message: "You have reached your daily email sending quota.", statusCode: 429 },
    });
    await expect(sendEmail(message, { ...essential, throwOnRetryable: true })).resolves.toBe(false);
    await expect(sendEmail(message, essential)).resolves.toBe(false);
    expect(count(`emails-refused:${DAY}`)).toBe(2);
  });

  it("another Resend rejection is not counted as a quota refusal", async () => {
    sendMock.mockResolvedValue({ data: null, error: { name: "validation_error", message: "bad", statusCode: 422 } });
    await sendEmail(message, essential);
    expect(count(`emails-refused:${DAY}`)).toBe(0);
  });
});

describe("emailAllowanceSelfCheckLine", () => {
  const AT_CHECK = new Date("2026-12-05T07:35:00.000Z");

  it("names yesterday's held routine emails and Resend refusals", async () => {
    rows.set(`emails-held:${DAY}`, { key: `emails-held:${DAY}`, count: 12, expiresAt: new Date("2026-12-07T00:00:00Z") });
    rows.set(`emails-refused:${DAY}`, { key: `emails-refused:${DAY}`, count: 3, expiresAt: new Date("2026-12-07T00:00:00Z") });
    // Today's are not yesterday's.
    rows.set("emails-held:2026-12-05", { key: "emails-held:2026-12-05", count: 99, expiresAt: new Date("2026-12-08T00:00:00Z") });

    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe(
      "Yesterday 12 routine emails (post successes, review alerts, upload notices) were held to keep room for important ones, and 3 emails were refused by Resend. If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT.",
    );
  });

  it("is there when only one of the two counts is above zero", async () => {
    rows.set(`emails-refused:${DAY}`, { key: `emails-refused:${DAY}`, count: 1, expiresAt: new Date("2026-12-07T00:00:00Z") });
    await expect(emailAllowanceSelfCheckLine(AT_CHECK)).resolves.toBe(
      "Yesterday 0 routine emails (post successes, review alerts, upload notices) were held to keep room for important ones, and 1 email was refused by Resend. If this repeats, upgrade Resend and raise EMAIL_DAILY_LIMIT.",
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
