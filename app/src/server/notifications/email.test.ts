import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// googleTokens.test.ts). Mocking the `resend` package itself means no real
// network call can ever happen from this test file, regardless of what
// email.ts does internally. `sendEmail` calls `new Resend(apiKey)`, and an
// arrow function cannot be used as a `new` target (vitest surfaces this as
// "is not a constructor"), so the mock implementation must be a real
// `function` — which, by returning an object, supplies that object as the
// constructed instance.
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

const { loggerErrorMock, loggerWarnMock, loggerInfoMock, loggerDebugMock } = vi.hoisted(() => ({
  loggerErrorMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  loggerInfoMock: vi.fn(),
  loggerDebugMock: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({
  logger: { debug: loggerDebugMock, info: loggerInfoMock, warn: loggerWarnMock, error: loggerErrorMock },
}));
// R92-E: the day's email allowance always has room here; it is tested in
// server/notifications/emailAllowance.test.ts.
vi.mock("@/server/notifications/emailAllowance", () => ({
  emailAllowed: vi.fn(async () => true),
  countAcceptedEmail: vi.fn(async () => {}),
  countResendQuotaRefusal: vi.fn(async () => {}),
}));

import { RetryAfterError } from "inngest";

import {
  EmailRetryableError,
  isRetryableEmailError,
  resendErrorOutcome,
  sendEmail,
  sendEmailOutcome,
} from "@/server/notifications/email";

beforeEach(() => {
  sendMock.mockReset();
  ResendMock.mockClear();
  loggerErrorMock.mockReset();
  loggerWarnMock.mockReset();
  loggerInfoMock.mockReset();
  loggerDebugMock.mockReset();
  sendMock.mockResolvedValue({ data: { id: "email_123" }, error: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sendEmail", () => {
  it("is a no-op — never constructs Resend, never sends, never throws — when RESEND_API_KEY is unset", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" }),
    ).resolves.toBe(false);

    expect(ResendMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
    // Logs once at info level so the disabled state is still visible.
    expect(consoleSpy).toHaveBeenCalledTimes(1);
  });

  it("sends via Resend with the default from address when RESEND_API_KEY is set", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("NOTIFICATIONS_FROM", "");

    await sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" });

    expect(ResendMock).toHaveBeenCalledTimes(1);
    expect(ResendMock).toHaveBeenCalledWith("re_test_key");
    expect(sendMock).toHaveBeenCalledWith({
      from: "Vibe Socials <onboarding@resend.dev>",
      to: "user@example.com",
      subject: "Hi",
      html: "<p>hi</p>",
      text: "hi",
    });
  });

  it("sends a plain-text part made from the HTML (F4)", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");

    await sendEmail({
      to: "user@example.com",
      subject: "Hi",
      html: '<p>Your post is out.</p>\n<p><a href="https://app.example.com/go?w=1&amp;to=%2Factivity">View in Activity</a></p>',
    });

    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Your post is out.\n\nView in Activity: https://app.example.com/go?w=1&to=%2Factivity",
      }),
    );
  });

  it("sends a given plain-text part as it is", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");

    await sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>", text: "Hello there" });

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ text: "Hello there" }));
  });

  it("uses NOTIFICATIONS_FROM as the sender when set", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("NOTIFICATIONS_FROM", "Custom <custom@example.com>");

    await sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" });

    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({ from: "Custom <custom@example.com>" }),
    );
  });

  it("swallows a Resend send error — logs, does not throw", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    sendMock.mockRejectedValueOnce(new Error("network down"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" }),
    ).resolves.toBe(false);

    expect(consoleSpy).toHaveBeenCalled();
  });

  it("swallows a Resend constructor error — logs, does not throw", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    // A real `function` (not an arrow) so `new Resend(...)` genuinely throws
    // "bad key" from inside the constructor, rather than JS's own
    // "not a constructor" TypeError for a non-constructible arrow function.
    ResendMock.mockImplementationOnce(function () {
      throw new Error("bad key");
    });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" }),
    ).resolves.toBe(false);

    expect(consoleSpy).toHaveBeenCalledWith(
      "[Notifications] Failed to send email",
      expect.objectContaining({ error: expect.objectContaining({ message: "bad key" }) }),
    );
  });

  // Resend 6.x resolves { data: null, error } on an API rejection instead of
  // throwing — that used to be silently treated as sent.
  it("logs via the logger (no recipient address) — and does not throw — when Resend resolves an error result", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "daily_quota_exceeded", message: "Daily quota exceeded.", statusCode: 429 },
      headers: null,
    });

    await expect(
      sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" }),
    ).resolves.toBe(false);

    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    expect(loggerErrorMock).toHaveBeenCalledWith("[Notifications] Resend rejected email", {
      kind: "unlabelled",
      error: { name: "daily_quota_exceeded", message: "Daily quota exceeded.", statusCode: 429 },
    });
    expect(JSON.stringify(loggerErrorMock.mock.calls)).not.toContain("user@example.com");
  });

  it("does not log an error for a successful send", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");

    await sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" });

    expect(loggerErrorMock).not.toHaveBeenCalled();
  });
});

