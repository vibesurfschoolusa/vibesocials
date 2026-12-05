import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  findActiveUploadLinkMock,
  checkRateLimitMock,
  handleUploadMock,
  checkStorageLimitMock,
  consumeBytesMock,
  releaseMock,
  linkTakesFilesMock,
  ceilingRefusalMock,
} =
  vi.hoisted(() => ({
    ceilingRefusalMock: vi.fn(),
    linkTakesFilesMock: vi.fn(),
    findActiveUploadLinkMock: vi.fn(),
    checkRateLimitMock: vi.fn(),
    handleUploadMock: vi.fn(),
    checkStorageLimitMock: vi.fn(),
    consumeBytesMock: vi.fn(),
    releaseMock: vi.fn(),
  }));

vi.mock("@/server/uploadLink", () => ({ findActiveUploadLink: findActiveUploadLinkMock }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@vercel/blob/client", () => ({ handleUpload: handleUploadMock }));
vi.mock("@/server/usage/workspaceUsage", () => ({ checkStorageLimit: checkStorageLimitMock }));
// R86-A: the workspace's unconfirmed-owner rule has its own suite (uploadBudget.test.ts).
vi.mock("@/app/api/upload/uploadBudget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/upload/uploadBudget")>()),
  linkTakesFiles: linkTakesFilesMock,
}));
// R105-B: the service's storage ceiling has its own suite (storageCeiling.test.ts); its sentences are real.
vi.mock("@/server/usage/storageCeiling", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/usage/storageCeiling")>()),
  serviceStorageRefusal: ceilingRefusalMock,
}));
vi.mock("./linkBytes", () => ({
  consumeUploadLinkDayBytes: consumeBytesMock,
  releaseUploadLinkReservation: releaseMock,
}));

import { LIMIT_UNCHECKED_MESSAGE } from "@/lib/limitUnchecked";
import { MAX_MEDIA_BYTES } from "@/lib/mediaInput";
import { UNKNOWN_TYPE_MESSAGE } from "@/lib/prepareUploadFile";
import {
  UPLOAD_LINK_BYTES_LIMIT_MESSAGE,
  UPLOAD_LINK_DAILY_LIMIT_MESSAGE,
  UPLOAD_LINK_INACTIVE_MESSAGE,
  UPLOAD_LINK_STORAGE_FULL_MESSAGE,
} from "@/lib/uploadLink";

import { sendClientFile, uploadLimitText } from "@/app/u/[token]/send-file";

import { logger } from "@/lib/logger";
import { SERVICE_STORAGE_FULL_CODE, SERVICE_STORAGE_FULL_LINK_MESSAGE } from "@/server/usage/storageCeiling";

import { POST } from "./route";

const TOKEN = "T".repeat(43);
const LINK = { id: "link-1", workspaceId: "ws-1", createdById: "owner-1", workspaceName: "Surf Co" };

