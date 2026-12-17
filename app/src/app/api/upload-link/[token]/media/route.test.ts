import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  findActiveUploadLinkMock,
  resolveUploadLinkOwnerMock,
  notifyOwnersOfClientUploadMock,
  checkRateLimitMock,
  headMock,
  mediaCreateMock,
  mediaFindFirstMock,
  executeRawMock,
  linkUpdateMock,
  transactionMock,
  afterMock,
} = vi.hoisted(() => ({
  findActiveUploadLinkMock: vi.fn(),
  resolveUploadLinkOwnerMock: vi.fn(),
  notifyOwnersOfClientUploadMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  headMock: vi.fn(),
  mediaCreateMock: vi.fn(),
  mediaFindFirstMock: vi.fn(),
  executeRawMock: vi.fn(),
  linkUpdateMock: vi.fn(),
  transactionMock: vi.fn(),
  afterMock: vi.fn(),
}));

vi.mock("@/server/uploadLink", () => ({
  findActiveUploadLink: findActiveUploadLinkMock,
  resolveUploadLinkOwner: resolveUploadLinkOwnerMock,
  notifyOwnersOfClientUpload: notifyOwnersOfClientUploadMock,
}));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
// The real error classes, so the route's "not found" test is the SDK's own.
vi.mock("@vercel/blob", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@vercel/blob")>()),
  head: headMock,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    mediaItem: { create: mediaCreateMock },
    workspaceUploadLink: { update: linkUpdateMock },
    $transaction: transactionMock,
  },
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: afterMock,
}));

import { Prisma } from "@prisma/client";
import { BlobNotFoundError, BlobServiceNotAvailable } from "@vercel/blob";

import { BLOB_URL_REJECTED_MESSAGE, guardBlobKey } from "@/lib/blobUrl";
import { LOGO_ADDRESS_RESERVED_MESSAGE } from "@/lib/workspaceLogo";
import { MAX_MEDIA_BYTES } from "@/lib/mediaInput";
import { UPLOAD_LINK_DAILY_LIMIT_MESSAGE, UPLOAD_LINK_INACTIVE_MESSAGE } from "@/lib/uploadLink";

import { POST } from "./route";

const TOKEN = "T".repeat(43);
const LINK = { id: "link-1", workspaceId: "ws-1", createdById: "creator-1", workspaceName: "Surf Co" };
const HOST = "https://store1.public.blob.vercel-storage.com";
const HEX = "0123456789abcdef";
const PATHNAME = `ul/link-1/${HEX}-IMG_1.jpg`;
const GOOD_URL = `${HOST}/${PATHNAME}`;
const NOT_THROUGH_LINK = "This file was not sent through this link.";
const CHECK_FAILED = "Could not check the file. Try again.";

function goodBody(overrides: Record<string, unknown> = {}) {
  return { blobUrl: GOOD_URL, filename: "IMG_1.jpg", ...overrides };
}

function mediaRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost/api/upload-link/${TOKEN}/media`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.9", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function call(request: Request, token = TOKEN) {
  return POST(request, { params: Promise.resolve({ token }) });
}

/**
 * A tiny MediaItem table for the transaction: findFirst matches live rows of the
 * workspace by address, create adds one. Transactions run one at a time, as the
 * advisory lock makes them for one address.
 */
type Row = { workspaceId: string; storageLocation: string; deletedAt: Date | null };
let rows: Row[] = [];
let txQueue: Promise<unknown> = Promise.resolve();

/** The data the route wrote to the new MediaItem. */
function createdData(): Record<string, unknown> {
  return mediaCreateMock.mock.calls[0][0].data;
}

/** The routes each checkRateLimit call counted against, in order. */
function countedRoutes(): string[] {
  return checkRateLimitMock.mock.calls.map(([options]) => options.route as string);
}

function headResult(overrides: Record<string, unknown> = {}) {
  return {
    size: 4321,
    contentType: "image/jpeg",
    pathname: PATHNAME,
    url: GOOD_URL,
    uploadedAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  for (const mock of [
    findActiveUploadLinkMock,
    resolveUploadLinkOwnerMock,
    notifyOwnersOfClientUploadMock,
    checkRateLimitMock,
    headMock,
    mediaCreateMock,
    mediaFindFirstMock,
    executeRawMock,
    linkUpdateMock,
    transactionMock,
    afterMock,
  ]) {
    mock.mockReset();
  }
  rows = [];
  txQueue = Promise.resolve();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  // ownBlobStoreId() reads the store id from the token: here "store1".
  process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_store1_secretpart";
  delete process.env.BLOB_STORE_ID;

  findActiveUploadLinkMock.mockResolvedValue(LINK);
  resolveUploadLinkOwnerMock.mockResolvedValue("creator-1");
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  headMock.mockResolvedValue(headResult());
  mediaFindFirstMock.mockImplementation(
    async ({ where }: { where: { workspaceId: string; storageLocation: string; deletedAt: null } }) =>
      rows.find(
        (row) =>
          row.workspaceId === where.workspaceId &&
          row.storageLocation === where.storageLocation &&
          row.deletedAt === null,
      ) ?? null,
  );
  mediaCreateMock.mockImplementation(async ({ data }: { data: Row }) => {
    rows.push({ ...data, deletedAt: null });
    return { id: `media-${rows.length}` };
  });
  linkUpdateMock.mockResolvedValue({ id: "link-1" });
  transactionMock.mockImplementation((callback: (tx: unknown) => Promise<unknown>) => {
    const run = txQueue.then(() =>
      callback({
        $executeRaw: executeRawMock,
        mediaItem: { findFirst: mediaFindFirstMock, create: mediaCreateMock },
        workspaceUploadLink: { update: linkUpdateMock },
      }),
    );
    txQueue = run.catch(() => undefined);
    return run;
  });
  notifyOwnersOfClientUploadMock.mockResolvedValue(undefined);
});

describe("an inactive link", () => {
  it("answers unknown and revoked with the same 404, and writes nothing", async () => {
    findActiveUploadLinkMock.mockResolvedValue(null);

    const unknown = await call(mediaRequest(goodBody()), "unknown");
    const revoked = await call(mediaRequest(goodBody()));

    expect(unknown.status).toBe(404);
    expect(revoked.status).toBe(404);
    const body = await unknown.json();
    expect(body).toEqual({ error: UPLOAD_LINK_INACTIVE_MESSAGE });
    expect(await revoked.json()).toEqual(body);
    expect(headMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
  });
});

describe("the request body", () => {
  it("needs JSON, and a refused body counts against no limit", async () => {
    const wrongType = await call(mediaRequest(goodBody(), { "Content-Type": "text/plain" }));
    expect(wrongType.status).toBe(400);
    expect((await call(mediaRequest("{"))).status).toBe(400);
    expect((await call(mediaRequest("[1]"))).status).toBe(400);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("needs a blob URL on an allowed host, in its canonical form, without counting", async () => {
    for (const blobUrl of [
      undefined,
      "",
      42,
      "https://evil.example/ul/link-1/a.jpg",
      `${GOOD_URL}?x=1`,
      `${HOST}/ul/link-1/${"a".repeat(2100)}.jpg`,
    ]) {
      const response = await call(mediaRequest(goodBody({ blobUrl })));
      expect(response.status, String(blobUrl).slice(0, 60)).toBe(400);
    }
    const rejected = await call(mediaRequest(goodBody({ blobUrl: "https://evil.example/ul/link-1/a.jpg" })));
    await expect(rejected.json()).resolves.toEqual({ error: BLOB_URL_REJECTED_MESSAGE });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(headMock).not.toHaveBeenCalled();
  });

  it("refuses a workspace logo's address with the plain logo sentence, before anything else", async () => {
    const response = await call(
      mediaRequest(goodBody({ blobUrl: `${HOST}/logos/0123456789abcdef0123456789abcdef.png` })),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: LOGO_ADDRESS_RESERVED_MESSAGE });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(headMock).not.toHaveBeenCalled();
  });

  it("refuses an address not in the upload route's shape, or not on the app's store, without counting", async () => {
    for (const blobUrl of [
      `${HOST}/1700000000-abc-IMG_1.jpg`,
      `${HOST}/ul/link-1/abc-IMG_1.jpg`,
      `${HOST}/ul/link-1/${HEX.toUpperCase()}-IMG_1.jpg`,
      `${HOST}/ul/link-1/${HEX}-..%2Fx.jpg`,
      `http://localhost:9366/ul/link-1/${HEX}-IMG_1.jpg`,
      `https://store2.public.blob.vercel-storage.com/ul/link-1/${HEX}-IMG_1.jpg`,
    ]) {
      const response = await call(mediaRequest(goodBody({ blobUrl })));
      expect(response.status, blobUrl).toBe(400);
    }
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(headMock).not.toHaveBeenCalled();
  });

  it("refuses everything when the app's store is not known", async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    const response = await call(mediaRequest(goodBody()));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: NOT_THROUGH_LINK });
  });

  it("refuses a file under another link's prefix, counting the IP but not the link's day", async () => {
    for (const blobUrl of [
      `${HOST}/ul/link-2/${HEX}-IMG_1.jpg`,
      `${HOST}/ul/link-1x/${HEX}-IMG_1.jpg`,
    ]) {
      const response = await call(mediaRequest(goodBody({ blobUrl })));
      expect(response.status, blobUrl).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: NOT_THROUGH_LINK });
    }
    expect(countedRoutes()).toEqual(["upload-link/media", "upload-link/media"]);
    expect(headMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
  });

  // R77-L item 2: new files are stored as <16 hex>-file.<ext>; files stored
  // before that keep their old address, which ends in the client's file name.
  it("registers a new-shape address and an old-shape one, each stored as sent", async () => {
    const shapes = [`ul/link-1/${HEX}-file.mov`, `ul/link-1/fedcba9876543210-Maria_Lopez_beach.jpg`];
    for (const pathname of shapes) {
      headMock.mockResolvedValueOnce(headResult({ pathname, url: `${HOST}/${pathname}` }));
      const response = await call(mediaRequest(goodBody({ blobUrl: `${HOST}/${pathname}` })));
      expect(response.status, pathname).toBe(201);
    }
    expect(rows.map((row) => row.storageLocation)).toEqual(shapes.map((pathname) => `${HOST}/${pathname}`));
  });

  it("ignores the client's type and size: what storage reports is written", async () => {
    await call(
      mediaRequest(goodBody({ mimeType: `image/${"x".repeat(4_000_000)}`, sizeBytes: 1 })),
    );
    expect(createdData()).toMatchObject({ mimeType: "image/jpeg", sizeBytes: 4321 });
  });

  it("caps an over-long file name and falls back to 'upload'", async () => {
    await call(mediaRequest(goodBody({ filename: "f".repeat(400) })));
    expect((createdData().originalFilename as string).length).toBe(255);

    // Each call is a new file as far as the library knows.
    mediaCreateMock.mockClear();
    rows = [];
    await call(mediaRequest(goodBody({ filename: "  " })));
    expect(createdData().originalFilename).toBe("upload");

    // Each call is a new file as far as the library knows.
    mediaCreateMock.mockClear();
    rows = [];
    await call(mediaRequest(goodBody({ filename: { a: 1 } })));
    expect(createdData().originalFilename).toBe("upload");
  });

  // R67: a client's file name is cut in whole graphemes, never half an emoji.
  it("keeps an emoji at the 255th place of the file name whole", async () => {
    await call(mediaRequest(goodBody({ filename: `${"f".repeat(254)}🌊.jpg` })));
    expect(createdData().originalFilename).toBe(`${"f".repeat(254)}🌊`);
  });
});