// 2026-11-01 scale audit (jobs, notifications): a burst of outcome emails past
// Resend's 10 req/s team limit used to be dropped silently (every error was
// logged and swallowed). With `throwOnRetryable` the retryable failures throw so
// the Inngest step retries; everything else keeps the never-throws contract.
describe("sendEmail - retryable delivery (throwOnRetryable)", () => {
  const params = { to: "user@example.com", subject: "Hi", html: "<p>hi</p>" };
  const opts = { throwOnRetryable: true };

  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  const rejection = (statusCode: number | null, name: string) => ({
    data: null,
    error: { name, message: `Resend said ${name}`, statusCode },
    headers: null,
  });

  it("429 rate_limit_exceeded rejects with a RetryAfterError (2s)", async () => {
    sendMock.mockResolvedValueOnce(rejection(429, "rate_limit_exceeded"));

    const error = await sendEmail(params, opts).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RetryAfterError);
    expect((error as RetryAfterError).retryAfter).toBe("2");
    expect(isRetryableEmailError(error)).toBe(true);
  });

  // R40 lead review: Resend refused a 429 before sending, so it alone is marked "not sent"
  // (sendOncePer then lets its window go); it is still a RetryAfterError for every retry.
  it("429 rate_limit_exceeded is marked not sent, and is still the same RetryAfterError", async () => {
    sendMock.mockResolvedValueOnce(rejection(429, "rate_limit_exceeded"));
    const error = await sendEmail(params, opts).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RetryAfterError);
    expect((error as Error).name).toBe("RetryAfterError");
    expect((error as { emailNotSent?: unknown }).emailNotSent).toBe(true);
  });

  it("a 409 in flight, a 5xx or a network error is not marked not sent (it may have gone)", async () => {
    sendMock
      .mockResolvedValueOnce(rejection(409, "concurrent_idempotent_requests"))
      .mockResolvedValueOnce(rejection(503, "internal_server_error"))
      .mockRejectedValueOnce(new Error("network down"));
    for (let i = 0; i < 3; i++) {
      const error = await sendEmail(params, opts).catch((e: unknown) => e);
      expect(isRetryableEmailError(error)).toBe(true);
      expect((error as { emailNotSent?: unknown }).emailNotSent).toBeUndefined();
    }
  });

  // 2026-11-02 scale audit (jobs, notifications): Resend's daily quota resets at
  // midnight UTC and the monthly quota needs a larger plan, so retrying within the
  // step's lifetime cannot help. They are logged (error level) and dropped, while
  // the per-second rate_limit_exceeded above keeps its retry.
  it.each(["daily_quota_exceeded", "monthly_quota_exceeded"])(
    "429 %s resolves with one error log and is not retried",
    async (name) => {
      sendMock.mockResolvedValueOnce(rejection(429, name));

      await expect(sendEmail(params, opts)).resolves.toBe(false);

      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(loggerErrorMock).toHaveBeenCalledTimes(1);
      expect(loggerErrorMock).toHaveBeenCalledWith(
        "[Notifications] Resend rejected email",
        expect.objectContaining({
          kind: "unlabelled",
          error: expect.objectContaining({ name, statusCode: 429 }),
        }),
      );
      expect(JSON.stringify(loggerErrorMock.mock.calls)).not.toContain("user@example.com");
      expect(loggerWarnMock).not.toHaveBeenCalled();
    },
  );

  it("a quota error also resolves when the send carries an idempotency key", async () => {
    sendMock.mockResolvedValueOnce(rejection(429, "daily_quota_exceeded"));

    await expect(
      sendEmail(params, { ...opts, idempotencyKey: "reconnect/conn-1/2026-11-02/user-a" }),
    ).resolves.toBe(false);
  });

  it("only a 429 can be a quota error: a 503 named daily_quota_exceeded still retries", async () => {
    sendMock.mockResolvedValueOnce(rejection(503, "daily_quota_exceeded"));

    await expect(sendEmail(params, opts)).rejects.toBeInstanceOf(EmailRetryableError);
  });

  it("5xx rejects with an EmailRetryableError", async () => {
    sendMock.mockResolvedValueOnce(rejection(503, "application_error"));

    const error = await sendEmail(params, opts).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EmailRetryableError);
    expect((error as EmailRetryableError).code).toBe("EMAIL_RETRYABLE");
    expect(isRetryableEmailError(error)).toBe(true);
  });

  it("a thrown network error rejects with an EmailRetryableError", async () => {
    sendMock.mockRejectedValueOnce(new Error("network down"));

    await expect(sendEmail(params, opts)).rejects.toBeInstanceOf(EmailRetryableError);
  });

  it("an unresolved request (the SDK reports statusCode null) rejects with an EmailRetryableError", async () => {
    sendMock.mockResolvedValueOnce(rejection(null, "application_error"));

    await expect(sendEmail(params, opts)).rejects.toBeInstanceOf(EmailRetryableError);
  });

  it("422 resolves (logged, dropped)", async () => {
    sendMock.mockResolvedValueOnce(rejection(422, "validation_error"));

    await expect(sendEmail(params, opts)).resolves.toBe(false);

    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
  });

  it("409 invalid_idempotent_request resolves: a send with that key already went out", async () => {
    sendMock.mockResolvedValueOnce(rejection(409, "invalid_idempotent_request"));

    await expect(sendEmail(params, opts)).resolves.toBe(true);

    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  it("409 concurrent_idempotent_requests rejects with a RetryAfterError", async () => {
    sendMock.mockResolvedValueOnce(rejection(409, "concurrent_idempotent_requests"));

    await expect(sendEmail(params, opts)).rejects.toBeInstanceOf(RetryAfterError);
  });

  it("a Resend constructor error is not a transient delivery failure: it resolves", async () => {
    ResendMock.mockImplementationOnce(function () {
      throw new Error("bad key");
    });

    await expect(sendEmail(params, opts)).resolves.toBe(false);
  });

  it("never puts the recipient address in a thrown error", async () => {
    sendMock.mockResolvedValueOnce(rejection(503, "application_error"));
    const retryable = await sendEmail(params, opts).catch((e: unknown) => e);
    sendMock.mockResolvedValueOnce(rejection(429, "rate_limit_exceeded"));
    const rateLimited = await sendEmail(params, opts).catch((e: unknown) => e);

    for (const error of [retryable, rateLimited]) {
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error as object))).not.toContain(
        "user@example.com",
      );
    }
  });

  it("a successful send resolves", async () => {
    await expect(sendEmail(params, opts)).resolves.toBe(true);
  });
});

