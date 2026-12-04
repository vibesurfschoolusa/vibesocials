import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendEmailMock, loggerErrorMock } = vi.hoisted(() => ({
  sendEmailMock: vi.fn(),
  loggerErrorMock: vi.fn(),
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: sendEmailMock }));
vi.mock("@/lib/logger", () => ({
  logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import {
  OPERATOR_NOTICE_SEND_BOUND_MS,
  notifyOperator,
  operatorNoticeRecentlySent,
  resetOperatorNoticesForTest,
} from "./operatorNotice";

// R82-OP: the one way the operator hears about trouble. It must work with the
// database down, so it is kept in memory: at most one email per kind an hour.
describe("notifyOperator", () => {
  beforeEach(() => {
    resetOperatorNoticesForTest();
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

  it("leaves no secret-looking text in the email: tokens, bearer values and addresses are cut", async () => {
    await notifyOperator("server-error", "Failed for someone@customer.example", [
      "Error: Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123456789",
      "token=ya29.A0ARrdaM-abcdefghijklmnopqrstuvwxyz0123456789 at /api/posts",
      "mail customer@shop.example about it",
      "word ".repeat(100),
    ]);
    const { subject, html } = sendEmailMock.mock.calls[0][0];
    const all = `${subject}\n${html}`;
    expect(all).not.toContain("someone@customer.example");
    expect(all).not.toContain("customer@shop.example");
    expect(all).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(all).toContain("/api/posts");
    expect(all).toContain("word word");
    expect(all).not.toContain("word ".repeat(41));
  });

  it("escapes HTML in a line", async () => {
    await notifyOperator("server-error", "A page failed", ["<script>alert(1)</script>"]);
    expect(sendEmailMock.mock.calls[0][0].html).not.toContain("<script>");
  });
});