describe("checking the file in storage", () => {
  it("looks up the canonical address, after the limits", async () => {
    await call(mediaRequest(goodBody()));

    expect(headMock).toHaveBeenCalledWith(GOOD_URL);
    expect(checkRateLimitMock.mock.invocationCallOrder[1]).toBeLessThan(
      headMock.mock.invocationCallOrder[0],
    );
  });

  it("refuses a file storage does not have", async () => {
    headMock.mockRejectedValue(new BlobNotFoundError());

    const response = await call(mediaRequest(goodBody()));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: NOT_THROUGH_LINK });
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("answers 503 and writes nothing when storage cannot be asked", async () => {
    for (const error of [new BlobServiceNotAvailable(), new TypeError("fetch failed")]) {
      headMock.mockRejectedValueOnce(error);
      const response = await call(mediaRequest(goodBody()));
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: CHECK_FAILED });
    }
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("refuses when storage's own pathname is not this link's shape", async () => {
    for (const pathname of [`ul/link-2/${HEX}-IMG_1.jpg`, "IMG_1.jpg", `/${PATHNAME}`]) {
      headMock.mockResolvedValueOnce(headResult({ pathname }));
      const response = await call(mediaRequest(goodBody()));
      expect(response.status, pathname).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: NOT_THROUGH_LINK });
    }
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("refuses a stored type that is not on the allowed list", async () => {
    for (const contentType of ["text/html", "image/svg+xml", "application/pdf", "", "image/heic"]) {
      headMock.mockResolvedValueOnce(headResult({ contentType }));
      expect((await call(mediaRequest(goodBody()))).status, contentType).toBe(400);
    }
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("refuses a stored size of 0 or over the limit, and takes the limit itself", async () => {
    for (const size of [0, MAX_MEDIA_BYTES + 1, Number.NaN]) {
      headMock.mockResolvedValueOnce(headResult({ size }));
      expect((await call(mediaRequest(goodBody()))).status, String(size)).toBe(400);
    }
    expect(transactionMock).not.toHaveBeenCalled();

    headMock.mockResolvedValueOnce(headResult({ size: MAX_MEDIA_BYTES, contentType: "video/mp4" }));
    expect((await call(mediaRequest(goodBody()))).status).toBe(201);
    expect(createdData()).toMatchObject({ sizeBytes: MAX_MEDIA_BYTES, mimeType: "video/mp4" });
  });
});

describe("the row", () => {
  it("goes to the link's workspace, with the resolved owner and the link's metadata", async () => {
    const response = await call(
      mediaRequest(goodBody({ senderName: "  Ana  ", note: "  For Friday  " })),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(resolveUploadLinkOwnerMock).toHaveBeenCalledWith(LINK);
    expect(createdData()).toEqual({
      workspaceId: "ws-1",
      userId: "creator-1",
      storageLocation: GOOD_URL,
      originalFilename: "IMG_1.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 4321,
      baseCaption: "",
      metadata: { source: "upload_link", linkId: "link-1", senderName: "Ana", note: "For Friday" },
    });
  });

  it("is owned by another owner when the creator is no longer one", async () => {
    resolveUploadLinkOwnerMock.mockResolvedValue("longest-owner");
    await call(mediaRequest(goodBody()));
    expect(createdData().userId).toBe("longest-owner");
  });

  it("is refused with the 'not active' sentence when the workspace has no owner", async () => {
    resolveUploadLinkOwnerMock.mockResolvedValue(null);

    const response = await call(mediaRequest(goodBody()));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: UPLOAD_LINK_INACTIVE_MESSAGE });
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("leaves out a name and a note that were not given", async () => {
    await call(mediaRequest(goodBody({ senderName: "   ", note: 12 })));
    expect(createdData().metadata).toEqual({ source: "upload_link", linkId: "link-1" });
  });

  it("caps the name and the note at 200 characters, and puts the name on one line", async () => {
    await call(mediaRequest(goodBody({ senderName: `Ana\n${"n".repeat(300)}`, note: "x".repeat(500) })));
    const metadata = createdData().metadata as { senderName: string; note: string };
    expect(metadata.senderName).toBe(`Ana ${"n".repeat(196)}`);
    expect(metadata.note).toBe("x".repeat(200));
  });

  it("lets nothing in the request choose the workspace, the owner, the link or the caption", async () => {
    await call(
      mediaRequest(
        goodBody({
          workspaceId: "ws-evil",
          userId: "user-evil",
          linkId: "link-2",
          baseCaption: "spam",
          metadata: { source: "other" },
          storageLocation: "https://evil.example/x.jpg",
        }),
      ),
    );

    expect(createdData()).toMatchObject({
      workspaceId: "ws-1",
      userId: "creator-1",
      baseCaption: "",
      storageLocation: GOOD_URL,
      metadata: { source: "upload_link", linkId: "link-1" },
    });
  });

  it("marks the link used and counts the file, in the same transaction", async () => {
    await call(mediaRequest(goodBody()));

    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(linkUpdateMock).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { lastUsedAt: expect.any(Date), uploadCount: { increment: 1 } },
    });
    expect(mediaCreateMock.mock.invocationCallOrder[0]).toBeLessThan(
      linkUpdateMock.mock.invocationCallOrder[0],
    );
  });
});

describe("registering the same file again", () => {
  it("locks the file's key, as the delete guard does, then looks for a live row in the workspace", async () => {
    await call(mediaRequest(goodBody()));

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    const sql = (executeRawMock.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(sql).toContain("pg_advisory_xact_lock(hashtext(");
    expect(executeRawMock.mock.calls[0][1]).toBe(guardBlobKey(GOOD_URL));
    expect(mediaFindFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: "ws-1", storageLocation: GOOD_URL, deletedAt: null },
      }),
    );
    expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(
      mediaFindFirstMock.mock.invocationCallOrder[0],
    );
    expect(mediaFindFirstMock.mock.invocationCallOrder[0]).toBeLessThan(
      mediaCreateMock.mock.invocationCallOrder[0],
    );
  });

  it("answers the same success the second time and writes nothing: no row, no count, no email", async () => {
    const first = await call(mediaRequest(goodBody()));
    const second = await call(mediaRequest(goodBody()));

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.json());
    expect(rows).toHaveLength(1);
    expect(mediaCreateMock).toHaveBeenCalledTimes(1);
    expect(linkUpdateMock).toHaveBeenCalledTimes(1);
    expect(afterMock).toHaveBeenCalledTimes(1);
  });

  it("checks after storage has confirmed the file", async () => {
    await call(mediaRequest(goodBody()));
    expect(headMock.mock.invocationCallOrder[0]).toBeLessThan(
      transactionMock.mock.invocationCallOrder[0],
    );
  });

  it("leaves one row when two registrations of one file arrive together", async () => {
    const responses = await Promise.all([call(mediaRequest(goodBody())), call(mediaRequest(goodBody()))]);

    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    expect(rows).toHaveLength(1);
    expect(linkUpdateMock).toHaveBeenCalledTimes(1);
  });

  it("gives two rows for two different files", async () => {
    const other = `${HOST}/ul/link-1/fedcba9876543210-IMG_2.jpg`;
    await call(mediaRequest(goodBody()));
    headMock.mockResolvedValueOnce(headResult({ pathname: "ul/link-1/fedcba9876543210-IMG_2.jpg", url: other }));
    await call(mediaRequest(goodBody({ blobUrl: other })));

    expect(rows.map((row) => row.storageLocation)).toEqual([GOOD_URL, other]);
    expect(linkUpdateMock).toHaveBeenCalledTimes(2);
  });

  it("registers a file again when its earlier row was deleted", async () => {
    rows.push({ workspaceId: "ws-1", storageLocation: GOOD_URL, deletedAt: new Date() });

    const response = await call(mediaRequest(goodBody()));

    expect(response.status).toBe(201);
    expect(rows.filter((row) => row.deletedAt === null)).toHaveLength(1);
    expect(mediaCreateMock).toHaveBeenCalledTimes(1);
  });
});