describe("sendEmail - without throwOnRetryable it never throws", () => {
  const params = { to: "user@example.com", subject: "Hi", html: "<p>hi</p>" };

  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it.each([
    [429, "rate_limit_exceeded"],
    [503, "application_error"],
    [409, "concurrent_idempotent_requests"],
    [409, "invalid_idempotent_request"],
    [422, "validation_error"],
    [null, "application_error"],
  ])("a resolved %s %s error resolves", async (statusCode, name) => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name, message: "x", statusCode },
      headers: null,
    });

    await expect(sendEmail(params)).resolves.toBeTypeOf("boolean");
    await expect(sendEmail(params, { idempotencyKey: "k" })).resolves.toBeTypeOf("boolean");
  });

  it("a thrown network error resolves", async () => {
    sendMock.mockRejectedValueOnce(new Error("network down"));

    await expect(sendEmail(params)).resolves.toBe(false);
  });
});

describe("sendEmail - idempotency key", () => {
  it("passes idempotencyKey to Resend as the second argument of emails.send", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("NOTIFICATIONS_FROM", "");

    await sendEmail(
      { to: "user@example.com", subject: "Hi", html: "<p>hi</p>" },
      { idempotencyKey: "k" },
    );

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(
      {
        from: "Vibe Socials <onboarding@resend.dev>",
        to: "user@example.com",
        subject: "Hi",
        html: "<p>hi</p>",
        text: "hi",
      },
      { idempotencyKey: "k" },
    );
  });

  it("sends with no second argument when no key is given", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");

    await sendEmail({ to: "user@example.com", subject: "Hi", html: "<p>hi</p>" });

    expect(sendMock.mock.calls[0]).toHaveLength(1);
  });
});