function tokenRequest(
  overrides: {
    pathname?: string;
    contentType?: unknown;
    size?: unknown;
    type?: string;
    ip?: string;
    body?: unknown;
  } = {},
): Request {
  const body =
    overrides.body ??
    {
      type: overrides.type ?? "blob.generate-client-token",
      payload: {
        pathname: overrides.pathname ?? "IMG_1.jpg",
        clientPayload: JSON.stringify({
          contentType: overrides.contentType ?? "image/jpeg",
          size: "size" in overrides ? overrides.size : 4_000_000,
        }),
        multipart: false,
      },
    };
  return new Request(`http://localhost/api/upload-link/${TOKEN}/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": overrides.ip ?? "203.0.113.9, 10.0.0.1",
    },
    body: JSON.stringify(body),
  });
}

function call(request: Request, token = TOKEN) {
  return POST(request, { params: Promise.resolve({ token }) });
}

type BeforeGenerate = (pathname: string, clientPayload: string | null, multipart: boolean) => Promise<unknown>;

beforeEach(() => {
  findActiveUploadLinkMock.mockReset();
  checkRateLimitMock.mockReset();
  handleUploadMock.mockReset();
  checkStorageLimitMock.mockReset();
  consumeBytesMock.mockReset();
  consumeBytesMock.mockResolvedValue({ allowed: true });
  releaseMock.mockReset();
  releaseMock.mockResolvedValue(undefined);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  findActiveUploadLinkMock.mockResolvedValue(LINK);
  linkTakesFilesMock.mockReset();
  linkTakesFilesMock.mockResolvedValue(true);
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  checkStorageLimitMock.mockResolvedValue(null);
  ceilingRefusalMock.mockReset();
  ceilingRefusalMock.mockResolvedValue(null);
  handleUploadMock.mockImplementation(
    async ({ body, onBeforeGenerateToken }: { body: { payload: { pathname: string } }; onBeforeGenerateToken: BeforeGenerate }) => {
      await onBeforeGenerateToken(body.payload.pathname, null, false);
      return { type: "blob.generate-client-token", clientToken: "client-tok" };
    },
  );
});

describe("an inactive link", () => {
  it("answers unknown and revoked with the same 404, and issues nothing", async () => {
    findActiveUploadLinkMock.mockResolvedValue(null);

    const unknown = await call(tokenRequest(), "unknown");
    const revoked = await call(tokenRequest());

    expect(unknown.status).toBe(404);
    expect(revoked.status).toBe(404);
    const unknownBody = await unknown.json();
    expect(unknownBody).toEqual({ error: UPLOAD_LINK_INACTIVE_MESSAGE });
    expect(await revoked.json()).toEqual(unknownBody);
    expect(handleUploadMock).not.toHaveBeenCalled();
  });
});

describe("issuing a token", () => {
  it("signs a path under ul/<link id>/ whatever path the browser asked for", async () => {
    const response = await call(tokenRequest({ pathname: "../ul/link-2/evil.jpg" }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.clientToken).toBe("client-tok");
    expect(body.pathname).toMatch(/^ul\/link-1\/[0-9a-f]{16}-file\.jpg$/);

    const passed = handleUploadMock.mock.calls[0][0].body.payload.pathname;
    expect(passed).toBe(body.pathname);
  });

  // R77-L item 2: a deleted file's row keeps its address, so no part of the
  // client's file name goes into it; the extension comes from the allowed type.
  it("puts no part of the client's file name into the address", async () => {
    const names = [
      "Maria Lopez passport.jpg",
      "../ul/link-2/Maria/Lopez/passport.jpg",
      "C:\Users\Maria\Lopez.passport.2026.jpg",
      "Marïa Lópéz 写真 📸.jpg",
      `Maria${"Lopez".repeat(49)}.jpg`,
    ];
    expect(names[4]).toHaveLength(254);
    for (const pathname of names) {
      handleUploadMock.mockClear();
      const body = await (await call(tokenRequest({ pathname }))).json();
      expect(body.pathname, pathname).toMatch(/^ul\/link-1\/[0-9a-f]{16}-file\.jpg$/);
      expect(body.pathname).not.toMatch(/Maria|Mar|Lopez|L.p.z|passport|2026|写真/i);
    }
  });

  it("takes the extension from the type, never from the name", async () => {
    const body = await (await call(tokenRequest({ pathname: "clip.php", contentType: "video/quicktime" }))).json();
    expect(body.pathname).toMatch(/^ul\/link-1\/[0-9a-f]{16}-file\.mov$/);
  });

  it("allows only the file's own type, from the shared list, and no more than the size it asked for", async () => {
    await call(tokenRequest({ contentType: "video/quicktime", pathname: "clip.MOV", size: 300_000_000 }));

    const { onBeforeGenerateToken } = handleUploadMock.mock.calls[0][0] as { onBeforeGenerateToken: BeforeGenerate };
    const options = await onBeforeGenerateToken("ul/link-1/abc-clip.MOV", null, false);
    expect(options).toMatchObject({
      allowedContentTypes: ["video/quicktime"],
      maximumSizeInBytes: 300_000_000,
      addRandomSuffix: false,
      allowOverwrite: false,
    });
    expect(options).not.toHaveProperty("callbackUrl");
  });

  it("refuses to sign any path outside the prefix", async () => {
    await call(tokenRequest());
    const { onBeforeGenerateToken } = handleUploadMock.mock.calls[0][0] as { onBeforeGenerateToken: BeforeGenerate };
    await expect(onBeforeGenerateToken("ul/link-2/x.jpg", null, false)).rejects.toThrow();
    await expect(onBeforeGenerateToken("x.jpg", null, false)).rejects.toThrow();
  });

  it("refuses a type that is not on the list, before counting or signing", async () => {
    for (const contentType of ["image/heic", "application/pdf", "text/html", 5, undefined]) {
      handleUploadMock.mockClear();
      const response = await call(
        tokenRequest({ body: {
          type: "blob.generate-client-token",
          payload: { pathname: "a.jpg", clientPayload: JSON.stringify({ contentType }), multipart: false },
        } }),
      );
      expect(response.status, String(contentType)).toBe(400);
      expect(handleUploadMock).not.toHaveBeenCalled();
    }
    // Only the IP limit ran: the per-link day count was not spent.
    expect(checkRateLimitMock.mock.calls.every(([opts]) => opts.route === "upload-link/upload")).toBe(true);
  });

  // R45 client-journey L1.
  it("signs a file with no type for the type its name tells", async () => {
    const response = await call(tokenRequest({ contentType: "", pathname: "IMG_0042.MP4" }));
    expect(response.status).toBe(200);
    const { onBeforeGenerateToken } = handleUploadMock.mock.calls[0][0] as { onBeforeGenerateToken: BeforeGenerate };
    const options = await onBeforeGenerateToken("ul/link-1/abc-IMG_0042.MP4", null, false);
    expect(options).toMatchObject({ allowedContentTypes: ["video/mp4"] });
  });

  it("refuses a file whose type can't be told with the plain sentence, before counting", async () => {
    for (const contentType of ["", undefined]) {
      const response = await call(tokenRequest({ body: {
        type: "blob.generate-client-token",
        payload: { pathname: "IMG_0042", clientPayload: JSON.stringify({ contentType }), multipart: false },
      } }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: UNKNOWN_TYPE_MESSAGE });
    }
    expect(handleUploadMock).not.toHaveBeenCalled();
    expect(checkRateLimitMock.mock.calls.every(([opts]) => opts.route === "upload-link/upload")).toBe(true);
  });

  it("refuses any other event type, including the upload-completed callback", async () => {
    const response = await call(tokenRequest({ type: "blob.upload-completed" }));
    expect(response.status).toBe(400);
    expect(handleUploadMock).not.toHaveBeenCalled();
  });

  it("refuses a body that is not JSON", async () => {
    const request = new Request(`http://localhost/api/upload-link/${TOKEN}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect((await call(request)).status).toBe(400);
  });

  it("refuses when the workspace's storage is full, with the sentence", async () => {
    checkStorageLimitMock.mockResolvedValue({ error: "full", code: "WORKSPACE_STORAGE_FULL" });

    const response = await call(tokenRequest());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: UPLOAD_LINK_STORAGE_FULL_MESSAGE,
      code: "WORKSPACE_STORAGE_FULL",
    });
    expect(checkStorageLimitMock).toHaveBeenCalledWith("ws-1");
    expect(handleUploadMock).not.toHaveBeenCalled();
  });

  it("gives a 400 when the storage SDK refuses", async () => {
    handleUploadMock.mockRejectedValue(new Error("bad"));
    expect((await call(tokenRequest())).status).toBe(400);
  });
});

