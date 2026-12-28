import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns", () => ({ default: { lookup: dns.lookup }, lookup: dns.lookup }));

import { isOpenablePublicUrl } from "@/lib/websiteAddress";

import { publicLookup } from "./publicAddress";
import { PAGE_MAX_BYTES, readPage } from "./readPage";

/** A real server on 127.0.0.1: what it was asked, and how it answers. */
let answer: (req: IncomingMessage, res: ServerResponse) => void;
let asked: { path: string; headers: http.IncomingHttpHeaders; method?: string }[];
let server: http.Server;
let base: string;

/** The real rule, plus the test's own server. */
const allow = (url: URL) => url.origin === base || isOpenablePublicUrl(url);
const read = (path = "/", signal = AbortSignal.timeout(5_000)) => readPage(new URL(path, base), { signal, allow });
const page = (body: string | Buffer, headers: http.OutgoingHttpHeaders = {}, status = 200) => {
  answer = (_req, res) => {
    res.writeHead(status, { "Content-Type": "text/html", ...headers });
    res.end(body);
  };
};

beforeEach(async () => {
  asked = [];
  dns.lookup.mockReset();
  server = http.createServer((req, res) => {
    asked.push({ path: req.url ?? "", headers: req.headers, method: req.method });
    // The reader stops early on purpose; that is no fault of the test's server.
    res.on("error", () => {});
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("readPage: what it asks", () => {
  it("one GET that says who asks, with no cookies", async () => {
    page("<p>Hello</p>");
    expect(await read("/a?b=1")).toEqual({ ok: true, url: new URL("/a?b=1", base), html: "<p>Hello</p>" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ path: "/a?b=1", method: "GET" });
    expect(asked[0].headers).toMatchObject({
      "user-agent": "Mozilla/5.0 (compatible; VibeSocials/1.0; +https://vibesocials.wtf/help)",
      accept: "text/html",
    });
    expect(asked[0].headers).not.toHaveProperty("cookie");
  });

  it("connects through the checked lookup, always checks the certificate, and shares no connection", async () => {
    const seen: https.RequestOptions[] = [];
    vi.spyOn(https, "request").mockImplementation(((_url: URL, options: https.RequestOptions) => {
      seen.push(options);
      return http.request(base, options);
    }) as typeof https.request);
    await readPage(new URL("https://site.example/"), { signal: AbortSignal.timeout(1_000) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ rejectUnauthorized: true, agent: false });
    expect(seen[0].lookup).toBe(publicLookup);
  });

  it("a name that points to this machine is not opened", async () => {
    page("<p>Secret</p>");
    dns.lookup.mockImplementation((_h: string, _o: unknown, done: (e: null, a: unknown) => void) => done(null, [{ address: "127.0.0.1", family: 4 }]));
    const local = new URL(base);
    local.hostname = "rebound.example";
    expect(await readPage(local, { signal: AbortSignal.timeout(5_000), allow: () => true })).toEqual({ ok: false, reason: "unreachable" });
    expect(dns.lookup).toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it("without `allow`, the real rule refuses this server before anything is opened", async () => {
    page("<p>Hello</p>");
    expect(await readPage(new URL(base), { signal: AbortSignal.timeout(5_000) })).toEqual({ ok: false, reason: "unreachable" });
    expect(asked).toEqual([]);
  });
});

describe("readPage: redirects", () => {
  const redirects = (targets: Record<string, string>, status = 302) => {
    answer = (req, res) => {
      const to = targets[req.url ?? ""];
      if (to) res.writeHead(status, { Location: to }).end();
      else res.writeHead(200, { "Content-Type": "text/html" }).end(`<p>${req.url}</p>`);
    };
  };

  it.each([301, 302, 303, 307, 308])("follows a %s, and names the page it ended on", async (status) => {
    redirects({ "/": "/en/home" }, status);
    expect(await read()).toEqual({ ok: true, url: new URL("/en/home", base), html: "<p>/en/home</p>" });
  });

  it.each([
    "http://10.0.0.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://2130706433/",
    "http://[::1]/",
    "http://127.0.0.1:1/",
    "https://site.example:8443/",
    "http://db.internal/",
    "file:///etc/passwd",
    "http://[broken",
  ])("does not open a redirect to %s", async (target) => {
    const opened = [vi.spyOn(http, "request"), vi.spyOn(https, "request")];
    redirects({ "/": target });
    expect(await read()).toEqual({ ok: false, reason: "unreachable" });
    expect(opened[0]).toHaveBeenCalledTimes(1);
    expect(opened[1]).not.toHaveBeenCalled();
  });

  // Review 2026-12-28: every link of the page is read against this address, so a long one multiplies.
  it("does not follow a redirect to an address of more than 2,048 characters", async () => {
    const secure = vi.spyOn(https, "request");
    redirects({ "/": `https://site.example/${"a".repeat(2_048)}` });
    expect(await read()).toEqual({ ok: false, reason: "unreachable" });
    expect(secure).not.toHaveBeenCalled();
  });

  it("follows http to https", async () => {
    redirects({ "/": "https://site.example/" });
    const secure = vi.spyOn(https, "request").mockImplementation(((_url: URL, options: https.RequestOptions) =>
      http.request(new URL("/secure", base), options)) as typeof https.request);
    expect(await read()).toEqual({ ok: true, url: new URL("https://site.example/"), html: "<p>/secure</p>" });
    expect(secure).toHaveBeenCalledTimes(1);
  });

  it("five redirects are followed, a sixth is not, and a loop ends", async () => {
    redirects({ "/1": "/2", "/2": "/3", "/3": "/4", "/4": "/5", "/5": "/6" });
    expect(await read("/1")).toMatchObject({ ok: true });
    asked = [];
    redirects({ "/": "/1", "/1": "/2", "/2": "/3", "/3": "/4", "/4": "/5", "/5": "/6" });
    expect(await read()).toEqual({ ok: false, reason: "unreachable" });
    asked = [];
    redirects({ "/": "/" });
    expect(await read()).toEqual({ ok: false, reason: "unreachable" });
    expect(asked).toHaveLength(6);
  });
});

describe("readPage: the size cap", () => {
  it("keeps 3 MB of a plain page and stops the request", async () => {
    let closed!: () => void;
    const stopped = new Promise<void>((resolve) => (closed = resolve));
    answer = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      const chunk = "a".repeat(64 * 1024);
      const more = () => {
        while (!res.destroyed && res.write(chunk));
      };
      res.on("drain", more).on("close", closed);
      more();
    };
    const result = await read();
    expect(result.ok && result.html.length).toBe(PAGE_MAX_BYTES);
    await stopped;
  });

  it.each([
    ["gzip", gzipSync],
    ["br", brotliCompressSync],
  ])("keeps 3 MB of a %s bomb", async (encoding, compress) => {
    page(compress(Buffer.alloc(60 * 1024 * 1024, "a")), { "Content-Encoding": encoding });
    const result = await read();
    expect(result.ok && result.html.length).toBe(PAGE_MAX_BYTES);
  });

  it.each([
    ["gzip", gzipSync],
    ["x-gzip", gzipSync],
    ["br", brotliCompressSync],
    ["deflate", deflateSync],
    ["Deflate", deflateRawSync],
    ["identity", (body: Buffer) => body],
  ])("decodes %s", async (encoding, compress) => {
    page(compress(Buffer.from("<p>Olá</p>")), { "Content-Encoding": encoding });
    expect(await read()).toMatchObject({ ok: true, html: "<p>Olá</p>" });
  });

  it("an encoding it can't read, or a body that is not what it says, is no page", async () => {
    page("x", { "Content-Encoding": "zstd" });
    expect(await read()).toEqual({ ok: false, reason: "not_a_page" });
    page("not gzip at all", { "Content-Encoding": "gzip" });
    expect(await read()).toEqual({ ok: false, reason: "unreachable" });
  });
});

describe("readPage: the letters", () => {
  const latin = Buffer.from("<p>café</p>", "latin1");

  it("reads the charset from the header, then from a meta in the first 2 KB, else UTF-8", async () => {
    page(latin, { "Content-Type": 'text/html; charset="ISO-8859-1"' });
    expect(await read()).toMatchObject({ html: "<p>café</p>" });
    page(Buffer.concat([Buffer.from('<meta charset="windows-1252">'), latin]));
    expect(await read()).toMatchObject({ html: '<meta charset="windows-1252"><p>café</p>' });
    page(Buffer.concat([Buffer.from("<meta http-equiv='Content-Type' content='text/html; charset=iso-8859-1'>"), latin]));
    expect(await read()).toMatchObject({ html: expect.stringContaining("café") });
    page("<p>café</p>");
    expect(await read()).toMatchObject({ html: "<p>café</p>" });
    page(Buffer.concat([Buffer.from(`${" ".repeat(2_048)}<meta charset="windows-1252">`), latin]));
    expect(await read()).not.toMatchObject({ html: expect.stringContaining("café") });
  });

  // Review 2026-12-28: this header alone took half a second.
  it("a header made of spaces doesn't hold the server up", async () => {
    page("<p>café</p>", { "Content-Type": `text/html; charset=${" ".repeat(15_000)}!` });
    const started = performance.now();
    expect(await read()).toMatchObject({ html: "<p>café</p>" });
    expect(performance.now() - started).toBeLessThan(300);
  });

  it("a charset nobody knows is read as UTF-8", async () => {
    page("<p>café</p>", { "Content-Type": "text/html; charset=klingon" });
    expect(await read()).toMatchObject({ html: "<p>café</p>" });
  });
});

describe("readPage: what is no page", () => {
  it.each([
    [401, "refused"],
    [403, "refused"],
    [429, "refused"],
    [503, "refused"],
    [404, "not_found"],
    [410, "not_found"],
    [500, "not_found"],
    [304, "not_found"],
  ])("a %s is %s", async (status, reason) => {
    page("<p>Sorry</p>", {}, status);
    expect(await read()).toEqual({ ok: false, reason });
  });

  it("reads HTML and XHTML only", async () => {
    page("<p>x</p>", { "Content-Type": "application/xhtml+xml; charset=utf-8" });
    expect(await read()).toMatchObject({ ok: true });
    for (const type of ["application/pdf", "image/png", "application/json", "text/plain"]) {
      page("<p>x</p>", { "Content-Type": type });
      expect(await read()).toEqual({ ok: false, reason: "not_a_page" });
    }
    answer = (_req, res) => void res.end("<p>x</p>");
    expect(await read()).toEqual({ ok: false, reason: "not_a_page" });
  });

  // Review 2026-12-28: an old site's https port that never answered used up http's time too.
  it("a server that never finishes connecting is given up on early, and a slow page is not", async () => {
    const silent = net.createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const url = new URL(`https://127.0.0.1:${(silent.address() as AddressInfo).port}/`);
    const signal = AbortSignal.timeout(5_000);
    expect(await readPage(url, { signal, allow: () => true, connectMs: 50 })).toEqual({ ok: false, reason: "unreachable" });
    expect(signal.aborted).toBe(false);
    silent.close();

    answer = (_req, res) => void setTimeout(() => res.writeHead(200, { "Content-Type": "text/html" }).end("<p>Late</p>"), 200);
    expect(await readPage(new URL(base), { signal, allow, connectMs: 50 })).toMatchObject({ ok: true, html: "<p>Late</p>" });
  });

  it("nobody there is unreachable", async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    expect(await read()).toEqual({ ok: false, reason: "unreachable" });
    server = http.createServer().listen(0);
  });

  it("a connection cut in the middle of the page is unreachable", async () => {
    answer = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": "1000" });
      res.write("<p>Half");
      setTimeout(() => res.destroy(), 20);
    };
    expect(await read()).toEqual({ ok: false, reason: "unreachable" });
  });

  it.each([
    ["never answers", () => {}],
    [
      "stops in the middle of its page",
      (_req: IncomingMessage, res: ServerResponse) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.write("<p>Half");
      },
    ],
  ])("a server that %s ends at the signal", async (_name, slow) => {
    answer = slow;
    const started = performance.now();
    expect(await read("/", AbortSignal.timeout(150))).toEqual({ ok: false, reason: "unreachable" });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("a signal that has already ended opens nothing", async () => {
    page("<p>x</p>");
    expect(await read("/", AbortSignal.abort())).toEqual({ ok: false, reason: "unreachable" });
    expect(asked).toEqual([]);
  });
});