describe("isRetryableEmailError", () => {
  it("is true for EmailRetryableError and RetryAfterError only", () => {
    expect(isRetryableEmailError(new EmailRetryableError("x"))).toBe(true);
    expect(isRetryableEmailError(new RetryAfterError("x", 1000))).toBe(true);
    expect(isRetryableEmailError(new Error("x"))).toBe(false);
    expect(isRetryableEmailError("x")).toBe(false);
    expect(isRetryableEmailError(undefined)).toBe(false);
  });
});

// Final review F9 (M5): an email address is personal data and must not end up in
// log aggregation (Sentry, Vercel logs). No log line of email.ts may carry the
// recipient, not as a field and not echoed inside an error message; the email's
// kind (R21 client-journey L2: never the subject, which can carry a client's name)
// (and an error's name or status) is what identifies the send.
describe("sendEmail - no recipient address in any log line", () => {
  const RECIPIENT = "Jane.Doe+news@example.com";
  const params = { to: RECIPIENT, subject: "Your post went live", html: "<p>hi</p>" };
  const echoing = `Invalid recipient ${RECIPIENT} for this account`;

  let consoleError: MockInstance;
  let consoleWarn: MockInstance;
  let consoleLog: MockInstance;

  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  /** Everything any logger or console call received, Errors expanded (their fields are not enumerable). */
  function everythingLogged(): string {
    const calls = [
      ...consoleError.mock.calls,
      ...consoleWarn.mock.calls,
      ...consoleLog.mock.calls,
      ...loggerErrorMock.mock.calls,
      ...loggerWarnMock.mock.calls,
      ...loggerInfoMock.mock.calls,
      ...loggerDebugMock.mock.calls,
    ];
    return JSON.stringify(calls, (_key, value: unknown) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack, cause: value.cause }
        : value,
    );
  }

  const expectNoRecipient = () => {
    const logged = everythingLogged().toLowerCase();
    expect(logged).not.toContain(RECIPIENT.toLowerCase());
    expect(logged).not.toContain("example.com");
  };

  const resolvedRejection = (statusCode: number | null, name: string) => ({
    data: null,
    error: { name, message: echoing, statusCode },
    headers: null,
  });

  it("a Resend constructor error logs the kind, not the subject or the recipient", async () => {
    ResendMock.mockImplementationOnce(function () {
      throw new Error(echoing);
    });

    await sendEmail(params);

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(consoleError.mock.calls)).toContain('"kind":"unlabelled"');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("Your post went live");
    expectNoRecipient();
  });

  it("a thrown send error (swallowed) logs the kind, not the subject or the recipient", async () => {
    sendMock.mockRejectedValueOnce(new Error(echoing));

    await sendEmail(params);

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(consoleError.mock.calls)).toContain('"kind":"unlabelled"');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("Your post went live");
    expectNoRecipient();
  });

  it("a thrown send error that the step will retry logs the kind, not the subject or the recipient", async () => {
    sendMock.mockRejectedValueOnce(new Error(echoing));

    await expect(sendEmail(params, { throwOnRetryable: true })).rejects.toBeInstanceOf(EmailRetryableError);

    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expectNoRecipient();
  });

  it.each([
    [429, "rate_limit_exceeded"],
    [503, "application_error"],
    [null, "application_error"],
    [409, "concurrent_idempotent_requests"],
  ])("a resolved %s %s error that the step will retry logs no recipient", async (statusCode, name) => {
    sendMock.mockResolvedValueOnce(resolvedRejection(statusCode, name));

    await expect(sendEmail(params, { throwOnRetryable: true })).rejects.toBeDefined();

    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expectNoRecipient();
  });

  it("an already-sent idempotency key (409) logs the kind, not the subject or the recipient", async () => {
    sendMock.mockResolvedValueOnce(resolvedRejection(409, "invalid_idempotent_request"));

    await sendEmail(params, { throwOnRetryable: true, idempotencyKey: "k" });

    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(loggerWarnMock.mock.calls)).toContain('"kind":"k"');
    expect(JSON.stringify(loggerWarnMock.mock.calls)).not.toContain("Your post went live");
    expectNoRecipient();
  });

  it("a rejected email (422) logs the kind and the error name and status, not the subject or the recipient", async () => {
    sendMock.mockResolvedValueOnce(resolvedRejection(422, "validation_error"));

    await sendEmail(params);

    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    const [, context] = loggerErrorMock.mock.calls[0] as [string, { kind: string; subject?: string; error: { name: string; statusCode: number } }];
    expect(context.kind).toBe("unlabelled");
    expect(context).not.toHaveProperty("subject");
    expect(context.error).toMatchObject({ name: "validation_error", statusCode: 422 });
    expectNoRecipient();
  });

  it("strips every occurrence of the recipient from an echoing message, whatever its case", async () => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: {
        name: "validation_error",
        message: `${RECIPIENT.toUpperCase()} bounced; retry ${RECIPIENT} later`,
        statusCode: 422,
      },
      headers: null,
    });

    await sendEmail(params);

    const [, context] = loggerErrorMock.mock.calls[0] as [string, { error: { message: string } }];
    expect(context.error.message).toBe("[recipient] bounced; retry [recipient] later");
    expectNoRecipient();
  });

  // 2026-11-02 phase 2 final review: Resend can answer with a JSON error body that
  // has no string `message`. That must not throw a TypeError out of `sendEmail`.
  it.each([
    ["missing", undefined, ""],
    ["a number", 42, "42"],
  ])("a Resend error whose message is %s does not throw", async (_label, message, logged) => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { statusCode: 422, name: "validation_error", message },
      headers: null,
    });

    await expect(sendEmail(params)).resolves.toBe(false);

    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    const [, context] = loggerErrorMock.mock.calls[0] as [string, { error: { message: string } }];
    expect(context.error.message).toBe(logged);
    expectNoRecipient();
  });

  it("the disabled-sender line (no RESEND_API_KEY) carries no recipient either", async () => {
    vi.stubEnv("RESEND_API_KEY", "");

    await sendEmail(params);

    expect(consoleLog).toHaveBeenCalledTimes(1);
    expectNoRecipient();
  });
});