// R105-B item 1: the client link is refused by the same rule as the signed-in path.
describe("the service's storage ceiling", () => {
  it("asks the ceiling about the link's workspace and this file's size", async () => {
    expect((await call(tokenRequest())).status).toBe(200);
    expect(ceilingRefusalMock).toHaveBeenCalledWith("ws-1", "link");
    // Fix round 2: asked after the file is in the link's day counter.
    expect(consumeBytesMock.mock.invocationCallOrder[0]).toBeLessThan(ceilingRefusalMock.mock.invocationCallOrder[0]);
  });

  it("refuses with the link's storage sentence, giving the file and its bytes back and issuing no token", async () => {
    ceilingRefusalMock.mockResolvedValue({ error: SERVICE_STORAGE_FULL_LINK_MESSAGE, code: SERVICE_STORAGE_FULL_CODE });

    const response = await call(tokenRequest());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: SERVICE_STORAGE_FULL_LINK_MESSAGE,
      code: SERVICE_STORAGE_FULL_CODE,
    });
    expect(handleUploadMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledWith("link-1", { file: true, bytes: 4_000_000 }, consumeBytesMock.mock.calls[0][2]);
  });

  it("the /u page shows the client the link's storage sentence", async () => {
    ceilingRefusalMock.mockResolvedValue({ error: SERVICE_STORAGE_FULL_LINK_MESSAGE, code: SERVICE_STORAGE_FULL_CODE });
    const put = vi.fn();
    const sent = sendClientFile(
      { token: TOKEN, file: new File(["x".repeat(10)], "IMG_1.jpg", { type: "image/jpeg" }), senderName: "", note: "", onProgress: () => {} },
      {
        prepare: async (file) => file,
        put,
        fetch: (url, init) => call(new Request(new URL(url, "http://localhost"), init)),
      },
    );
    await expect(sent).rejects.toMatchObject({ kind: "refused", message: SERVICE_STORAGE_FULL_LINK_MESSAGE });
    expect(put).not.toHaveBeenCalled();
  });
});

