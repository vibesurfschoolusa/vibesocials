import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { emailLimitKey } from "@/lib/emailLimitKey";

// Mock the `resend` package itself (mirrors server/notifications/email.test.ts)
// so no real network call can ever happen from this file. `deliverAccountEmail`
// calls `new Resend(apiKey)`, and an arrow function cannot be a `new` target
// (vitest surfaces "is not a constructor"), so the mock implementation is a
// real `function` returning the constructed instance.
const { sendMock, ResendMock } = vi.hoisted(() => {
  const sendMock = vi.fn();
  const ResendMock = vi.fn().mockImplementation(function ResendCtor() {
    return { emails: { send: sendMock } };
  });
  return { sendMock, ResendMock };
});

vi.mock("resend", () => ({
  Resend: ResendMock,
}));

const { loggerErrorMock, loggerWarnMock } = vi.hoisted(() => ({ loggerErrorMock: vi.fn(), loggerWarnMock: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: loggerWarnMock, error: loggerErrorMock },
}));

// R85-A: the daily caps count in the rate-limit store; an in-memory stand-in
// with the store's rule (a use past `limit` is refused), so no database loads.
const { consumeFixedWindowMock, counts, notifyOperatorMock } = vi.hoisted(() => {
  const counts = new Map<string, number>();
  const consumeFixedWindowMock = vi.fn(async ({ key, limit }: { key: string; limit: number }) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count > limit ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true };
  });
  return { consumeFixedWindowMock, counts, notifyOperatorMock: vi.fn(async () => {}) };
});
vi.mock("@/lib/rateLimit", () => ({ consumeFixedWindow: consumeFixedWindowMock }));

// R85-A fix round 2: the 2-minute gap is a row holding when the gap ends.
const { gapRows } = vi.hoisted(() => ({ gapRows: new Map<string, { key: string; count: number; expiresAt: Date }>() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    rateLimitEntry: {
      updateMany: async ({ where, data }: { where: { key: string; expiresAt: { lte: Date } }; data: { count: number; expiresAt: Date } }) => {
        const row = gapRows.get(where.key);
        if (!row || row.expiresAt.getTime() > where.expiresAt.lte.getTime()) return { count: 0 };
        gapRows.set(where.key, { ...row, ...data });
        return { count: 1 };
      },
      create: async ({ data }: { data: { key: string; count: number; expiresAt: Date } }) => {
        if (gapRows.has(data.key)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        gapRows.set(data.key, data);
        return data;
      },
    },
  },
}));
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperatorAfterResponse: notifyOperatorMock }));
// R92-E: the send is the shared sender's; its day of email is tested in
// server/notifications/emailAllowance.test.ts and always has room here.
const { emailAllowedMock } = vi.hoisted(() => ({ emailAllowedMock: vi.fn<(kind: string) => Promise<boolean>>(async () => true) }));
vi.mock("@/server/notifications/emailAllowance", () => ({
  emailAllowed: emailAllowedMock,
  countAcceptedEmail: vi.fn(async () => {}),
  countResendQuotaRefusal: vi.fn(async () => {}),
}));

import {
  buildAccountDeletedEmail,
  buildEmailChangeEmail,
  buildEmailChangedNoticeEmail,
  buildPasswordChangedEmail,
  buildPasswordResetEmail,
  buildVerifyEmail,
  accountEmailNetworkAllowed,
  deliverAccountEmail,
} from "./accountEmails";
import { SUPPORT_EMAIL } from "./siteInfo";

const BASE_URL = "https://app.vibesocials.com";
const RAW_TOKEN = "RAWTOKEN-abc123_sentinel-XYZ";

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("buildPasswordResetEmail", () => {
  it("uses a sentence-case subject", () => {
    const { subject } = buildPasswordResetEmail({
      to: "user@example.com",
      rawToken: RAW_TOKEN,
      baseUrl: BASE_URL,
    });
    expect(subject).toBe("Reset your Vibe Socials password");
  });

  it("embeds the raw token ONLY in a URL fragment link in both html and text", () => {
    const { html, text } = buildPasswordResetEmail({
      to: "user@example.com",
      rawToken: RAW_TOKEN,
      baseUrl: BASE_URL,
    });
    const link = `${BASE_URL}/reset-password#${RAW_TOKEN}`;

    expect(html).toContain(link);
    expect(text).toContain(link);
    // Fragment only — the token is never a query parameter (SEC-1).
    expect(html).not.toContain("?token=");
    expect(text).not.toContain("?token=");
    // The raw token appears exactly once in each body: inside the link.
    expect(countOccurrences(html, RAW_TOKEN)).toBe(1);
    expect(countOccurrences(text, RAW_TOKEN)).toBe(1);
  });
});