// R21 client-journey L2: the client upload email's subject carries the name a
// client typed ("Maria Lopez sent files to Surf Co"), and logger.error reaches
// Sentry. No log line carries any subject: the kind (the idempotency key's first
// segment, a fixed label every keyed caller writes) identifies the send.
describe("sendEmail - no subject in any log line", () => {
  const SUBJECT = "Maria Lopez sent files to Surf Co";
  const params = { to: "owner@example.com", subject: SUBJECT, html: "<p>hi</p>" };
  const KEY = "client-upload/link-1/2026-11-15T10/user-1";

  let spies: MockInstance[];
  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    spies = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
    ];
  });

  function logged(): string {
    return JSON.stringify([
      ...spies.flatMap((spy) => spy.mock.calls),
      ...loggerErrorMock.mock.calls,
      ...loggerWarnMock.mock.calls,
      ...loggerInfoMock.mock.calls,
      ...loggerDebugMock.mock.calls,
    ]);
  }
  const rejection = (statusCode: number | null, name: string) => ({
    data: null,
    error: { name, message: "Resend said no", statusCode },
    headers: null,
  });

  const cases: Array<[string, () => void, boolean]> = [
    ["a Resend constructor error", () => ResendMock.mockImplementationOnce(function () { throw new Error("bad key"); }), false],
    ["a swallowed thrown send", () => sendMock.mockRejectedValueOnce(new Error("network")), false],
    ["a thrown send the step retries", () => sendMock.mockRejectedValueOnce(new Error("network")), true],
    ["an already-sent key", () => sendMock.mockResolvedValueOnce(rejection(409, "invalid_idempotent_request")), true],
    ["a retried 503", () => sendMock.mockResolvedValueOnce(rejection(503, "application_error")), true],
    ["a rejected 422", () => sendMock.mockResolvedValueOnce(rejection(422, "validation_error")), false],
    ["a quota 429", () => sendMock.mockResolvedValueOnce(rejection(429, "daily_quota_exceeded")), true],
  ];

  it.each(cases)("%s logs the kind, never the subject", async (_label, arrange, throwOnRetryable) => {
    arrange();
    await sendEmail(params, { idempotencyKey: KEY, throwOnRetryable }).catch(() => {});
    const text = logged();
    expect(text).not.toBe("[]");
    expect(text).not.toContain("Maria");
    expect(text).not.toContain("Surf Co");
    expect(text).toContain('"kind":"client-upload"');
  });

  it("an explicit label is the kind, and wins over the key", async () => {
    sendMock.mockResolvedValueOnce(rejection(422, "validation_error"));
    await sendEmail(params, { label: "member-joined", idempotencyKey: KEY });
    expect(logged()).toContain('"kind":"member-joined"');
    expect(logged()).not.toContain("client-upload");
  });

  it("an explicit label without a key is the kind", async () => {
    sendMock.mockRejectedValueOnce(new Error("network"));
    await sendEmail(params, { label: "approval-requested" });
    expect(logged()).toContain('"kind":"approval-requested"');
    expect(logged()).not.toContain("Maria");
  });

  it("a label that is not a plain label is never logged", async () => {
    sendMock.mockResolvedValueOnce(rejection(422, "validation_error"));
    await sendEmail(params, { label: "Maria Lopez" });
    expect(logged()).not.toContain("Maria");
    expect(logged()).toContain('"kind":"unlabelled"');
  });

  it("a key whose first part is not a plain label is not logged as the kind", async () => {
    sendMock.mockResolvedValueOnce(rejection(422, "validation_error"));
    await sendEmail(params, { idempotencyKey: "Maria Lopez/1" });
    expect(logged()).not.toContain("Maria");
    expect(logged()).toContain('"kind":"unlabelled"');
  });
});

