import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { initMock, captureRequestErrorMock, installConsoleCutMock, notifyOperatorMock } = vi.hoisted(() => ({
  initMock: vi.fn(),
  captureRequestErrorMock: vi.fn(),
  installConsoleCutMock: vi.fn(),
  notifyOperatorMock: vi.fn(),
}));
vi.mock("./server/notifications/operatorNotice", () => ({ notifyOperator: notifyOperatorMock }));
vi.mock("./lib/consoleCut", () => ({ installConsoleCut: installConsoleCutMock }));
vi.mock("@sentry/nextjs", () => ({
  init: initMock,
  captureRequestError: captureRequestErrorMock,
  captureRouterTransitionStart: vi.fn(),
}));

import { onRequestError, register } from "./instrumentation";
import { SENTRY_DATA_COLLECTION, redactForSentry } from "./lib/sentryRedaction";

// 2026-11-02 scale audit (jobs B3): the server/edge init redacts the URL of every
// outgoing request (lib/sentryRedaction.ts) because upload sessions are capability
// URLs. The DSN handling and the sample rate are unchanged.
describe("instrumentation register()", () => {
  const SESSION =
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=SESSION-SECRET-1";

  beforeEach(() => {
    initMock.mockReset();
    vi.stubEnv("SENTRY_DSN", "https://key@sentry.example/1");
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["nodejs", "edge"])("inits Sentry on the %s runtime with the redaction hooks and the same options as before", async (runtime) => {
    vi.stubEnv("NEXT_RUNTIME", runtime);

    await register();

    expect(initMock).toHaveBeenCalledTimes(1);
    expect(initMock.mock.calls[0][0]).toMatchObject({
      dsn: "https://key@sentry.example/1",
      tracesSampleRate: 0.1,
      enabled: true,
      dataCollection: SENTRY_DATA_COLLECTION,
      beforeBreadcrumb: expect.any(Function),
      beforeSendSpan: expect.any(Function),
    });
  });

  it("the breadcrumb hook strips the session URI of an outgoing request", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    const { beforeBreadcrumb } = initMock.mock.calls[0][0] as {
      beforeBreadcrumb: (breadcrumb: unknown) => { data?: Record<string, unknown> } | null;
    };

    const out = beforeBreadcrumb({
      type: "http",
      category: "http",
      data: { url: SESSION, "http.query": "?upload_id=SESSION-SECRET-1", "http.method": "PUT" },
    });

    expect(JSON.stringify(out)).not.toContain("SESSION-SECRET");
    expect(out?.data).toEqual({ url: "https://www.googleapis.com/[redacted]", "http.method": "PUT" });
  });

  it("the span hook strips the session URI of an outgoing request", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    const { beforeSendSpan } = initMock.mock.calls[0][0] as {
      beforeSendSpan: (span: unknown) => unknown;
    };

    const out = beforeSendSpan({
      span_id: "s",
      trace_id: "t",
      op: "http.client",
      description: "PUT https://www.googleapis.com/upload/youtube/v3/videos",
      data: { "url.full": SESSION, "http.url": SESSION, "http.query": "?upload_id=SESSION-SECRET-1" },
    });

    expect(JSON.stringify(out)).not.toContain("SESSION-SECRET");
    expect(JSON.stringify(out)).not.toContain("upload_id");
  });

  // R70 review M1: the Vercel log is cut whether or not Sentry is on.
  it.each(["nodejs", "edge"])("installs the console cut on the %s runtime, with a DSN and without one", async (runtime) => {
    vi.stubEnv("NEXT_RUNTIME", runtime);
    installConsoleCutMock.mockReset();

    await register();
    expect(installConsoleCutMock).toHaveBeenCalledTimes(1);
    expect(installConsoleCutMock).toHaveBeenCalledWith(console);

    installConsoleCutMock.mockReset();
    vi.stubEnv("SENTRY_DSN", "");
    await register();
    expect(installConsoleCutMock).toHaveBeenCalledWith(console);
    expect(initMock).toHaveBeenCalledTimes(1);
  });

  it("installs the console cut after Sentry.init, so Sentry's own console hook sees cut arguments", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    installConsoleCutMock.mockReset();

    await register();

    expect(initMock.mock.invocationCallOrder[0]).toBeLessThan(installConsoleCutMock.mock.invocationCallOrder[0]);
  });

  it("installs nothing on another runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "");
    installConsoleCutMock.mockReset();

    await register();

    expect(installConsoleCutMock).not.toHaveBeenCalled();
  });

  it("does nothing without a DSN", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");

    await register();

    expect(initMock).not.toHaveBeenCalled();
  });

  it("falls back to NEXT_PUBLIC_SENTRY_DSN, as before", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://public@sentry.example/2");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");

    await register();

    expect(initMock.mock.calls[0][0]).toMatchObject({ dsn: "https://public@sentry.example/2" });
  });
});