// R55 new-customer L1, pages-a L1: a new request cancels the unused link
// before it, so the email says only the newest one works.
describe("buildPasswordResetEmail: the newest link", () => {
  const LINE = "If you asked more than once, only the link in the newest email works.";
  it("carries the line in both the text and the html", () => {
    const { html, text } = buildPasswordResetEmail({ to: "user@example.com", rawToken: RAW_TOKEN, baseUrl: BASE_URL });
    expect(text).toContain(LINE);
    expect(html).toContain(LINE);
    expect(countOccurrences(text, LINE)).toBe(1);
    expect(countOccurrences(html, LINE)).toBe(1);
  });
});

// R56 new-customer L2, pages-a-2 L2: the verify and email-change links work
// the same way, so their emails say so too; the reset email is unchanged.
describe("the newest link, in the verify and email-change emails", () => {
  const LINE = "If you asked more than once, only the link in the newest email works.";
  for (const [name, build] of [
    ["buildVerifyEmail", buildVerifyEmail],
    ["buildEmailChangeEmail", buildEmailChangeEmail],
  ] as const) {
    it(`${name} carries the line once in both the text and the html`, () => {
      const { html, text } = build({ to: "user@example.com", rawToken: RAW_TOKEN, baseUrl: BASE_URL });
      expect(countOccurrences(text, LINE)).toBe(1);
      expect(countOccurrences(html, LINE)).toBe(1);
    });
  }

  it("the reset email's note is unchanged", () => {
    const { text } = buildPasswordResetEmail({ to: "user@example.com", rawToken: RAW_TOKEN, baseUrl: BASE_URL });
    expect(text).toContain(
      "This link expires in 60 minutes. If you asked more than once, only the link in the newest email works. If you didn't request a password reset, you can safely ignore this email — your password won't change.",
    );
  });
});

describe("buildVerifyEmail", () => {
  it("uses a sentence-case subject", () => {
    const { subject } = buildVerifyEmail({
      to: "user@example.com",
      rawToken: RAW_TOKEN,
      baseUrl: BASE_URL,
    });
    expect(subject).toBe("Verify your email address");
  });

  it("embeds the raw token ONLY in a URL fragment link in both html and text", () => {
    const { html, text } = buildVerifyEmail({
      to: "user@example.com",
      rawToken: RAW_TOKEN,
      baseUrl: BASE_URL,
    });
    const link = `${BASE_URL}/verify-email#${RAW_TOKEN}`;

    expect(html).toContain(link);
    expect(text).toContain(link);
    expect(html).not.toContain("?token=");
    expect(text).not.toContain("?token=");
    expect(countOccurrences(html, RAW_TOKEN)).toBe(1);
    expect(countOccurrences(text, RAW_TOKEN)).toBe(1);
  });
});

describe("buildPasswordChangedEmail", () => {
  it("says the password changed and what to do if it was not them", () => {
    const { subject, html, text } = buildPasswordChangedEmail({ baseUrl: `${BASE_URL}/` });

    expect(subject).toBe("Your Vibe Socials password was changed");
    // R18 new-customer L2 follow-up: someone still signed in sees the notice on
    // the sign-in page, so the email names the Forgot password page itself.
    for (const body of [html, text]) {
      expect(body).toContain(
        `If it was not you, set a new password on the Forgot password page (${BASE_URL}/forgot-password), and write to ${SUPPORT_EMAIL}.`,
      );
      expect(body).not.toContain("on the sign-in page");
      expect(body).not.toContain(`${BASE_URL}/login`);
    }
    expect(text).not.toContain(`${BASE_URL}//forgot-password`);
  });
});