/**
 * R23-client-journey L4: a caller that tells someone "they were emailed" needs
 * to know the email went out. true only when Resend accepted it.
 */
describe("sendEmail - whether the email went out", () => {
  const params = { to: "user@example.com", subject: "Hi", html: "<p>hi</p>" };

  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("an accepted send resolves true", async () => {
    await expect(sendEmail(params)).resolves.toBe(true);
  });

  it("a repeat of an idempotency key Resend already sent resolves true", async () => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "invalid_idempotent_request", message: "x", statusCode: 409 },
      headers: null,
    });
    await expect(sendEmail(params, { idempotencyKey: "k" })).resolves.toBe(true);
  });

  it("no RESEND_API_KEY resolves false", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(sendEmail(params)).resolves.toBe(false);
  });

  it("a Resend constructor error resolves false", async () => {
    ResendMock.mockImplementationOnce(function BadCtor() {
      throw new Error("bad key");
    });
    await expect(sendEmail(params)).resolves.toBe(false);
  });

  it("a Resend rejection resolves false", async () => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "validation_error", message: "x", statusCode: 422 },
      headers: null,
    });
    await expect(sendEmail(params)).resolves.toBe(false);
  });

  it("a quota error resolves false, even under throwOnRetryable", async () => {
    sendMock.mockResolvedValueOnce({
      data: null,
      error: { name: "daily_quota_exceeded", message: "x", statusCode: 429 },
      headers: null,
    });
    await expect(sendEmail(params, { throwOnRetryable: true })).resolves.toBe(false);
  });

  it("a network error resolves false", async () => {
    sendMock.mockRejectedValueOnce(new Error("network down"));
    await expect(sendEmail(params)).resolves.toBe(false);
  });
});