describe("limits", () => {
  it("accepts 80 photos in an hour from one network", async () => {
    const counts = new Map<string, number>();
    checkRateLimitMock.mockImplementation(
      async ({ userId, route, limit }: { userId: string; route: string; limit: number }) => {
        const key = `${userId}:${route}`;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return count > limit ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true };
      },
    );
    headMock.mockImplementation(async (url: string) =>
      headResult({ url, pathname: url.slice(HOST.length + 1) }),
    );
    for (let i = 0; i < 80; i += 1) {
      const response = await call(mediaRequest(goodBody({ blobUrl: `${HOST}/ul/link-1/${HEX}-IMG_${i}.jpg` })));
      expect(response.status, `photo ${i + 1}`).toBe(201);
    }
  });

  it("allows 300 registrations an hour per IP, failing closed, before the lookup", async () => {
    await call(mediaRequest(goodBody()));
    expect(checkRateLimitMock).toHaveBeenNthCalledWith(1, {
      userId: "ip:203.0.113.9",
      route: "upload-link/media",
      limit: 300,
      windowMs: 60 * 60 * 1000,
      failClosed: true,
    });

    checkRateLimitMock.mockReset();
    checkRateLimitMock.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 99 });
    findActiveUploadLinkMock.mockClear();
    headMock.mockClear();
    transactionMock.mockClear();
    const response = await call(mediaRequest(goodBody()));
    expect(response.status).toBe(429);
    expect(findActiveUploadLinkMock).not.toHaveBeenCalled();
    expect(headMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it("allows 200 files a day per link, failing closed, with the sentence, before storage is asked", async () => {
    await call(mediaRequest(goodBody()));
    expect(checkRateLimitMock).toHaveBeenNthCalledWith(2, {
      userId: "upload-link:link-1",
      route: "upload-link/media-day",
      limit: 200,
      windowMs: 24 * 60 * 60 * 1000,
      failClosed: true,
    });

    checkRateLimitMock.mockReset();
    checkRateLimitMock
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 3600 });
    headMock.mockClear();
    transactionMock.mockClear();
    const response = await call(mediaRequest(goodBody()));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({ error: UPLOAD_LINK_DAILY_LIMIT_MESSAGE });
    expect(headMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
  });
});