// R5 new-customer L4.
describe("buildEmailChangeEmail", () => {
  it("asks the new address to confirm, with the token only in a link fragment", () => {
    const { subject, html, text } = buildEmailChangeEmail({
      to: "new@example.com",
      rawToken: RAW_TOKEN,
      baseUrl: `${BASE_URL}/`,
    });
    const link = `${BASE_URL}/verify-email/new-address#${RAW_TOKEN}`;

    expect(subject).toBe("Confirm your new Vibe Socials email");
    expect(html).toContain(link);
    expect(text).toContain(link);
    expect(countOccurrences(html, RAW_TOKEN)).toBe(1);
    expect(countOccurrences(text, RAW_TOKEN)).toBe(1);
    expect(text).toContain("expires in 24 hours");
    expect(text).toContain("ignore this email");
  });
});

describe("buildEmailChangedNoticeEmail", () => {
  const notice = (newEmail = "new@example.com") =>
    buildEmailChangedNoticeEmail({ newEmail, rawUndoToken: RAW_TOKEN, baseUrl: `${BASE_URL}/` });

  it("tells the old address where the account went and what to do if it was not them", () => {
    const { subject, html, text } = notice();

    expect(subject).toBe("Your Vibe Socials sign-in email was changed");
    for (const body of [html, text]) {
      expect(body).toContain("new@example.com");
      expect(body).toContain("signed out");
      expect(body).toContain(SUPPORT_EMAIL);
    }
  });

  // Review: the old mailbox can take the account back with one press.
  it("carries a one-use undo link, its token only in a fragment, valid 72 hours", () => {
    const { html, text } = notice();
    const link = `${BASE_URL}/verify-email/undo#${RAW_TOKEN}`;
    expect(html).toContain(`<a href="${link}">This wasn&#39;t me: undo the change</a>`);
    expect(text).toContain(link);
    expect(countOccurrences(html, RAW_TOKEN)).toBe(1);
    expect(countOccurrences(text, RAW_TOKEN)).toBe(1);
    expect(text).toContain("works once, for 72 hours");
  });

  it("escapes the address it names", () => {
    const { html } = notice("a<b>@example.com");
    expect(html).not.toContain("<b>");
  });
});

describe("buildAccountDeletedEmail", () => {
  it("confirms the deletion and names the support address", () => {
    const { subject, html, text } = buildAccountDeletedEmail();

    expect(subject).toBe("Your Vibe Socials account was deleted");
    for (const body of [html, text]) {
      expect(body).toContain("deleted");
      expect(body).toContain(SUPPORT_EMAIL);
    }
  });
});

