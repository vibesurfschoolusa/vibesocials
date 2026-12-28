import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import type { Readable, Transform } from "node:stream";
import zlib from "node:zlib";

import { isOpenablePublicUrl } from "@/lib/websiteAddress";

import { publicLookup } from "./publicAddress";

/**
 * One page of a website a person named, as a visitor without an account sees
 * it. node:http rather than fetch, because the connection must go through
 * publicLookup, and every redirect is judged here before it is opened.
 */

const REDIRECTS_MAX = 5;
/** Of the decoded page: a small compressed answer can unpack to gigabytes. */
export const PAGE_MAX_BYTES = 3 * 1024 * 1024;
const META_CHARSET_BYTES = 2_048;
/** For the connection alone: an old site's https port may never answer, and http is tried after it. */
const CONNECT_MS = 5_000;
const CONTENT_TYPE_MAX_LENGTH = 200;

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; VibeSocials/1.0; +https://vibesocials.wtf/help)",
  Accept: "text/html",
  "Accept-Encoding": "gzip, deflate, br",
};

export type PageRead =
  | { ok: true; /** After redirects. */ url: URL; html: string }
  | { ok: false; reason: "unreachable" | "refused" | "not_found" | "not_a_page" };

export interface ReadPageOptions {
  signal: AbortSignal;
  /**
   * For tests only, so they can read a server on 127.0.0.1. Nothing else may
   * pass it: the default is the rule that keeps the server out of its own network.
   */
  allow?: (url: URL) => boolean;
  /** For tests only. */
  connectMs?: number;
}

const UNREACHABLE = { ok: false, reason: "unreachable" } as const;
const REFUSED_STATUSES = new Set([401, 403, 429, 503]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function readPage(
  start: URL,
  { signal, allow = isOpenablePublicUrl, connectMs = CONNECT_MS }: ReadPageOptions,
): Promise<PageRead> {
  let url = start;
  for (let redirects = 0; redirects <= REDIRECTS_MAX; redirects += 1) {
    if (!allow(url)) return UNREACHABLE;
    const answer = await ask(url, signal, connectMs);
    if (!("location" in answer)) return answer;
    if (!URL.canParse(answer.location, url)) return UNREACHABLE;
    url = new URL(answer.location, url);
  }
  return UNREACHABLE;
}

function ask(url: URL, signal: AbortSignal, connectMs: number): Promise<PageRead | { location: string }> {
  if (signal.aborted) return Promise.resolve(UNREACHABLE);
  const secure = url.protocol === "https:";
  return new Promise((resolve) => {
    const request = (secure ? https : http).request(url, {
      agent: false,
      headers: HEADERS,
      lookup: publicLookup,
      rejectUnauthorized: true,
      signal,
    });
    const finish = (result: PageRead | { location: string }) => {
      clearTimeout(connecting);
      signal.removeEventListener("abort", stop);
      resolve(result);
      // Closes the connection too: the rest of the page is not wanted.
      request.destroy();
    };
    const stop = () => finish(UNREACHABLE);
    const connecting = setTimeout(stop, connectMs);
    request.on("socket", (socket) => socket.once(secure ? "secureConnect" : "connect", () => clearTimeout(connecting)));
    signal.addEventListener("abort", stop);
    request.on("error", stop);
    request.on("response", (response) => {
      response.on("error", stop);
      const status = response.statusCode ?? 0;
      const { location } = response.headers;
      if (REDIRECT_STATUSES.has(status) && location) return finish({ location });
      if (REFUSED_STATUSES.has(status)) return finish({ ok: false, reason: "refused" });
      if (status < 200 || status > 299) return finish({ ok: false, reason: "not_found" });
      const contentType = (response.headers["content-type"] ?? "").slice(0, CONTENT_TYPE_MAX_LENGTH);
      if (!/^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(contentType)) {
        return finish({ ok: false, reason: "not_a_page" });
      }
      readBody(response).then(
        (body) => finish(body ? { ok: true, url, html: decodeText(body, contentType) } : { ok: false, reason: "not_a_page" }),
        stop,
      );
    });
    request.end();
  });
}

/** The decoded body up to PAGE_MAX_BYTES; null for an encoding nothing here reads. Rejects when it breaks off. */
async function readBody(response: IncomingMessage): Promise<Buffer | null> {
  const encoding = (response.headers["content-encoding"] ?? "").trim().toLowerCase();
  let body: Readable = response;
  if (encoding && encoding !== "identity") {
    const decoder = await decoderFor(encoding, response);
    if (!decoder) return null;
    // pipe holds the network back while the decoder's output waits, so what is unpacked stays small.
    response.on("error", (error) => decoder.destroy(error));
    body = response.pipe(decoder);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= PAGE_MAX_BYTES) break;
  }
  return Buffer.concat(chunks).subarray(0, PAGE_MAX_BYTES);
}

/** Many servers leave out a compressed body's last bytes; browsers show the page all the same, and so do these flushes. */
async function decoderFor(encoding: string, response: IncomingMessage): Promise<Transform | null> {
  const flush = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
  if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip(flush);
  if (encoding === "br") return zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
  if (encoding !== "deflate") return null;
  // "deflate" is sent with and without zlib's header, which its first byte shows.
  const first = await firstByte(response);
  return (first & 0x0f) === 8 ? zlib.createInflate(flush) : zlib.createInflateRaw(flush);
}

/** The body's first byte, put back for the reader; 0 for an empty body. */
async function firstByte(response: IncomingMessage): Promise<number> {
  if (response.readableLength === 0 && !response.readableEnded) {
    await new Promise<void>((resolve, reject) => {
      response.once("readable", resolve);
      response.once("error", reject);
    });
  }
  const chunk = response.read() as Buffer | null;
  if (!chunk) return 0;
  response.unshift(chunk);
  return chunk[0];
}

/** The charset from the header, else from a <meta> near the top, else UTF-8. */
function decodeText(body: Buffer, contentType: string): string {
  const top = body.subarray(0, META_CHARSET_BYTES).toString("latin1");
  const named = /charset\s*=\s*["']?\s*([\w:.-]+)/i.exec(contentType) ?? /<meta\s[^>]*?charset\s*=\s*["']?\s*([\w:.-]+)/i.exec(top);
  try {
    return new TextDecoder(named?.[1] ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}