describe("limits", () => {
  it("allows 300 tokens an hour per IP, by the first x-forwarded-for entry, failing closed, before the lookup", async () => {
    await call(tokenRequest());

    expect(checkRateLimitMock).toHaveBeenNthCalledWith(1, {
      userId: "ip:203.0.113.9",
      route: "upload-link/upload",
      limit: 300,
      windowMs: 60 * 60 * 1000,
      failClosed: true,
    });

    checkRateLimitMock.mockReset();
    checkRateLimitMock.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 300 });
    findActiveUploadLinkMock.mockClear();
    handleUploadMock.mockClear();
    const response = await call(tokenRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("300");
    expect(findActiveUploadLinkMock).not.toHaveBeenCalled();
    expect(handleUploadMock).not.toHaveBeenCalled();
  });

  it("allows 200 files a day per link, failing closed, with the sentence", async () => {
    await call(tokenRequest());
    expect(checkRateLimitMock).toHaveBeenNthCalledWith(2, {
      userId: "upload-link:link-1",
      route: "upload-link/upload-day",
      limit: 200,
      windowMs: 24 * 60 * 60 * 1000,
      failClosed: true,
    });

    checkRateLimitMock.mockReset();
    checkRateLimitMock
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 3600 });
    handleUploadMock.mockClear();
    const response = await call(tokenRequest());
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({ error: UPLOAD_LINK_DAILY_LIMIT_MESSAGE });
    expect(handleUploadMock).not.toHaveBeenCalled();
  });
});

describe("a full shoot through one link", () => {
  /** A limiter that really counts, per key, as the database one does. */
  function countingLimiter() {
    const counts = new Map<string, number>();
    checkRateLimitMock.mockImplementation(
      async ({ userId, route, limit }: { userId: string; route: string; limit: number }) => {
        const key = `${userId}:${route}`;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return count > limit ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true };
      },
    );
  }

  it("accepts 80 photos in an hour from one network", async () => {
    countingLimiter();
    for (let i = 0; i < 80; i += 1) {
      const response = await call(tokenRequest({ pathname: `IMG_${i}.jpg` }));
      expect(response.status, `photo ${i + 1}`).toBe(200);
    }
  });

  it("refuses the 201st file of the day with the day's sentence, and other links still work", async () => {
    countingLimiter();
    for (let i = 0; i < 200; i += 1) {
      const response = await call(tokenRequest({ ip: `198.51.100.${i % 4}` }));
      expect(response.status, `file ${i + 1}`).toBe(200);
    }
    const refused = await call(tokenRequest({ ip: "198.51.100.9" }));
    expect(refused.status).toBe(429);
    await expect(refused.json()).resolves.toMatchObject({ error: UPLOAD_LINK_DAILY_LIMIT_MESSAGE });

    findActiveUploadLinkMock.mockResolvedValue({ ...LINK, id: "link-2" });
    expect((await call(tokenRequest({ ip: "198.51.100.9" }))).status).toBe(200);
  });
});