describe("deliverAccountEmail", () => {
  const email = { subject: "Hi", html: "<p>hi</p>", text: "hi" };

  beforeEach(() => {
    sendMock.mockReset();
    ResendMock.mockClear();
    loggerErrorMock.mockReset();
    sendMock.mockResolvedValue({ data: { id: "email_123" }, error: null });
    counts.clear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns false immediately without constructing Resend when RESEND_API_KEY is unset", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(deliverAccountEmail("user@example.com", email, "notice")).resolves.toBe(false);

    expect(ResendMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  it("sends subject/html/text via Resend and returns true when RESEND_API_KEY is set", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("NOTIFICATIONS_FROM", "");

    await expect(deliverAccountEmail("user@example.com", email, "notice")).resolves.toBe(true);

    expect(ResendMock).toHaveBeenCalledWith("re_test_key");
    expect(sendMock).toHaveBeenCalledWith({
      from: "Vibe Socials <onboarding@resend.dev>",
      to: "user@example.com",
      subject: "Hi",
      html: "<p>hi</p>",
      text: "hi",
    });
  });

  it("uses NOTIFICATIONS_FROM as the sender when set", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("NOTIFICATIONS_FROM", "Custom <custom@example.com>");

    await deliverAccountEmail("user@example.com", email, "notice");

    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({ from: "Custom <custom@example.com>" }),
    );
  });

  it("never throws and returns false when the Resend client rejects", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    sendMock.mockRejectedValueOnce(new Error("network down"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(deliverAccountEmail("user@example.com", email, "notice")).resolves.toBe(false);

    // R5 pages L1: the failure is logged without the recipient's address.
    const logged = JSON.stringify([consoleSpy.mock.calls, loggerErrorMock.mock.calls]);
    expect(logged).toContain("Failed to send email");
    expect(logged).not.toContain("user@example.com");
  });

  // Resend 6.x does NOT throw on an API rejection (bad key, invalid sender,
  // quota...): it resolves { data: null, error }. That used to count as sent.
  it("returns false and logs via the logger (no recipient address) when Resend resolves an error result", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "invalid_from_address", message: "Invalid `from` field.", statusCode: 422 },
      headers: null,
    });

    await expect(deliverAccountEmail("user@example.com", email, "notice")).resolves.toBe(false);

    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    // R100-I: a security notice is sent under its own label (never held by the day's allowance).
    expect(loggerErrorMock).toHaveBeenCalledWith("[Notifications] Resend rejected email", {
      kind: "security-notice",
      error: { name: "invalid_from_address", message: "Invalid `from` field.", statusCode: 422 },
    });
    expect(JSON.stringify(loggerErrorMock.mock.calls)).not.toContain("user@example.com");
  });

  // R100-I fix round: a security notice the route tries again carries one key to Resend.
  it("passes a security notice's idempotency key to Resend", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");

    await expect(
      deliverAccountEmail("user@example.com", email, "notice", { idempotencyKey: "security-notice/email-changed/req-1" }),
    ).resolves.toBe(true);

    expect(sendMock).toHaveBeenCalledWith(expect.anything(), { idempotencyKey: "security-notice/email-changed/req-1" });
  });

  it("does not log an error for a successful send", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");

    await expect(deliverAccountEmail("user@example.com", email, "notice")).resolves.toBe(true);

    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  // R92-E: account emails count in the service's day of email like every other.
  it("asks the day's email allowance, and sends nothing when the day is used", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    emailAllowedMock.mockClear();
    emailAllowedMock.mockResolvedValueOnce(false);

    // R100-I: a capped kind; a security notice is never held (emailAllowance.test.ts).
    await expect(deliverAccountEmail("user@example.com", email, "verify")).resolves.toBe(false);

    // R93-F: with who and which, so a held email tried again is counted once.
    expect(emailAllowedMock).toHaveBeenCalledWith("account-email", expect.any(Date), {
      idempotencyKey: undefined,
      to: "user@example.com",
    });
    expect(sendMock).not.toHaveBeenCalled();
  });

  // R92-E fix round 1: held by the day's allowance reads as the service's day, so
  // resend-verification and change-email answer with their midnight-UTC sentences.
  it("an email the day's allowance holds is reported to the caller as skipped for the service's day", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    emailAllowedMock.mockResolvedValueOnce(false);
    const onSkipped = vi.fn();

    await expect(deliverAccountEmail("user@example.com", email, "verify", { onSkipped })).resolves.toBe(false);

    expect(onSkipped).toHaveBeenCalledTimes(1);
    expect(onSkipped).toHaveBeenCalledWith("service-day");
  });
});

