import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { captureExceptionMock, captureMessageMock } = vi.hoisted(() => ({
  captureExceptionMock: vi.fn(),
  captureMessageMock: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: captureExceptionMock,
  captureMessage: captureMessageMock,
}));

import { cutBlobUrls } from "@/lib/blobKey";
import { logger } from "@/lib/logger";
import { redactBreadcrumb, redactForSentry, redactOutgoingSpan, redactOutgoingUrl } from "@/lib/sentryRedaction";

/**
 * R70 BF2 (the cure). A stored file's key ends in the customer's file name, so any
 * place that prints a stored file's URL prints the name. R65 to R69 each patched
 * the call sites one at a time; this locks the two exits every string passes
 * through: the logger (console and Sentry) and the one Sentry hook. Any string
 * with a blob URL that ends in a file name comes out of each exit without it.
 *
 * Cost: the cut runs on text anyone can make the app log (a provider's reply, an
 * alt text), so it is timed on crafted text, in the shape of linearText.guard.test.ts:
 * the best of three runs, and a failure only for growth over 3x at two size steps
 * AND a material cost.
 */

const NAME = "Maria_passport";
const HOSTS = [
  "abc123.public.blob.vercel-storage.com",
  "abc123.private.blob.vercel-storage.com",
  "abc123.blob.vercel-storage.com",
  "ABC123.PUBLIC.BLOB.VERCEL-STORAGE.COM",
];
const KEYS = [
  `1730000000000-ab12cd34-${NAME}.jpg`,
  `1730000000000-ab-${NAME}.jpg`,
  `ul/link_A-1/0123456789abcdef-${NAME}.jpg`,
  `covers/ws_1/1730000000000-ab12cd34-${NAME}.jpg`,
  `logos/${NAME}.png`,
  `${NAME}.png`,
];
const URLS = HOSTS.flatMap((host) => KEYS.flatMap((key) => [`https://${host}/${key}`, `https://${host}/${key}?download=1#top`]));

/** Ways a text quotes an address: bare, in words, in JSON, in a list, at the end of a sentence. */
function quoted(url: string): string[] {
  return [
    url,
    `provider said: could not fetch ${url} (code 9004)`,
    `{"image_url":"${url}","error":{"message":"media could not be fetched from ${url}."}}`,
    `[${url}, ${url}]`,
    `could not fetch '${url}'.`,
  ];
}

/** The same address as a Graph-style JSON body writes it: every slash escaped. */
const escaped = (text: string) => text.replace(/\//g, "\\/");

const SAMPLES = [...URLS, ...URLS.map(escaped)].flatMap(quoted);

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("SENTRY_DSN", "https://public@o0.ingest.sentry.io/1");
  vi.stubEnv("LOG_LEVEL", "");
  captureExceptionMock.mockReset();
  captureMessageMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("a stored file's name leaves no exit", () => {
  it("covers many samples", () => {
    expect(SAMPLES.length).toBeGreaterThan(100);
    for (const sample of SAMPLES) expect(sample).toContain(NAME);
  });

  it("the logger: a context field, a nested field, the message, an Error", () => {
    const spies = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
    ];
    for (const sample of SAMPLES) {
      const error = new Error(sample);
      error.stack = `Error: ${sample}\n    at run (file.ts:1:1)`;
      logger.error(sample, { body: sample, nested: { list: [{ reply: sample }] }, error });
      logger.warn(sample, { body: sample });
    }
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain(NAME);
    expect(JSON.stringify(captureMessageMock.mock.calls)).not.toContain(NAME);
    expect(
      JSON.stringify(captureExceptionMock.mock.calls.map(([e, hint]) => [(e as Error).message, (e as Error).stack, hint])),
    ).not.toContain(NAME);
    // Sentry really was reached, so the checks above are not vacuous.
    expect(captureExceptionMock).toHaveBeenCalledTimes(SAMPLES.length);
    expect(captureMessageMock).toHaveBeenCalledTimes(SAMPLES.length);
  });

  it("the logger, in production's JSON line", () => {
    vi.stubEnv("NODE_ENV", "production");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const sample of SAMPLES) logger.error(sample, { body: sample });
    expect(JSON.stringify(spy.mock.calls)).not.toContain(NAME);
  });

  it("an outgoing URL, a fetch breadcrumb, a console breadcrumb and an http.client span", () => {
    for (const url of URLS) {
      const path = new URL(url).pathname;
      expect(redactOutgoingUrl(url), url).not.toContain(NAME);
      expect(JSON.stringify(redactBreadcrumb({ category: "fetch", message: `GET ${url}`, data: { url } })), url).not.toContain(NAME);
      expect(
        JSON.stringify(
          redactOutgoingSpan({
            op: "http.client",
            description: `GET ${url}`,
            data: { url, "url.full": url, "http.url": url, "http.target": path, "url.path": path },
          }),
        ),
        url,
      ).not.toContain(NAME);
    }
  });

  it("the one hook: breadcrumbs of every category, exception values, messages, the request and the transaction", () => {
    for (const sample of SAMPLES) {
      const event = {
        message: sample,
        transaction: sample,
        request: { url: sample },
        exception: { values: [{ type: "Error", value: sample }] },
        breadcrumbs: [
          { category: "console", message: sample, data: { arguments: [sample] } },
          { category: "fetch", message: sample, data: { url: sample } },
          { category: "ui.click", message: sample },
        ],
        extra: { body: sample },
      };
      expect(JSON.stringify(redactForSentry(event)), sample).not.toContain(NAME);
    }
  });
});

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