describe("the bytes a link takes in a day", () => {
  it("counts the size the browser asked for against the link", async () => {
    await call(tokenRequest({ size: 7_500_000 }));
    expect(consumeBytesMock).toHaveBeenCalledWith("link-1", 7_500_000, expect.any(Number));
  });

  it("counts the largest file when the browser names no size", async () => {
    await call(tokenRequest({ size: undefined }));
    expect(consumeBytesMock).toHaveBeenCalledWith("link-1", MAX_MEDIA_BYTES, expect.any(Number));
    const { onBeforeGenerateToken } = handleUploadMock.mock.calls[0][0] as { onBeforeGenerateToken: BeforeGenerate };
    await expect(onBeforeGenerateToken("ul/link-1/abc-IMG_1.jpg", null, false)).resolves.toMatchObject({
      maximumSizeInBytes: MAX_MEDIA_BYTES,
    });
  });

  it("refuses a size that is not a whole number of bytes from 1 to 512 MB, before counting", async () => {
    for (const size of [0, -5, 1.5, "100", MAX_MEDIA_BYTES + 1]) {
      consumeBytesMock.mockClear();
      handleUploadMock.mockClear();
      const response = await call(tokenRequest({ size }));
      expect(response.status, String(size)).toBe(400);
      expect(consumeBytesMock).not.toHaveBeenCalled();
      expect(handleUploadMock).not.toHaveBeenCalled();
    }
  });

  // R44 pages-a L5: an empty file is told it is empty, as on the signed-in path.
  it("an empty file is told it is empty, not too large", async () => {
    const response = await call(tokenRequest({ size: 0 }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "This file is empty." });
  });

  it("refuses with a plain sentence once the link's day is full, and signs nothing", async () => {
    consumeBytesMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 5000, leftBytes: 0 });

    const response = await call(tokenRequest());

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("5000");
    await expect(response.json()).resolves.toMatchObject({ error: UPLOAD_LINK_BYTES_LIMIT_MESSAGE });
    expect(handleUploadMock).not.toHaveBeenCalled();
  });
});

// R62 pages-a-2 L1: only this file doesn't fit; /u names what still can.
describe("a file that would take the link past its 20 GB day", () => {
  const LEFT = (20 * 1024 * 1024 - Math.round(19.7 * 1024 * 1024)) * 1024;
  const PAST =
    "This file would take this link past today's 20 GB. A file under 307 MB can still go today. Send the rest tomorrow.";

  // R63 client-journey L1: /u gives the real wait and the step, as for the other limits.
  it("19.7 GB used plus a 400 MB file: the \"would take this link past\" sentence, which /u gives with its wait", async () => {
    consumeBytesMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 5000, leftBytes: LEFT });
    const response = await call(tokenRequest({ size: 400 * 1024 * 1024 }));
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toMatchObject({ error: PAST, retryAfterSeconds: 5000 });
    expect(uploadLimitText(PAST, 5000)).toBe(
      "This file would take this link past today's 20 GB. A file under 307 MB can still go today. Wait 2 hours, then try the files that didn't send.",
    );
    expect(handleUploadMock).not.toHaveBeenCalled();
  });

  it("exactly at 20 GB: the \"used\" sentence", async () => {
    consumeBytesMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 5000, leftBytes: 0 });
    const response = await call(tokenRequest());
    await expect(response.json()).resolves.toMatchObject({ error: UPLOAD_LINK_BYTES_LIMIT_MESSAGE });
  });
});