// R43 (lead): an incoming path's link token (/c/, /u/, /v/, /join/ and their
// API routes) never reaches Sentry, from the server or the browser.
describe("link tokens in incoming paths", () => {
  const TOKEN_URL = "https://vibesocials.wtf/c/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  type Hooks = {
    beforeSend: (event: unknown) => unknown;
    beforeSendTransaction: (event: unknown) => unknown;
    beforeSendSpan?: (span: unknown) => unknown;
    beforeBreadcrumb: (breadcrumb: unknown) => unknown;
  };
  const EVENT = { transaction: "GET /c/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx", request: { url: TOKEN_URL } };

  it("the server init redacts incoming spans, the event's request URL and transaction, and breadcrumbs", async () => {
    initMock.mockReset();
    vi.stubEnv("SENTRY_DSN", "https://key@sentry.example/1");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    const hooks = initMock.mock.calls[0][0] as Hooks;

    expect(JSON.stringify(hooks.beforeSend(EVENT))).not.toContain("LINK-SECRET");
    expect(JSON.stringify(hooks.beforeSendTransaction(EVENT))).not.toContain("LINK-SECRET");
    const span = hooks.beforeSendSpan!({ op: "http.server", description: "GET /c/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx", data: { "url.full": TOKEN_URL } });
    expect(JSON.stringify(span)).not.toContain("LINK-SECRET");
    const crumb = hooks.beforeBreadcrumb({ category: "console", message: `served ${TOKEN_URL}` });
    expect(JSON.stringify(crumb)).not.toContain("LINK-SECRET");
  });

  it("the client init redacts beforeSend and navigation and fetch breadcrumbs", async () => {
    initMock.mockReset();
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://public@sentry.example/2");
    vi.resetModules();
    await import("./instrumentation-client");
    expect(initMock).toHaveBeenCalledTimes(1);
    const hooks = initMock.mock.calls[0][0] as Hooks;

    expect(JSON.stringify(hooks.beforeSend(EVENT))).not.toContain("LINK-SECRET");
    expect(JSON.stringify(hooks.beforeSendTransaction(EVENT))).not.toContain("LINK-SECRET");
    const navigation = hooks.beforeBreadcrumb({ category: "navigation", data: { from: "/", to: "/v/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(navigation).toEqual({ category: "navigation", data: { from: "/", to: "/v/[token]" } });
    const fetchCrumb = hooks.beforeBreadcrumb({ category: "fetch", data: { url: "/api/review-link/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx/posts", method: "GET" } });
    expect(JSON.stringify(fetchCrumb)).not.toContain("LINK-SECRET");
    // R43 review: the browser's fetch spans, and account links' #fragment.
    const span = hooks.beforeSendSpan!({
      op: "http.client",
      description: "POST https://vibesocials.wtf/api/invites/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx/accept",
      data: { url: "https://vibesocials.wtf/api/invites/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx/accept", "http.url": "https://vibesocials.wtf/api/invites/LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx/accept" },
    });
    expect(JSON.stringify(span)).not.toContain("LINK-SECRET");
    const reset = hooks.beforeSend({ request: { url: "https://vibesocials.wtf/reset-password#LINK-SECRET-9_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx" } });
    expect(JSON.stringify(reset)).not.toContain("LINK-SECRET");
  });
});

// R44 (security M1, L1): one rule for the whole event, on the server and in the
// browser. Cookies and request headers are never collected, and every hook runs
// the same redaction.
describe("one Sentry rule on both inits", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function expectOneRule(options: Record<string, unknown>): void {
    expect(options.dataCollection).toBe(SENTRY_DATA_COLLECTION);
    expect(options).not.toHaveProperty("sendDefaultPii");
    for (const hook of ["beforeSend", "beforeSendTransaction", "beforeSendSpan", "beforeBreadcrumb"]) {
      expect(options[hook]).toBe(redactForSentry);
    }
  }

  it("the server init", async () => {
    initMock.mockReset();
    vi.stubEnv("SENTRY_DSN", "https://key@sentry.example/1");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    expectOneRule(initMock.mock.calls[0][0] as Record<string, unknown>);
  });

  it("the client init", async () => {
    initMock.mockReset();
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://public@sentry.example/2");
    vi.resetModules();
    const { redactForSentry: fresh, SENTRY_DATA_COLLECTION: freshCollection } = await import("./lib/sentryRedaction");
    await import("./instrumentation-client");
    const options = initMock.mock.calls[0][0] as Record<string, unknown>;
    expect(options.dataCollection).toBe(freshCollection);
    for (const hook of ["beforeSend", "beforeSendTransaction", "beforeSendSpan", "beforeBreadcrumb"]) {
      expect(options[hook]).toBe(fresh);
    }
    expect(options).not.toHaveProperty("sendDefaultPii");
  });
});

// R82-OP: a server error tells the operator, with or without Sentry: the route
// path, the method and the error's name and message cut to 200 characters,
// never the request's headers or body.
describe("onRequestError tells the operator", () => {
  const CONTEXT = {
    routerKind: "App Router",
    routePath: "/reports",
    routeType: "render",
    renderSource: "react-server-components",
    revalidateReason: undefined,
  } as const;

  beforeEach(() => {
    notifyOperatorMock.mockReset();
    notifyOperatorMock.mockResolvedValue(true);
    captureRequestErrorMock.mockReset();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("notifies with the path, the method and a cut message, and no headers", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "");
    const error = new TypeError(`Cannot read properties of undefined ${"y".repeat(400)}`);

    await onRequestError(
      error,
      { path: "/reports?month=2026-11", method: "GET", headers: { cookie: "session=SECRET-COOKIE" } },
      CONTEXT,
    );

    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    const [kind, subject, lines] = notifyOperatorMock.mock.calls[0] as [string, string, string[]];
    expect(kind).toBe("server-error");
    const text = [subject, ...lines].join(" | ");
    expect(text).toContain("GET /reports");
    expect(text).not.toContain("month=2026-11");
    expect(text).toContain("TypeError");
    expect(text).not.toContain("SECRET-COOKIE");
    const message = lines.find((line) => line.includes("Cannot read"))!;
    expect(message.length).toBeLessThanOrEqual(140);
    expect(captureRequestErrorMock).not.toHaveBeenCalled();
  });

  it("still hands the error to Sentry when a DSN is set", async () => {
    vi.stubEnv("SENTRY_DSN", "https://key@sentry.example/1");
    await onRequestError(new Error("x"), { path: "/queue", method: "POST", headers: {} }, CONTEXT);
    expect(captureRequestErrorMock).toHaveBeenCalledTimes(1);
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
  });

  it("never throws when the notice does", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    notifyOperatorMock.mockRejectedValue(new Error("down"));
    await expect(onRequestError(new Error("x"), { path: "/queue", method: "GET", headers: {} }, CONTEXT)).resolves.toBeUndefined();
  });

  it("a Prisma error: its name, code and digest and the first line before \"invocation\", never the caption it printed", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    const error = Object.assign(
      new Error(
        '\nInvalid `prisma.postJob.create()` invocation:\n\n{\n  data: {\n    baseCaption: "Secret caption about our new surf camp",\n  }\n}\n\nUnique constraint failed on the fields: (`id`)',
      ),
      { name: "PrismaClientKnownRequestError", code: "P2002", digest: "1234567890" },
    );

    await onRequestError(error, { path: "/api/posts", method: "POST", headers: {} }, CONTEXT);

    const lines = notifyOperatorMock.mock.calls[0][2] as string[];
    const line = lines.find((entry) => entry.startsWith("Error:"))!;
    expect(line).toBe("Error: PrismaClientKnownRequestError, code P2002, digest 1234567890: Invalid `prisma.postJob.create()`");
    expect(JSON.stringify(notifyOperatorMock.mock.calls)).not.toContain("Secret caption");
  });

  it("holds the error's answer at most 1 s: the quick, memory-only notice", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    await onRequestError(new Error("x"), { path: "/queue", method: "GET", headers: {} }, CONTEXT);
    expect(notifyOperatorMock.mock.calls[0][3]).toEqual({ quick: true });
  });
});