const SIZES = [8_000, 16_000, 32_000, 64_000] as const;
const MAX_GROWTH = 3;
/** A quadratic cut costs seconds at 64,000 characters; a linear one about a millisecond. */
const MATERIAL_MS = 200;
const TIMINGS = 3;
/** About 1 MB, a backstop for a gross case only: a linear cut takes about 10 ms here, a CI runner about 3x. */
const MEGABYTE = 1_000_000;
const MEGABYTE_BUDGET_MS = 3_000;

type Helper = (text: string) => unknown;

function bestOf(helper: Helper, input: string, times = TIMINGS): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < times; run += 1) {
    const started = performance.now();
    helper(input);
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/** `unit` repeated to about `size` characters, then cut to exactly that. */
function fill(unit: string, size: number): string {
  return unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
}

const BLOB = ".blob.vercel-storage.com";
const STORE = `abc123.public${BLOB}`;
// One real blob URL leads every input, so the cut's quick look for the blob host
// finds it and the pattern really runs over the crafted text after it.
const LEAD_URL = `https://${STORE}/1730000000000-ab12cd34-${NAME}.jpg `;
const CRAFTED_RUNS: Record<string, (size: number) => string> = {
  "many https:// each with a long host run": (size) => fill(`https://${"a".repeat(300)}`, size),
  "many https:// with a host run and no slash": (size) => fill(`https://${"a-".repeat(150)}`, size),
  "one https:// and a long run of the blob host": (size) => `https://${fill(BLOB, size)}`,
  "many blob hosts with no path": (size) => fill(`https://${STORE}`, size),
  "many blob hosts with a long host run before": (size) => fill(`https://${"a".repeat(100)}${BLOB} `, size),
  "a long path with no lead": (size) => `https://${STORE}/${"x".repeat(size)}`,
  "many paths with no lead": (size) => fill(`https://${STORE}/${"x".repeat(60)} `, size),
  "a long path that nearly has a lead": (size) => `https://${STORE}/${fill("1730000000000-", size)}`,
  "a long upload-link path that nearly has a lead": (size) => `https://${STORE}/ul/${"a".repeat(size)}`,
  "a long cover path that nearly has a lead": (size) => `https://${STORE}/covers/${fill("a/", size)}`,
  "many trailing full stops": (size) => `https://${STORE}/${fill("a.", 10)}${".".repeat(size)}`,
  "many queries and fragments": (size) => fill(`https://${STORE}/k?${"a=b&".repeat(20)}#f `, size),
  "many urls with names": (size) => fill(`https://${STORE}/1730000000000-ab12cd34-${NAME}.jpg `, size),
  "many escaped https:\\/\\/ each with a long host run": (size) => fill(`https:\\/\\/${"a".repeat(300)}`, size),
  "many escaped blob hosts with no lead": (size) => fill(`https:\\/\\/${STORE}`, size),
  "an escaped host and a long run of escaped slashes": (size) => `https:\\/\\/${STORE}${fill("\\/", size)}`,
  "an escaped host and many escaped segments with no lead": (size) => `https:\\/\\/${STORE}${fill("\\/x", size)}`,
  "many slashes and backslashes": (size) => `https://${STORE}${fill("\\/\\", size)}`,
  "many escaped urls with names": (size) => fill(`https:\\/\\/${STORE}\\/ul\\/l1\\/0123456789abcdef-${NAME}.jpg `, size),
};

const CRAFTED: Record<string, (size: number) => string> = Object.fromEntries(
  Object.entries(CRAFTED_RUNS).map(([name, at]) => [name, (size: number) => `${LEAD_URL}${at(size)}`]),
);

const growthMessage =(name: string, sizes: readonly number[], ms: number[]) =>
  `${name}: ${ms.map((value) => `${value.toFixed(1)} ms`).join(" -> ")} at ${sizes.join(", ")}`;

/** Where `helper` grew over 3x at two size steps and cost over `materialMs` at the largest one. */
function growthFailures(
  helper: Helper,
  inputs: Record<string, (size: number) => string>,
  sizes: readonly number[],
  materialMs: number,
  measured?: string[],
  times = TIMINGS,
): string[] {
  const found: string[] = [];
  for (const [name, at] of Object.entries(inputs)) {
    const ms = sizes.map((size) => bestOf(helper, at(size), times));
    measured?.push(growthMessage(name, sizes, ms));
    const grew = ms.slice(1).map((value, index) => value > MAX_GROWTH * ms[index]);
    // Over 3x at each of the last two steps AND material at the largest size.
    if (grew.slice(-2).every(Boolean) && ms[ms.length - 1] > materialMs) found.push(growthMessage(name, sizes, ms));
  }
  return found;
}

describe("cutting stored-file addresses costs linear time", () => {
  const measured: string[] = [];

  it("cutBlobUrls: no costly growth on crafted text, and 1 MB of it within a generous budget", () => {
    expect(growthFailures(cutBlobUrls, CRAFTED, SIZES, MATERIAL_MS, measured)).toEqual([]);
    for (const [name, at] of Object.entries(CRAFTED)) {
      const ms = bestOf(cutBlobUrls, at(MEGABYTE));
      measured.push(`${name}: ${ms.toFixed(1)} ms at ${MEGABYTE}`);
      expect(ms, name).toBeLessThan(MEGABYTE_BUDGET_MS);
    }
  }, 60_000);

  it("redactForSentry and redactOutgoingUrl: the same, on a string, an event and a breadcrumb", () => {
    const wrapped: Helper[] = [
      (text) => redactForSentry(text),
      (text) => redactForSentry({ message: text, breadcrumbs: [{ category: "console", message: text }] }),
      (text) => redactOutgoingUrl(text),
    ];
    for (const helper of wrapped) {
      expect(growthFailures(helper, CRAFTED, SIZES, MATERIAL_MS)).toEqual([]);
      for (const [name, at] of Object.entries(CRAFTED)) {
        expect(bestOf(helper, at(MEGABYTE)), name).toBeLessThan(MEGABYTE_BUDGET_MS);
      }
    }
  }, 60_000);

  it("the logger: 1 MB of crafted text in a context field and in the message", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SENTRY_DSN", "");
    const call: Helper = (text) => logger.error(text, { body: text });
    expect(growthFailures(call, CRAFTED, SIZES, MATERIAL_MS)).toEqual([]);
    for (const [name, at] of Object.entries(CRAFTED)) {
      expect(bestOf(call, at(MEGABYTE), 1), name).toBeLessThan(MEGABYTE_BUDGET_MS);
    }
  }, 60_000);

  it("fails on a planted quadratic cut through the growth check alone", () => {
    // A plain double loop: exactly quadratic on any machine and any Node. The
    // regex planted before (/a*b/g on a run of "a") grew too little per
    // doubling on CI's runner, so the growth check missed it and this test
    // failed on PR #317 (the same cure as linearText.guard.test.ts in #316).
    const quadratic: Helper = (text) => {
      let marks = 0;
      for (let from = 0; from < text.length; from += 1) {
        for (let at = from; at < text.length; at += 1) marks += text.charCodeAt(at) & 1;
      }
      return String(marks);
    };
    const runs = { "a run of a": (size: number) => "a".repeat(size) };
    const sizes = [4_000, 8_000, 16_000, 32_000];
    // A quadratic grows about 4x per doubling against the 3x line, so a busy
    // runner that slows one size's every timing can hide one step. Best of 5,
    // and up to 3 tries: a guard that really missed a quadratic misses all 3.
    let found: string[] = [];
    const tries: string[] = [];
    for (let attempt = 0; attempt < 3 && found.length === 0; attempt += 1) {
      found = growthFailures(quadratic, runs, sizes, 20, tries, 5);
    }
    expect(found, tries.join("\n")).toHaveLength(1);
    expect(growthFailures((text) => text.replace(/a+/g, "a"), runs, sizes, 0)).toEqual([]);
  }, 60_000);

  it("logs what it measured", () => {
    console.info(`blob cut timing (best of ${TIMINGS}):\n${measured.join("\n")}`);
    expect(measured.length).toBeGreaterThan(0);
  });
});