describe("the owners' email", () => {
  it("runs after the response, with the link's workspace and the sender's name", async () => {
    const response = await call(mediaRequest(goodBody({ senderName: "Ana" })));

    expect(response.status).toBe(201);
    expect(notifyOwnersOfClientUploadMock).not.toHaveBeenCalled();
    expect(afterMock).toHaveBeenCalledTimes(1);

    await afterMock.mock.calls[0][0]();
    expect(notifyOwnersOfClientUploadMock).toHaveBeenCalledWith({
      linkId: "link-1",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      senderName: "Ana",
      now: expect.any(Date),
    });
  });

  it("does not fail the response when sending fails", async () => {
    notifyOwnersOfClientUploadMock.mockRejectedValue(new Error("resend down"));

    const response = await call(mediaRequest(goodBody()));

    expect(response.status).toBe(201);
    await expect(afterMock.mock.calls[0][0]()).resolves.toBeUndefined();
  });

  it("is not scheduled when nothing was written", async () => {
    transactionMock.mockRejectedValue(new Error("db down"));
    const response = await call(mediaRequest(goodBody()));
    expect(response.status).toBe(500);
    expect(afterMock).not.toHaveBeenCalled();
  });
});

describe("a video's still frames sent with the registration", () => {
  const FRAME = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8U";
  const VIDEO_PATHNAME = `ul/link-1/${HEX}-clip.mp4`;
  const VIDEO_URL = `${HOST}/${VIDEO_PATHNAME}`;

  function videoBody(overrides: Record<string, unknown> = {}) {
    return { blobUrl: VIDEO_URL, filename: "clip.mp4", ...overrides };
  }

  beforeEach(() => {
    headMock.mockResolvedValue(
      headResult({ contentType: "video/mp4", pathname: VIDEO_PATHNAME, url: VIDEO_URL }),
    );
  });

  it("creates the frames row together with the file", async () => {
    const response = await call(mediaRequest(videoBody({ videoFrames: [FRAME], durationSec: 8.5 })));
    expect(response.status).toBe(201);
    expect(createdData().videoFrames).toEqual({
      create: { workspaceId: "ws-1", frames: [FRAME], durationSec: 8.5, captureFailedAt: null },
    });
  });

  it("records a failed capture", async () => {
    await call(mediaRequest(videoBody({ frameCaptureFailed: true })));
    const created = (createdData().videoFrames as { create: Record<string, unknown> }).create;
    expect(created.captureFailedAt).toBeInstanceOf(Date);
    expect(created.frames).toBe(Prisma.DbNull);
  });

  it("creates no frames row for a photo", async () => {
    headMock.mockResolvedValue(headResult());
    const response = await call(mediaRequest(goodBody({ videoFrames: [FRAME], durationSec: 8 })));
    expect(response.status).toBe(201);
    expect(createdData()).not.toHaveProperty("videoFrames");
  });

  it("still registers the file when the frames are invalid", async () => {
    const response = await call(mediaRequest(videoBody({ videoFrames: ["https://example.com/a.jpg"], durationSec: 8 })));
    expect(response.status).toBe(201);
    expect(createdData()).not.toHaveProperty("videoFrames");
  });

  it("keeps good frames when only the length is invalid", async () => {
    await call(mediaRequest(videoBody({ videoFrames: [FRAME], durationSec: "long" })));
    expect(createdData().videoFrames).toMatchObject({ create: { frames: [FRAME], durationSec: null } });
  });
});