describe("a request refused after it counted", () => {
  it("gives back the file and the bytes when the workspace's storage is full", async () => {
    checkStorageLimitMock.mockResolvedValue({ error: "full", code: "WORKSPACE_STORAGE_FULL" });
    await call(tokenRequest({ size: 9_000 }));
    expect(releaseMock).toHaveBeenCalledWith("link-1", { file: true, bytes: 9_000 }, consumeBytesMock.mock.calls[0][2]);
  });

  it("gives back the file and the bytes when storage refuses to sign", async () => {
    handleUploadMock.mockRejectedValue(new Error("bad"));
    await call(tokenRequest({ size: 9_000 }));
    expect(releaseMock).toHaveBeenCalledWith("link-1", { file: true, bytes: 9_000 }, consumeBytesMock.mock.calls[0][2]);
  });

  it("gives back the file when the bytes are refused (the byte counter gives back its own)", async () => {
    consumeBytesMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    await call(tokenRequest({ size: 9_000 }));
    expect(releaseMock).toHaveBeenCalledWith("link-1", { file: true, bytes: 0 }, consumeBytesMock.mock.calls[0][2]);
  });

  // R39 client-journey L1: the byte counter's store failed, so no limit was reached.
  it("a byte counter that couldn't be read answers couldn't-check, gives back the file, and signs nothing", async () => {
    consumeBytesMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 60, unavailable: true });
    const response = await call(tokenRequest({ size: 9_000 }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("60");
    await expect(response.json()).resolves.toEqual({ error: LIMIT_UNCHECKED_MESSAGE });
    expect(releaseMock).toHaveBeenCalledWith("link-1", { file: true, bytes: 0 }, consumeBytesMock.mock.calls[0][2]);
    expect(checkStorageLimitMock).not.toHaveBeenCalled();
    expect(handleUploadMock).not.toHaveBeenCalled();
  });

  it("gives back nothing for a token it signed", async () => {
    await call(tokenRequest());
    expect(releaseMock).not.toHaveBeenCalled();
  });
});

// R69 client-journey L1: the signed key ends in the client's file name, so the
// token log keeps only ul/<link>/<16 hex>, enough to find the file.
describe("the token log", () => {
  it("has no file name, only the link's folder and the key's random part", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const res = await call(tokenRequest({ pathname: "Maria_Gonzalez_passport.jpg" }));

    expect(res.status).toBe(200);
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toMatch(/passport|Maria|Gonzalez/);
    expect(logged).toMatch(/ul\/link-1\/[0-9a-f]{16}"/);
  });
});

// R86-A: an unconfirmed account could park about 20 GB a day through its own
// client upload link. A counted workspace with no confirmed owner takes no file.
describe("a workspace with no confirmed owner", () => {
  const REFUSED = "This upload link can't take files right now. Ask the business that sent it.";

  it("is refused before any counter or storage token, with a sentence for the client", async () => {
    linkTakesFilesMock.mockResolvedValue(false);
    const response = await call(tokenRequest());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: REFUSED });
    expect(linkTakesFilesMock).toHaveBeenCalledWith("ws-1");
    expect(consumeBytesMock).not.toHaveBeenCalled();
    expect(handleUploadMock).not.toHaveBeenCalled();
    expect(checkRateLimitMock.mock.calls.map(([opts]) => opts.route)).toEqual(["upload-link/upload"]);
  });

  it("goes through as soon as one owner confirms", async () => {
    linkTakesFilesMock.mockResolvedValue(true);
    const response = await call(tokenRequest());
    expect(response.status).toBe(200);
    expect(handleUploadMock).toHaveBeenCalled();
  });

  it("an exempt, paying or operator-owned workspace is unchanged", async () => {
    linkTakesFilesMock.mockResolvedValue(true);
    const response = await call(tokenRequest());
    expect(response.status).toBe(200);
  });

  it("a rule that can't be read takes no file (the limits could not be checked)", async () => {
    linkTakesFilesMock.mockResolvedValue("unknown");
    const response = await call(tokenRequest());
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: LIMIT_UNCHECKED_MESSAGE });
    expect(handleUploadMock).not.toHaveBeenCalled();
  });

  it("the /u page shows the sentence as it is", async () => {
    linkTakesFilesMock.mockResolvedValue(false);
    const { sendClientFile } = await import("@/app/u/[token]/send-file");
    const file = new File(["x"], "IMG_1.jpg", { type: "image/jpeg" });
    await expect(
      sendClientFile(
        { token: TOKEN, file, senderName: "", note: "", onProgress: () => {} },
        {
          prepare: async (f: File) => f,
          fetch: (async (_url: string, init: RequestInit) =>
            call(new Request(`http://localhost/api/upload-link/${TOKEN}/upload`, { ...init, headers: { "Content-Type": "application/json" } }))) as unknown as typeof fetch,
          put: (async () => ({ url: "" })) as never,
        } as never,
      ),
    ).rejects.toMatchObject({ kind: "refused", message: REFUSED });
  });
});