// R41 lead review: why a send didn't go. A quota 429 is "try later", never
// "refused for good"; sendEmail's true/false is unchanged.
describe("sendEmailOutcome - why a send didn't go", () => {
  const params = { to: "user@example.com", subject: "Hi", html: "<p>hi</p>" };
  const rejection = (statusCode: number, name: string) => ({ data: null, error: { name, message: "x", statusCode }, headers: null });

  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("an accepted send, or a key Resend already sent, is sent", async () => {
    await expect(sendEmailOutcome(params)).resolves.toEqual({ sent: true });
    sendMock.mockResolvedValueOnce(rejection(409, "invalid_idempotent_request"));
    await expect(sendEmailOutcome(params, { idempotencyKey: "k" })).resolves.toEqual({ sent: true });
  });

  it.each(["daily_quota_exceeded", "monthly_quota_exceeded"])("a %s 429 is not sent, try later", async (name) => {
    sendMock.mockResolvedValueOnce(rejection(429, name));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "try_later" });
  });

  // R41 lead review: no key or a bad key is the app's set-up, fixed once for
  // every address; another 4xx (422) is this address or email, refused for good.
  it("no key or a bad key (constructor, 401, 403) is not configured", async () => {
    sendMock.mockResolvedValueOnce(rejection(401, "missing_api_key"));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "not_configured" });
    sendMock.mockResolvedValueOnce(rejection(403, "invalid_api_key"));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "not_configured" });
    ResendMock.mockImplementationOnce(function BadCtor() {
      throw new Error("bad key");
    });
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "not_configured" });
    vi.stubEnv("RESEND_API_KEY", "");
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "not_configured" });
  });

  // R42 security L2: classified by Resend's error name (its errors page). An
  // error about our request or account set-up hits every send, so it is fixed
  // once and then every send can go: never "refused" for good.
  it.each([
    [422, "invalid_from_address"],
    [422, "missing_required_field"],
    [422, "missing_required_parameter"],
    [422, "invalid_parameter"],
    [422, "invalid_access"],
    [422, "invalid_region"],
    [400, "validation_error"],
    [422, "validation_error"],
    [400, "invalid_idempotency_key"],
    [404, "not_found"],
    [405, "method_not_allowed"],
    [401, "restricted_api_key"],
    [403, "suspended_api_key"],
    [403, "invalid_permission"],
  ])("a %i %s (our request or set-up) is not configured, and is never thrown", async (status, name) => {
    sendMock.mockResolvedValueOnce(rejection(status, name));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "not_configured" });
    sendMock.mockResolvedValueOnce(rejection(status, name));
    await expect(sendEmailOutcome(params)).resolves.toEqual({ sent: false, reason: "not_configured" });
  });

  it("a 409 resource_locked is a rate limit: thrown to be retried, else try later", async () => {
    sendMock.mockResolvedValueOnce(rejection(409, "resource_locked"));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).rejects.toBeInstanceOf(RetryAfterError);
    sendMock.mockResolvedValueOnce(rejection(409, "resource_locked"));
    await expect(sendEmailOutcome(params)).resolves.toEqual({ sent: false, reason: "try_later" });
  });

  it("an error about this message's content (422 invalid_attachment) is refused for good", async () => {
    sendMock.mockResolvedValueOnce(rejection(422, "invalid_attachment"));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "refused" });
  });

  // One bad address must not be retried forever: a name Resend's page doesn't list stays refused.
  it("a 4xx with a name the table doesn't know is refused for good", async () => {
    sendMock.mockResolvedValueOnce(rejection(422, "some_new_error"));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).resolves.toEqual({ sent: false, reason: "refused" });
    sendMock.mockResolvedValueOnce(rejection(451, "security_error"));
    await expect(sendEmailOutcome(params)).resolves.toEqual({ sent: false, reason: "refused" });
  });

  it("resendErrorOutcome answers what sendEmailOutcome resolves to without throwOnRetryable", () => {
    expect(resendErrorOutcome({ name: "invalid_from_address", statusCode: 422 })).toEqual({ sent: false, reason: "not_configured" });
    expect(resendErrorOutcome({ name: "invalid_attachment", statusCode: 422 })).toEqual({ sent: false, reason: "refused" });
    expect(resendErrorOutcome({ name: "daily_quota_exceeded", statusCode: 429 })).toEqual({ sent: false, reason: "try_later" });
    expect(resendErrorOutcome({ name: "invalid_idempotent_request", statusCode: 409 })).toEqual({ sent: true });
  });

  it("without throwOnRetryable, a swallowed 5xx, rate limit or network error is try later", async () => {
    sendMock.mockResolvedValueOnce(rejection(503, "internal_server_error"));
    await expect(sendEmailOutcome(params)).resolves.toEqual({ sent: false, reason: "try_later" });
    sendMock.mockResolvedValueOnce(rejection(429, "rate_limit_exceeded"));
    await expect(sendEmailOutcome(params)).resolves.toEqual({ sent: false, reason: "try_later" });
    sendMock.mockRejectedValueOnce(new Error("network down"));
    await expect(sendEmailOutcome(params)).resolves.toEqual({ sent: false, reason: "try_later" });
  });

  it("under throwOnRetryable a rate limit still throws, as sendEmail's does", async () => {
    sendMock.mockResolvedValueOnce(rejection(429, "rate_limit_exceeded"));
    await expect(sendEmailOutcome(params, { throwOnRetryable: true })).rejects.toBeInstanceOf(RetryAfterError);
  });

  it("sendEmail answers the outcome's sent, for every case", async () => {
    sendMock.mockResolvedValueOnce(rejection(429, "daily_quota_exceeded"));
    await expect(sendEmail(params, { throwOnRetryable: true })).resolves.toBe(false);
    sendMock.mockResolvedValueOnce(rejection(422, "validation_error"));
    await expect(sendEmail(params)).resolves.toBe(false);
    await expect(sendEmail(params)).resolves.toBe(true);
  });
});