// R85-A, fix round 1: caps by kind. A stranger must not flood an address, and
// must never stop the account holder reaching their own account.
describe("deliverAccountEmail: caps by kind", () => {
  const email = { subject: "Hi", html: "<p>hi</p>", text: "hi" };
  const START = new Date("2026-12-04T06:00:00.000Z");
  const MINUTE = 60 * 1000;
  const SERVICE_KEY = "account-emails:2026-12-04";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("LIMIT_ACCOUNT_EMAILS_PER_DAY", "");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    counts.clear();
    gapRows.clear();
    consumeFixedWindowMock.mockClear();
    notifyOperatorMock.mockClear();
    sendMock.mockReset();
    sendMock.mockResolvedValue({ data: { id: "email_123" }, error: null });
    loggerWarnMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  /** One reset email every `gapMinutes`, from START. */
  async function resets(times: number, gapMinutes: number, address = "ana@example.com"): Promise<boolean[]> {
    const sent: boolean[] = [];
    for (let i = 0; i < times; i += 1) {
      vi.setSystemTime(new Date(START.getTime() + i * gapMinutes * MINUTE));
      sent.push(await deliverAccountEmail(address, email, "password-reset"));
    }
    return sent;
  }

  // R109-C item 5: the per-address rows are keyed by a keyed hash of the
  // normalised address, never the address itself.
  it("no per-address limit row holds the address: the gap and each kind's day are keyed by its hash", async () => {
    await deliverAccountEmail(" Ana@Example.com", email, "password-reset");
    await deliverAccountEmail("ana@example.com", email, "verify");
    await deliverAccountEmail("ana@example.com", email, "email-change");
    const keys = [...consumeFixedWindowMock.mock.calls.map(([call]) => call.key), ...gapRows.keys()];
    for (const key of keys) {
      expect(key).not.toMatch(/ana|example/i);
    }
    const hashed = emailLimitKey("ana@example.com");
    expect(gapRows.has(`email-gap:password-reset:${hashed}`)).toBe(true);
    for (const kind of ["password-reset", "verify", "email-change"]) {
      expect(keys).toContain(`email-to:${kind}:${hashed}:2026-12-04`);
    }
  });

  // Red team 2026-12-24: 5, not 20, so a few addresses cannot spend the
  // service's day of account emails on resets.
  it("password resets 2 minutes apart all go, 5 a UTC day to one address; the 6th does not", async () => {
    const sent = await resets(6, 2);
    expect(sent.slice(0, 5)).toEqual(Array(5).fill(true));
    expect(sent[5]).toBe(false);
    expect(sendMock).toHaveBeenCalledTimes(5);
    // One line, never the address.
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(loggerWarnMock.mock.calls)).not.toMatch(/ana@example\.com/i);
  });

  it("a second password reset to one address within the same 2 minutes does not go, however the address is written", async () => {
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(true);
    vi.setSystemTime(new Date(START.getTime() + 30 * 1000));
    await expect(deliverAccountEmail(" Ana@Example.com", email, "password-reset")).resolves.toBe(false);
    await expect(deliverAccountEmail("bo@example.com", email, "password-reset")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("the 2-minute gap is a true gap: counted from the last reset, not from a clock window", async () => {
    vi.setSystemTime(new Date("2026-12-04T06:01:59.000Z"));
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(true);
    vi.setSystemTime(new Date("2026-12-04T06:02:01.000Z"));
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(false);
    vi.setSystemTime(new Date("2026-12-04T06:03:58.000Z"));
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(false);
    vi.setSystemTime(new Date("2026-12-04T06:04:00.000Z"));
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("past the 5 a day, a reset still goes when the holder has no live reset link (the gap still applies)", async () => {
    await resets(5, 2);
    const at = (minutes: number) => vi.setSystemTime(new Date(START.getTime() + minutes * MINUTE));
    at(40);
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset", { hasLiveResetLink: async () => true })).resolves.toBe(false);
    at(41);
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset", { hasLiveResetLink: async () => false })).resolves.toBe(false);
    at(42);
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset", { hasLiveResetLink: async () => false })).resolves.toBe(true);
    // Without a way to look, past the cap nothing goes.
    at(44);
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(false);
    // A look that fails sends nothing past the cap.
    at(46);
    await expect(
      deliverAccountEmail("ana@example.com", email, "password-reset", { hasLiveResetLink: async () => Promise.reject(new Error("db down")) }),
    ).resolves.toBe(false);
    expect(sendMock).toHaveBeenCalledTimes(6);
  });

  it("the holder's own security notices always go, even after 30 resets to the address", async () => {
    await resets(30, 2);
    for (const notice of ["password changed", "email changed", "account deleted"]) {
      await expect(deliverAccountEmail("ana@example.com", { ...email, subject: notice }, "notice")).resolves.toBe(true);
    }
    expect(sendMock).toHaveBeenLastCalledWith(expect.objectContaining({ subject: "account deleted" }));
  });

  it("sign-up verification: at most 3 a UTC day to one address", async () => {
    for (let i = 0; i < 3; i += 1) {
      await expect(deliverAccountEmail("ana@example.com", email, "verify")).resolves.toBe(true);
    }
    await expect(deliverAccountEmail("ANA@example.com", email, "verify")).resolves.toBe(false);
    await expect(deliverAccountEmail("bo@example.com", email, "verify")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(4);
  });

  it("a change-email confirmation: at most 5 a UTC day to one new address", async () => {
    for (let i = 0; i < 5; i += 1) {
      await expect(deliverAccountEmail("new@example.com", email, "email-change")).resolves.toBe(true);
    }
    await expect(deliverAccountEmail("new@example.com", email, "email-change")).resolves.toBe(false);
    expect(sendMock).toHaveBeenCalledTimes(5);
  });

  it("the service's daily cap counts resets, verifications and change confirmations, never notices", async () => {
    vi.stubEnv("LIMIT_ACCOUNT_EMAILS_PER_DAY", "3");
    await expect(deliverAccountEmail("a@example.com", email, "password-reset")).resolves.toBe(true);
    await expect(deliverAccountEmail("b@example.com", email, "verify")).resolves.toBe(true);
    await expect(deliverAccountEmail("c@example.com", email, "notice")).resolves.toBe(true);
    await expect(deliverAccountEmail("d@example.com", email, "email-change")).resolves.toBe(true);
    expect(counts.get(SERVICE_KEY)).toBe(3);
    // Full: the counted kinds stop and the operator is told; notices still go.
    await expect(deliverAccountEmail("e@example.com", email, "verify")).resolves.toBe(false);
    await expect(deliverAccountEmail("f@example.com", email, "notice")).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(5);
    expect(notifyOperatorMock).toHaveBeenCalledWith("email-cap", expect.any(String), expect.any(Array));
    expect(JSON.stringify(notifyOperatorMock.mock.calls)).not.toContain("@example.com");
    // R92-E fix round 1: the other emails go only while the day's email allowance lasts.
    expect(JSON.stringify(notifyOperatorMock.mock.calls)).toContain(
      "Security notices to account holders still go. Post results, approvals and digests go until the day's email reaches 80% of EMAIL_DAILY_LIMIT.",
    );
    expect(consumeFixedWindowMock).toHaveBeenCalledWith({
      key: SERVICE_KEY,
      limit: 3,
      resetAt: new Date("2026-12-05T00:00:00.000Z"),
    });
  });

  // Red team follow-up 2026-12-24: one network with several addresses could use
  // every reset, and every account email, the service sends in a day.
  it("one network gets 15 account emails a UTC day, whatever the address and kind; another network still gets its own", async () => {
    const ip = "203.0.113.9";
    const reasons: string[] = [];
    const onSkipped = (reason: string) => reasons.push(reason);
    for (let i = 0; i < 15; i += 1) {
      const kind = i % 2 ? "verify" : "password-reset";
      await expect(deliverAccountEmail(`a${i}@example.com`, email, kind, { ip, onSkipped })).resolves.toBe(true);
    }
    await expect(deliverAccountEmail("b@example.com", email, "password-reset", { ip, onSkipped })).resolves.toBe(false);
    expect(reasons).toEqual(["network-day"]);
    // The refused one spent none of the service's day, nor the address's own limits.
    expect(counts.get(SERVICE_KEY)).toBe(15);
    await expect(deliverAccountEmail("b@example.com", email, "password-reset", { ip: "198.51.100.7" })).resolves.toBe(true);
    // The rows hold a keyed hash, never the network's address.
    expect([...counts.keys()].filter((key) => key.startsWith("account-emails-ip:"))).toHaveLength(2);
    expect([...counts.keys()].join()).not.toContain(ip);
  });

  // Red team follow-up 2026-12-24: change-email asks before it looks the address
  // up, so its refusal is the same for a taken address and a free one.
  it("accountEmailNetworkAllowed uses one of the network's 15; an email sent without ip does not count again", async () => {
    const ip = "203.0.113.9";
    for (let i = 0; i < 14; i += 1) await expect(accountEmailNetworkAllowed(ip)).resolves.toBe(true);
    await expect(deliverAccountEmail("new@example.com", email, "email-change")).resolves.toBe(true);
    await expect(deliverAccountEmail("a@example.com", email, "verify", { ip })).resolves.toBe(true);
    await expect(accountEmailNetworkAllowed(ip)).resolves.toBe(false);
    await expect(accountEmailNetworkAllowed("198.51.100.7")).resolves.toBe(true);
    // Asking alone spends none of the service's day: only the two emails did.
    expect(counts.get(SERVICE_KEY)).toBe(2);
  });

  // Red team 2026-12-24: anyone can ask for resets to their own addresses, so
  // resets never take more than half the day's account emails.
  it("password resets take at most half the service's day, so sign-up confirmations still go", async () => {
    vi.stubEnv("LIMIT_ACCOUNT_EMAILS_PER_DAY", "4");
    const reasons: string[] = [];
    const onSkipped = (reason: string) => reasons.push(reason);
    await expect(deliverAccountEmail("a@example.com", email, "password-reset", { onSkipped })).resolves.toBe(true);
    await expect(deliverAccountEmail("b@example.com", email, "password-reset", { onSkipped })).resolves.toBe(true);
    await expect(deliverAccountEmail("c@example.com", email, "password-reset", { onSkipped })).resolves.toBe(false);
    expect(reasons).toEqual(["service-day"]);
    await expect(deliverAccountEmail("d@example.com", email, "verify")).resolves.toBe(true);
    await expect(deliverAccountEmail("e@example.com", email, "verify")).resolves.toBe(true);
    expect(counts.get(SERVICE_KEY)).toBe(4);
    expect(sendMock).toHaveBeenCalledTimes(4);
    expect(consumeFixedWindowMock).toHaveBeenCalledWith({
      key: "account-emails:password-reset:2026-12-04",
      limit: 2,
      resetAt: new Date("2026-12-05T00:00:00.000Z"),
    });
    expect(notifyOperatorMock).toHaveBeenCalledWith("email-cap", "Password reset emails stopped for today", expect.any(Array));
    expect(JSON.stringify(notifyOperatorMock.mock.calls)).not.toContain("@example.com");
  });

  it("the service cap is 60 a day when LIMIT_ACCOUNT_EMAILS_PER_DAY is unset (so failure and approval emails keep 20 under their stop at 80)", async () => {
    await deliverAccountEmail("ana@example.com", email, "verify");
    expect(consumeFixedWindowMock).toHaveBeenCalledWith(expect.objectContaining({ key: SERVICE_KEY, limit: 60 }));
  });

  it("tells the caller why an email was skipped", async () => {
    const reasons: string[] = [];
    const onSkipped = (reason: string) => reasons.push(reason);
    for (let i = 0; i < 4; i += 1) await deliverAccountEmail("ana@example.com", email, "verify", { onSkipped });
    await deliverAccountEmail("ana@example.com", email, "password-reset", { onSkipped });
    await deliverAccountEmail("ana@example.com", email, "password-reset", { onSkipped });
    vi.stubEnv("LIMIT_ACCOUNT_EMAILS_PER_DAY", "0");
    await deliverAccountEmail("bo@example.com", email, "verify", { onSkipped });
    expect(reasons).toEqual(["recipient-day", "gap", "service-day"]);
  });

  it("an email its recipient's cap stops does not count in the service's day", async () => {
    for (let i = 0; i < 5; i += 1) await deliverAccountEmail("ana@example.com", email, "verify");
    expect(counts.get(SERVICE_KEY)).toBe(3);
  });

  it("a gap store that fails lets the reset go (fails open)", async () => {
    const { prisma } = await import("@/lib/db");
    const spy = vi.spyOn(prisma.rateLimitEntry, "updateMany").mockRejectedValueOnce(new Error("db down"));
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(true);
    spy.mockRestore();
  });

  it("the counters fail open (no failClosed): a store that can't count lets the email go", async () => {
    await expect(deliverAccountEmail("ana@example.com", email, "password-reset")).resolves.toBe(true);
    // The address's day, the resets' half of the service's day, the service's day.
    expect(consumeFixedWindowMock).toHaveBeenCalledTimes(3);
    expect(gapRows.size).toBe(1);
    for (const [options] of consumeFixedWindowMock.mock.calls) {
      expect(options).not.toHaveProperty("failClosed", true);
    }
  });
});
