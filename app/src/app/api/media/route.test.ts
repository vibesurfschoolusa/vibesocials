import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../__test-helpers__/workspaceContextMock";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// settings/route.test.ts / media/[id]/route.test.ts / posts/route.test.ts).
// route.ts imports `@/lib/db` and `@/lib/workspace` at module scope, so both
// must be mocked before route.ts is imported below.
const { findManyMock, createMock, countMock, getWorkspaceContextMock, headMock, checkRateLimitMock, usesMock } = vi.hoisted(() => ({
  // R118-S polish b: which of the page's files a post or a post's photo refers to.
  usesMock: {
    postJob: vi.fn<(args: unknown) => Promise<unknown[]>>(async () => []),
    postJobMedia: vi.fn<(args: unknown) => Promise<unknown[]>>(async () => []),
  },
  findManyMock: vi.fn(),
  createMock: vi.fn(),
  countMock: vi.fn(),
  getWorkspaceContextMock: vi.fn(),
  headMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));

// F5: the size and type are read from storage, never from the request.
vi.mock("@vercel/blob", () => ({ head: headMock }));

vi.mock("@/lib/db", () => ({
  prisma: {
    mediaItem: {
      findMany: findManyMock,
      create: createMock,
      // R105-A: no file of these tests was registered before (route.reuse.test.ts covers it).
      findFirst: async () => null,
      // Only here so a regression that adds a COUNT to the list endpoint is
      // caught (the paged GET must detect "more" via take: limit + 1 alone).
      count: countMock,
    },
    postJob: { groupBy: usesMock.postJob },
    postJobMedia: { groupBy: usesMock.postJobMedia },
  },
}));

// Team Workspaces (Task 4): getCurrentUser -> getWorkspaceContext, and
// route.ts now stamps `workspaceId` straight from `context.workspace.id`
// instead of the Task 2 `resolveWorkspaceForUser` bridge.
vi.mock("@/lib/workspace", () => ({
  getWorkspaceContext: getWorkspaceContextMock,
}));

import { BLOB_URL_REJECTED_MESSAGE, MAX_BLOB_URL_LENGTH } from "@/lib/blobUrl";
import { LOGO_ADDRESS_RESERVED_MESSAGE } from "@/lib/workspaceLogo";
import { COVER_ADDRESS_NOT_MEDIA_MESSAGE } from "@/lib/coverBlobPath";
import { decodePostsCursor, encodePostsCursor } from "@/lib/postsDto";
import {
  INVALID_WORKSPACE_ID_MESSAGE,
  MISSING_WORKSPACE_ID_MESSAGE,
  WORKSPACE_CHANGED_SAVE_MESSAGE,
} from "@/lib/workspaceChanged";

import { GET, POST } from "./route";

/**
 * F6 item 5: the route requires the id of the workspace the page was rendered
 * for, as the Create page and Add many send it. A body without the key gets the
 * active workspace's id here ("ws-1"); a test of the missing id sends the key
 * as undefined, which JSON leaves out.
 */
function withRenderedWorkspace(body: unknown): unknown {
  return typeof body === "object" && body !== null && !Array.isArray(body) && !("workspaceId" in body)
    ? { ...(body as object), workspaceId: "ws-1" }
    : body;
}

function jsonRequest(body: unknown): Request {
  return new Request("http://localhost/api/media", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(withRenderedWorkspace(body)),
  });
}

function multipartRequest(): Request {
  return new Request("http://localhost/api/media", {
    method: "POST",
    headers: { "Content-Type": "multipart/form-data; boundary=abc" },
    body: "irrelevant-body",
  });
}

beforeEach(() => {
  findManyMock.mockReset();
  createMock.mockReset();
  countMock.mockReset();
  getWorkspaceContextMock.mockReset();
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext());
  headMock.mockReset();
  headMock.mockResolvedValue({ size: 1234, contentType: "image/png" });
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  // Hermetic: the blob-store pin reads these; tests that want it set them.
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
  vi.stubEnv("BLOB_STORE_ID", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/media", () => {
  it("returns 401 and never touches the database when unauthenticated", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);

    const response = await POST(jsonRequest({ blobUrl: "https://test.public.blob.vercel-storage.com/x" }));

    expect(response.status).toBe(401);
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns 400 (mentioning application/json) for a multipart content type", async () => {
    const response = await POST(multipartRequest());
    const body = (await response.json()) as { error?: string };

    expect(response.status).toBe(400);
    expect(body.error).toContain("application/json");
    expect(createMock).not.toHaveBeenCalled();
  });

  it.each([
    ["null", "null"],
    ["an array", "[1,2]"],
    ["a number", "5"],
    ["a string", '"hi"'],
    ["syntactically invalid JSON", "{not json"],
  ])("returns 400 'Invalid JSON body' (not a 500) for a body of %s", async (_label, raw) => {
    const response = await POST(
      new Request("http://localhost/api/media", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body" });
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns 400 'blobUrl is required' when blobUrl is missing", async () => {
    const response = await POST(
      jsonRequest({ mimeType: "image/png", sizeBytes: 1234 }),
    );
    const body = (await response.json()) as { error?: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe("blobUrl is required");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns 400 when storage says the file is neither image/* nor video/*", async () => {
    headMock.mockResolvedValue({ size: 1234, contentType: "application/pdf" });
    const response = await POST(
      jsonRequest({
        blobUrl: "https://test.public.blob.vercel-storage.com/x",
        mimeType: "image/png",
        sizeBytes: 1234,
      }),
    );
    const body = (await response.json()) as { error?: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe("Only photos and videos can be added.");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the stored file exceeds the 512MB cap, whatever the request says", async () => {
    headMock.mockResolvedValue({ size: 600 * 1024 * 1024, contentType: "image/png" });
    const response = await POST(
      jsonRequest({
        blobUrl: "https://test.public.blob.vercel-storage.com/x",
        mimeType: "image/png",
        sizeBytes: 1,
      }),
    );
    const body = (await response.json()) as { error?: string };

    expect(response.status).toBe(400);
    expect(body.error).toBe("File is too large (max 512 MB).");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("stores the size and type storage has, not what the request says (1 byte for a 500 MB file)", async () => {
    headMock.mockResolvedValue({ size: 500 * 1024 * 1024, contentType: "video/mp4" });
    createMock.mockResolvedValue({ id: "media-9", createdAt: new Date("2026-01-01T00:00:00Z") });

    const response = await POST(
      jsonRequest({
        blobUrl: "https://test.public.blob.vercel-storage.com/x.mp4",
        mimeType: "image/png",
        sizeBytes: 1,
      }),
    );

    expect(response.status).toBe(201);
    expect(headMock).toHaveBeenCalledWith("https://test.public.blob.vercel-storage.com/x.mp4");
    expect(createMock.mock.calls[0][0].data).toMatchObject({ sizeBytes: 500 * 1024 * 1024, mimeType: "video/mp4" });
  });

  it("takes the stored type as the truth: the browser's image/jpg is stored as image/jpeg", async () => {
    headMock.mockResolvedValue({ size: 10, contentType: "image/jpeg" });
    createMock.mockResolvedValue({ id: "media-8", createdAt: new Date("2026-01-01T00:00:00Z") });

    const response = await POST(
      jsonRequest({ blobUrl: "https://test.public.blob.vercel-storage.com/a.jpg", mimeType: "image/jpg", sizeBytes: 10 }),
    );

    expect(response.status).toBe(201);
    expect(createMock.mock.calls[0][0].data).toMatchObject({ mimeType: "image/jpeg" });
  });

  it("refuses a file stored as a type uploads do not allow", async () => {
    headMock.mockResolvedValue({ size: 10, contentType: "image/heic" });

    const response = await POST(
      jsonRequest({ blobUrl: "https://test.public.blob.vercel-storage.com/a.heic", mimeType: "image/heic", sizeBytes: 10 }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Only photos and videos can be added." });
    expect(createMock).not.toHaveBeenCalled();
  });

  it("refuses with a plain sentence and stores nothing when storage cannot be read", async () => {
    headMock.mockRejectedValue(new Error("not found"));

    const response = await POST(
      jsonRequest({ blobUrl: "https://test.public.blob.vercel-storage.com/x", mimeType: "image/png", sizeBytes: 10 }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Couldn't find this file in storage. Upload it again.",
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  it("creates the MediaItem and returns 201 with the display-safe DTO, dropping internal fields (SEC-1)", async () => {
    // Full raw-row fixture (incl. userId/workspaceId/metadata/deletedAt) so
    // the negative assertions below actually bite — a minimal fixture would
    // pass trivially even with no projection at all.
    const createdAt = new Date("2026-01-01T00:00:00Z");
    const created = {
      id: "media-1",
      userId: "user-1",
      workspaceId: "ws-1",
      storageLocation: "https://test.public.blob.vercel-storage.com/x",
      originalFilename: "cat.png",
      mimeType: "image/png",
      sizeBytes: 1234,
      baseCaption: "hello",
      perPlatformOverrides: null,
      metadata: null,
      createdAt,
      deletedAt: null,
      lastUsedAt: null,
    };
    createMock.mockResolvedValue(created);

    const response = await POST(
      jsonRequest({
        blobUrl: "https://test.public.blob.vercel-storage.com/x",
        filename: "cat.png",
        mimeType: "image/png",
        sizeBytes: 1234,
        baseCaption: "hello",
      }),
    );
    const body = (await response.json()) as { mediaItem?: unknown };

    expect(response.status).toBe(201);
    expect(createMock).toHaveBeenCalledWith({
      data: {
        userId: "user-1",
        // Team Workspaces (Task 4) — stamped straight from context.workspace.id.
        workspaceId: "ws-1",
        storageLocation: "https://test.public.blob.vercel-storage.com/x",
        originalFilename: "cat.png",
        mimeType: "image/png",
        sizeBytes: 1234,
        baseCaption: "hello",
      },
    });
    // SEC-1 (post-release review Task C): the echo is the display DTO, not
    // the raw row — media-library.tsx types this response as
    // { mediaItem: MediaItemDto } and prepends it into the (already-DTO'd)
    // list, so the wire shape must actually match that type.
    expect(body.mediaItem).toEqual({
      id: "media-1",
      storageLocation: "https://test.public.blob.vercel-storage.com/x",
      originalFilename: "cat.png",
      mimeType: "image/png",
      sizeBytes: 1234,
      baseCaption: "hello",
      perPlatformOverrides: null,
      createdAt: createdAt.toISOString(),
      lastUsedAt: null,
      leftOutOfAutoFill: false,
    });

    const raw = JSON.stringify(body);
    expect(raw).not.toContain("userId");
    expect(raw).not.toContain("workspaceId");
    expect(raw).not.toContain("deletedAt");
    expect(raw).not.toContain("metadata");
  });

  describe("canonical blob URLs (2026-11-01 audit, M2)", () => {
    const U = "https://test.public.blob.vercel-storage.com/1700000000000-ab12cd34-cat.png";
    const body = (blobUrl: string) => ({ blobUrl, mimeType: "image/png", sizeBytes: 10 });

    beforeEach(() => {
      createMock.mockResolvedValue({ id: "media-3", createdAt: new Date("2026-01-01T00:00:00Z") });
    });

    it.each([
      ["a query string", `${U}?x=1`],
      ["a fragment", `${U}#f`],
      ["embedded credentials", U.replace("https://", "https://user:pw@")],
      ["a non-default explicit port", U.replace(".com/", ".com:8443/")],
    ])("returns 400 with the allowed-host message and stores nothing for %s", async (_label, blobUrl) => {
      const response = await POST(jsonRequest(body(blobUrl)));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: BLOB_URL_REJECTED_MESSAGE });
      expect(createMock).not.toHaveBeenCalled();
    });

    // Fix round 1 (18b): a workspace's logo is public (report, email). Registered
    // as someone's media, deleting that media would delete the logo file.
    it("refuses another workspace's logo address with a plain 400 and stores nothing", async () => {
      const logo = "https://test.public.blob.vercel-storage.com/logos/0123456789abcdef0123456789abcdef.png";
      for (const blobUrl of [logo, logo.replace("/logos/", "/%6Cogos/")]) {
        const response = await POST(jsonRequest(body(blobUrl)));
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: LOGO_ADDRESS_RESERVED_MESSAGE });
      }
      expect(createMock).not.toHaveBeenCalled();
    });

    // A video cover lives on its post, not in a media row: registered here and
    // then deleted, it would delete the cover file, another workspace's too.
    it("refuses a video cover's address, this workspace's or another's, with a plain 400 and stores nothing", async () => {
      for (const blobUrl of [
        "https://test.public.blob.vercel-storage.com/covers/other-workspace/1700000000000-ab12cd34-cover.jpg",
        "https://test.public.blob.vercel-storage.com/%63overs/other-workspace/1700000000000-ab12cd34-cover.jpg",
      ]) {
        const response = await POST(jsonRequest(body(blobUrl)));
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: COVER_ADDRESS_NOT_MEDIA_MESSAGE });
      }
      expect(createMock).not.toHaveBeenCalled();
    });

    it("still registers an ordinary media address", async () => {
      const response = await POST(jsonRequest(body(U)));
      expect(response.status).toBe(201);
      expect(createMock).toHaveBeenCalled();
    });

    it("returns 400 with the allowed-host message and stores nothing for a blobUrl longer than MAX_BLOB_URL_LENGTH", async () => {
      const response = await POST(jsonRequest(body(U + "a".repeat(MAX_BLOB_URL_LENGTH - U.length + 1))));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: BLOB_URL_REJECTED_MESSAGE });
      expect(createMock).not.toHaveBeenCalled();
    });

    it("still accepts a blobUrl of exactly MAX_BLOB_URL_LENGTH characters", async () => {
      const response = await POST(jsonRequest(body(U + "a".repeat(MAX_BLOB_URL_LENGTH - U.length))));

      expect(response.status).toBe(201);
      expect(createMock).toHaveBeenCalledTimes(1);
    });

    it("stores the trimmed canonical URL for a whitespace-padded blobUrl", async () => {
      const response = await POST(jsonRequest(body(` ${U}  `)));

      expect(response.status).toBe(201);
      expect(createMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ storageLocation: U }),
      });
    });

    it("stores the lower-cased spelling for an upper-case host", async () => {
      const response = await POST(jsonRequest(body(U.replace("https://test.", "HTTPS://TEST."))));

      expect(response.status).toBe(201);
      expect(createMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ storageLocation: U }),
      });
    });

    describe("own blob store pin (ruling R6)", () => {
      const FOREIGN = U.replace("https://test.", "https://zzz999.");

      it("rejects another store's Vercel Blob URL when the own store is known", async () => {
        vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_test_secretvalue");

        const response = await POST(jsonRequest(body(FOREIGN)));

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({ error: BLOB_URL_REJECTED_MESSAGE });
        expect(createMock).not.toHaveBeenCalled();
      });

      it("accepts an own-store URL in mixed case and stores it lower-cased", async () => {
        vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_test_secretvalue");

        const response = await POST(jsonRequest(body(U.replace("https://test.", "HTTPS://TeSt."))));

        expect(response.status).toBe(201);
        expect(createMock).toHaveBeenCalledWith({
          data: expect.objectContaining({ storageLocation: U }),
        });
      });

      it("accepts a foreign-store URL when no token or store id is configured (today's behaviour)", async () => {
        const response = await POST(jsonRequest(body(FOREIGN)));

        expect(response.status).toBe(201);
        expect(createMock).toHaveBeenCalledWith({
          data: expect.objectContaining({ storageLocation: FOREIGN }),
        });
      });
    });
  });

  // 2026-11-01 scale audit (jobs, event size): the library caption is replayed into the
  // composer and then a publish event, so it is capped like a post's caption.
  describe("caption length cap (2026-11-01 scale audit)", () => {
    const base = {
      blobUrl: "https://test.public.blob.vercel-storage.com/x",
      mimeType: "image/png",
      sizeBytes: 10,
    };

    beforeEach(() => {
      createMock.mockResolvedValue({ id: "media-4", createdAt: new Date("2026-01-01T00:00:00Z") });
    });

    it("returns 400 CAPTION_TOO_LONG for a 10,001-character baseCaption and stores nothing", async () => {
      const response = await POST(jsonRequest({ ...base, baseCaption: "a".repeat(10_001) }));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        code: "CAPTION_TOO_LONG",
        error: "Your caption is too long: keep it to 10,000 characters.",
      });
      expect(createMock).not.toHaveBeenCalled();
    });

    it("measures the TRIMMED caption (the value that is stored)", async () => {
      const padded = await POST(jsonRequest({ ...base, baseCaption: `  ${"a".repeat(10_000)}  ` }));

      expect(padded.status).toBe(201);
      expect(createMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ baseCaption: "a".repeat(10_000) }),
      });

      createMock.mockClear();
      const over = await POST(jsonRequest({ ...base, baseCaption: ` ${"a".repeat(10_001)} ` }));
      expect(over.status).toBe(400);
      expect(createMock).not.toHaveBeenCalled();
    });

    it("accepts a baseCaption of exactly 10,000 characters", async () => {
      const response = await POST(jsonRequest({ ...base, baseCaption: "a".repeat(10_000) }));

      expect(response.status).toBe(201);
      expect(createMock).toHaveBeenCalledTimes(1);
    });
  });

  // 2026-11-02 scale audit (correctness): the active workspace is a cookie every tab
  // shares, so a switch in tab B re-points tab A's next upload into the other
  // workspace's library. The media library sends the workspace it was RENDERED
  // for; the route refuses on a mismatch, with the same contract as POST
  // /api/posts (lib/workspaceChanged.ts).
  describe("workspace guard (2026-11-02 scale audit)", () => {
    const base = {
      blobUrl: "https://test.public.blob.vercel-storage.com/x",
      mimeType: "image/png",
      sizeBytes: 10,
    };

    beforeEach(() => {
      createMock.mockResolvedValue({ id: "media-5", createdAt: new Date("2026-01-01T00:00:00Z") });
    });

    it("returns 409 WORKSPACE_CHANGED for a workspaceId other than the active one, and stores nothing", async () => {
      const response = await POST(jsonRequest({ ...base, workspaceId: "ws-other" }));

      expect(response.status).toBe(409);
      // The shared refusal (F6 item 5): "Reload this page, then try again."
      await expect(response.json()).resolves.toEqual({
        error: WORKSPACE_CHANGED_SAVE_MESSAGE,
        code: "WORKSPACE_CHANGED",
      });
      expect(createMock).not.toHaveBeenCalled();
    });

    it("returns 400 INVALID_WORKSPACE_ID for a non-string workspaceId (a number, null, an object), and stores nothing", async () => {
      for (const workspaceId of [7, null, { id: "ws-1" }, ["ws-1"], true]) {
        const response = await POST(jsonRequest({ ...base, workspaceId }));

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          error: INVALID_WORKSPACE_ID_MESSAGE,
          code: "INVALID_WORKSPACE_ID",
        });
      }
      expect(createMock).not.toHaveBeenCalled();
    });

    it("refuses an empty-string workspaceId as missing (F6 item 5)", async () => {
      const response = await POST(jsonRequest({ ...base, workspaceId: "" }));

      expect(response.status).toBe(400);
      expect(createMock).not.toHaveBeenCalled();
    });

    it("is the first check after the body is read: a stale tab hears about the switch, not a stray 400", async () => {
      const badBlob = await POST(
        jsonRequest({ blobUrl: "https://evil.example.com/x.png", mimeType: "image/png", sizeBytes: 10, workspaceId: "ws-other" }),
      );
      const noBlob = await POST(jsonRequest({ workspaceId: "ws-other" }));
      const badMime = await POST(jsonRequest({ ...base, mimeType: "application/pdf", workspaceId: "ws-other" }));

      expect([badBlob.status, noBlob.status, badMime.status]).toEqual([409, 409, 409]);
      expect(createMock).not.toHaveBeenCalled();
    });

    it("creates the item in the active workspace when workspaceId matches", async () => {
      const response = await POST(jsonRequest({ ...base, workspaceId: "ws-1" }));

      expect(response.status).toBe(201);
      expect(createMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ workspaceId: "ws-1" }),
      });
    });

    it("refuses a body without workspaceId (F6 item 5): 400, nothing stored", async () => {
      const response = await POST(jsonRequest({ ...base, workspaceId: undefined }));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: MISSING_WORKSPACE_ID_MESSAGE,
        code: "MISSING_WORKSPACE_ID",
      });
      expect(createMock).not.toHaveBeenCalled();
    });

    it("never takes the target workspace from the body: the stored workspaceId is the active one", async () => {
      getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ workspaceId: "ws-team" }));

      const response = await POST(jsonRequest({ ...base, workspaceId: "ws-team" }));

      expect(response.status).toBe(201);
      expect(createMock).toHaveBeenCalledWith({
        data: expect.objectContaining({ workspaceId: "ws-team" }),
      });
    });

    it("answers 401 before looking at workspaceId when unauthenticated", async () => {
      getWorkspaceContextMock.mockResolvedValue(null);

      const response = await POST(jsonRequest({ ...base, workspaceId: "ws-other" }));

      expect(response.status).toBe(401);
    });
  });

  it("stamps the caller's ACTIVE workspace (not necessarily their personal one)", async () => {
    getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ workspaceId: "ws-team" }));
    // toMediaItemDto (applied to the response) requires a real createdAt —
    // this test only cares about the create() call args, but the fixture
    // still needs to satisfy the DTO projection so POST doesn't throw.
    createMock.mockResolvedValue({ id: "media-2", createdAt: new Date("2026-01-01T00:00:00Z") });

    await POST(
      jsonRequest({
        blobUrl: "https://test.public.blob.vercel-storage.com/x",
        mimeType: "image/png",
        sizeBytes: 10,
        workspaceId: "ws-team",
      }),
    );

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ workspaceId: "ws-team" }) }),
    );
  });
});

/** GET request for the paged list; `query` is the raw query string (no `?`). */
/** R32: a read from a page drawn for `workspaceId` (ws-1, the mock's own, by default; null sends none). */
function getRequest(query = "", workspaceId: string | null = "ws-1"): Request {
  const address = new URL(`http://localhost/api/media${query ? `?${query}` : ""}`);
  if (workspaceId !== null) address.searchParams.set("workspaceId", workspaceId);
  return new Request(address);
}

/**
 * `count` raw rows shaped like the route's `select`, newest first. Each row is
 * one second older than the previous, so row `i` is strictly older than row
 * `i - 1` and the (createdAt desc, id desc) order is unambiguous.
 */
function makeRows(count: number) {
  const base = new Date("2026-06-01T00:00:00.000Z").getTime();
  return Array.from({ length: count }, (_, i) => ({
    id: `media-${String(i).padStart(3, "0")}`,
    storageLocation: `https://blob.example/${i}.png`,
    originalFilename: `${i}.png`,
    mimeType: "image/png",
    sizeBytes: 10 + i,
    baseCaption: "",
    perPlatformOverrides: null,
    createdAt: new Date(base - i * 1000),
    lastUsedAt: null,
    ...NO_POSTS,
  }));
}

/** The post counts GET selects for a file no post refers to (R77-L). */
const NO_POSTS = { postJobs: [], postJobMedia: [] };

interface ListBody {
  items: Array<{ id: string; lastUsedAt: string | null }>;
  nextCursor: string | null;
}

// R73: the name was stored as sent (a 3 MB name became a 3 MB row), and the
// route had no rate limit. Both now as the upload link's route has them.
describe("POST /api/media: name cap and rate limit (R73)", () => {
  const BLOB = "https://test.public.blob.vercel-storage.com/photo.png";

  it("stores a 3 MB name as 255 characters at most", async () => {
    createMock.mockResolvedValue({ id: "media-1", createdAt: new Date("2026-01-01T00:00:00Z") });

    const response = await POST(jsonRequest({ blobUrl: BLOB, filename: "a".repeat(3 * 1024 * 1024) + ".png" }));

    expect(response.status).toBe(201);
    const stored = createMock.mock.calls[0][0].data.originalFilename as string;
    expect(stored.length).toBeLessThanOrEqual(255);
    expect(stored.length).toBeGreaterThan(0);
  });

  it("keeps a short name as sent (trimmed), and an empty one is 'upload'", async () => {
    createMock.mockResolvedValue({ id: "media-1", createdAt: new Date("2026-01-01T00:00:00Z") });

    await POST(jsonRequest({ blobUrl: BLOB, filename: "  beach.png  " }));
    await POST(jsonRequest({ blobUrl: BLOB, filename: "   " }));

    expect(createMock.mock.calls[0][0].data.originalFilename).toBe("beach.png");
    expect(createMock.mock.calls[1][0].data.originalFilename).toBe("upload");
  });

  it("is rate limited per user: over the limit is a 429 and nothing is read or stored", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 120 });

    const response = await POST(jsonRequest({ blobUrl: BLOB }));

    expect(response.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith(expect.objectContaining({ userId: makeWorkspaceContext().user.id }));
    expect(headMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/media", () => {
  // R32 publishing L1: Media and Add many's picker on a page drawn for another
  // workspace get the switch sentence, never this library.
  it("409s another workspace's id and reads nothing", async () => {
    const response = await GET(getRequest("", "ws-2"));
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("WORKSPACE_CHANGED");
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("400s a page that sent no id and reads nothing", async () => {
    const response = await GET(getRequest("", null));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("MISSING_WORKSPACE_ID");
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("401s and never queries when unauthenticated", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);

    const response = await GET(getRequest());

    expect(response.status).toBe(401);
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("cross-workspace isolation: scopes the library to the active workspace (not the uploader) — any member sees the whole shared library", async () => {
    getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ workspaceId: "ws-shared" }));
    findManyMock.mockResolvedValue([]);

    await GET(getRequest("", "ws-shared"));

    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: "ws-shared", deletedAt: null } }),
    );
  });

  it("selects lastUsedAt and returns items with it mapped to an ISO string or null", async () => {
    findManyMock.mockResolvedValue([
      {
        id: "media-1",
        storageLocation: "https://blob.example/a",
        originalFilename: "a.png",
        mimeType: "image/png",
        sizeBytes: 10,
        baseCaption: "",
        perPlatformOverrides: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        lastUsedAt: new Date("2026-01-02T00:00:00Z"),
        ...NO_POSTS,
      },
      {
        id: "media-2",
        storageLocation: "https://blob.example/b",
        originalFilename: "b.png",
        mimeType: "image/png",
        sizeBytes: 20,
        baseCaption: "",
        perPlatformOverrides: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        lastUsedAt: null,
        ...NO_POSTS,
      },
    ]);

    const response = await GET(getRequest());
    const body = (await response.json()) as ListBody;

    expect(response.status).toBe(200);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", deletedAt: null },
      // 2026-11-01 scale audit (W11): total order + over-fetch-by-one page.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 61,
      select: expect.objectContaining({ lastUsedAt: true }),
    });
    expect(body.items[0].lastUsedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(body.items[1].lastUsedAt).toBeNull();
  });

  // R77-L item 3: the card's countdown follows the sweep, so the list reads
  // each file's posts in the same query, never one query per file.
  // R118-S polish b: whether any post refers to a file is two grouped reads of
  // the page's ids (the mediaItemId indexes), not a `_count` in the page query,
  // which Prisma renders as a join on an aggregate over the whole table.
  it("reads each file's posts for the page only and says when the sweep would count from", async () => {
    const lastUsedAt = new Date("2026-11-09T00:00:00Z");
    findManyMock.mockResolvedValue([
      // A scheduled post (or a draft) still uses it, through its first or a later photo.
      { ...makeRows(1)[0], id: "kept", lastUsedAt, postJobs: [{ id: "j1" }], postJobMedia: [] },
      { ...makeRows(1)[0], id: "kept-photo", lastUsedAt, postJobs: [], postJobMedia: [{ id: "p1" }] },
      // Only a deleted draft used it: no post refers to it any more.
      { ...makeRows(1)[0], id: "orphan", lastUsedAt },
      // Posted, nothing unfinished: as a post's file and as a later photo.
      { ...makeRows(1)[0], id: "posted", lastUsedAt, postJobs: [], postJobMedia: [] },
      { ...makeRows(1)[0], id: "posted-photo", lastUsedAt, postJobs: [], postJobMedia: [] },
    ]);
    usesMock.postJob.mockResolvedValueOnce([{ mediaItemId: "kept" }, { mediaItemId: "posted" }]);
    usesMock.postJobMedia.mockResolvedValueOnce([{ mediaItemId: "kept-photo" }, { mediaItemId: "posted-photo" }]);

    const body = (await (await GET(getRequest())).json()) as { items: Array<Record<string, unknown>> };

    expect(findManyMock).toHaveBeenCalledTimes(1);
    const { select } = findManyMock.mock.calls[0][0];
    const unfinished = { status: { notIn: ["completed", "failed", "cancelled"] } };
    expect(select).not.toHaveProperty("_count");
    expect(select).toMatchObject({
      postJobs: { where: unfinished, take: 1 },
      postJobMedia: { where: { postJob: unfinished }, take: 1 },
    });
    const page = { mediaItemId: { in: ["kept", "kept-photo", "orphan", "posted", "posted-photo"] } };
    // R20: a cancelled auto-filled post does not count as a post of the file.
    const posted = { OR: [{ autoFillRunId: null }, { status: { not: "cancelled" } }] };
    expect(usesMock.postJob).toHaveBeenCalledWith({ by: ["mediaItemId"], where: { ...page, ...posted } });
    expect(usesMock.postJobMedia).toHaveBeenCalledWith({ by: ["mediaItemId"], where: { ...page, postJob: posted } });
    expect(Object.fromEntries(body.items.map((item) => [item.id, item.removalCountsFrom]))).toEqual({
      kept: null,
      "kept-photo": null,
      orphan: null,
      posted: lastUsedAt.toISOString(),
      "posted-photo": lastUsedAt.toISOString(),
    });
    for (const item of body.items) {
      expect(item).not.toHaveProperty("_count");
      expect(item).not.toHaveProperty("postJobs");
    }
  });

  // R20: the sweep keeps a file whose only post was a cancelled auto-filled
  // one, like an upload never posted, so its card shows no countdown either.
  it("counts no days down for a file whose only post is a cancelled auto-filled one", async () => {
    const lastUsedAt = new Date("2026-11-09T00:00:00Z");
    findManyMock.mockResolvedValue([
      { ...makeRows(1)[0], id: "auto", lastUsedAt },
      { ...makeRows(1)[0], id: "manual", lastUsedAt },
    ]);
    const posts = [
      { mediaItemId: "auto", autoFillRunId: "run-1", status: "cancelled" },
      { mediaItemId: "manual", autoFillRunId: null, status: "cancelled" },
    ];
    // Answers as the database would for the where it is given.
    usesMock.postJob.mockImplementationOnce(async (args) => {
      const { where } = args as { where: { mediaItemId: { in: string[] }; OR?: Record<string, unknown>[] } };
      const matches = (post: Record<string, unknown>, branch: Record<string, unknown>) =>
        Object.entries(branch).every(([key, condition]) =>
          condition !== null && typeof condition === "object" && "not" in condition
            ? post[key] !== (condition as { not: unknown }).not
            : post[key] === condition,
        );
      return posts
        .filter((post) => where.mediaItemId.in.includes(post.mediaItemId))
        .filter((post) => !where.OR || where.OR.some((branch) => matches(post, branch)))
        .map((post) => ({ mediaItemId: post.mediaItemId }));
    });

    const body = (await (await GET(getRequest())).json()) as { items: Array<Record<string, unknown>> };

    expect(Object.fromEntries(body.items.map((item) => [item.id, item.removalCountsFrom]))).toEqual({
      auto: null,
      manual: lastUsedAt.toISOString(),
    });
  });

  it("selects metadata and gives a client link file's sender name and note only", async () => {
    findManyMock.mockResolvedValue([
      {
        ...makeRows(1)[0],
        metadata: { source: "upload_link", linkId: "link-1", senderName: "Ana", note: "Hi" },
      },
    ]);

    const response = await GET(getRequest());
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };

    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ metadata: true }) }),
    );
    expect(body.items[0].clientSenderName).toBe("Ana");
    expect(body.items[0].clientNote).toBe("Hi");
    expect(body.items[0]).not.toHaveProperty("metadata");
    expect(JSON.stringify(body)).not.toContain("link-1");
  });

  // 2026-11-01 scale audit (W11): the list used to return the whole library
  // (16.7 MB at 50k items, over Vercel's 4.5 MB response cap). It now pages by
  // keyset on (createdAt desc, id desc), 60 per page.
  describe("pagination (keyset, 60 per page)", () => {
    it("returns a full first page of 60 plus a nextCursor when 61 rows come back", async () => {
      findManyMock.mockResolvedValue(makeRows(61));

      const response = await GET(getRequest());
      const body = (await response.json()) as ListBody;

      expect(response.status).toBe(200);
      expect(body.items).toHaveLength(60);
      // The probe row (index 60) is dropped, never returned.
      expect(body.items.map((i) => i.id)).not.toContain("media-060");
      expect(body.nextCursor).toEqual(expect.any(String));
    });

    it("points nextCursor at the LAST returned row (not the probe row)", async () => {
      const rows = makeRows(61);
      findManyMock.mockResolvedValue(rows);

      const response = await GET(getRequest());
      const body = (await response.json()) as ListBody;

      expect(decodePostsCursor(body.nextCursor as string)).toEqual({
        createdAt: rows[59].createdAt,
        id: rows[59].id,
      });
      expect(body.nextCursor).toBe(encodePostsCursor(rows[59].createdAt, rows[59].id));
    });

    it("returns nextCursor: null on the last (short) page", async () => {
      findManyMock.mockResolvedValue(makeRows(5));

      const response = await GET(getRequest());
      const body = (await response.json()) as ListBody;

      expect(response.status).toBe(200);
      expect(body.items).toHaveLength(5);
      expect(body.nextCursor).toBeNull();
    });

    it("returns nextCursor: null when the library is EXACTLY one page (60 rows, no probe row)", async () => {
      findManyMock.mockResolvedValue(makeRows(60));

      const response = await GET(getRequest());
      const body = (await response.json()) as ListBody;

      expect(body.items).toHaveLength(60);
      expect(body.nextCursor).toBeNull();
    });

    it("returns an empty page with nextCursor: null for an empty library", async () => {
      findManyMock.mockResolvedValue([]);

      const response = await GET(getRequest());
      const body = (await response.json()) as ListBody;

      expect(body).toEqual({ items: [], nextCursor: null });
    });

    it("limit=10 fetches take: 11 and returns 10 items with a cursor on the 10th", async () => {
      const rows = makeRows(11);
      findManyMock.mockResolvedValue(rows);

      const response = await GET(getRequest("limit=10"));
      const body = (await response.json()) as ListBody;

      expect(findManyMock).toHaveBeenCalledWith(expect.objectContaining({ take: 11 }));
      expect(body.items).toHaveLength(10);
      expect(body.nextCursor).toBe(encodePostsCursor(rows[9].createdAt, rows[9].id));
    });

    it("clamps limit=500 to the 60 maximum (take: 61)", async () => {
      findManyMock.mockResolvedValue(makeRows(61));

      const response = await GET(getRequest("limit=500"));
      const body = (await response.json()) as ListBody;

      expect(findManyMock).toHaveBeenCalledWith(expect.objectContaining({ take: 61 }));
      expect(body.items).toHaveLength(60);
    });

    it("defaults to 60 per page when no limit is given", async () => {
      findManyMock.mockResolvedValue([]);

      await GET(getRequest());

      expect(findManyMock).toHaveBeenCalledWith(expect.objectContaining({ take: 61 }));
    });

    it.each([["abc"], ["0"], ["-5"], ["1.5"], [""]])(
      "returns 400 INVALID_LIMIT (and never queries) for limit=%j",
      async (raw) => {
        const response = await GET(getRequest(`limit=${raw}`));

        expect(response.status).toBe(400);
        const body = (await response.json()) as { error?: string; code?: string };
        expect(body.code).toBe("INVALID_LIMIT");
        expect(typeof body.error).toBe("string");
        expect(findManyMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["undecodable garbage", "!!!not-a-cursor!!!"],
      ["valid base64url with no separator", Buffer.from("no-separator-here").toString("base64url")],
      ["a bad timestamp", Buffer.from("not-a-date|media-1").toString("base64url")],
      ["an empty id", Buffer.from("2026-06-01T00:00:00.000Z|").toString("base64url")],
    ])("returns 400 INVALID_CURSOR (and never queries) for %s", async (_label, cursor) => {
      const response = await GET(getRequest(`cursor=${encodeURIComponent(cursor)}`));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Invalid cursor",
        code: "INVALID_CURSOR",
      });
      expect(findManyMock).not.toHaveBeenCalled();
    });

    it("pages by (createdAt desc, id desc): the keyset where ties on createdAt break by id", async () => {
      const cursorCreatedAt = new Date("2026-06-01T00:00:00.000Z");
      const cursor = encodePostsCursor(cursorCreatedAt, "media-050");
      findManyMock.mockResolvedValue([]);

      await GET(getRequest(`cursor=${encodeURIComponent(cursor)}`));

      expect(findManyMock).toHaveBeenCalledWith({
        where: {
          workspaceId: "ws-1",
          deletedAt: null,
          OR: [
            { createdAt: { lt: cursorCreatedAt } },
            { createdAt: cursorCreatedAt, id: { lt: "media-050" } },
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 61,
        select: expect.any(Object),
      });
    });

    it("keeps the workspace + deletedAt scope when a cursor is present (no cross-tenant paging)", async () => {
      getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ workspaceId: "ws-other" }));
      findManyMock.mockResolvedValue([]);
      const cursor = encodePostsCursor(new Date("2026-06-01T00:00:00.000Z"), "media-050");

      await GET(getRequest(`cursor=${encodeURIComponent(cursor)}`, "ws-other"));

      expect(findManyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ workspaceId: "ws-other", deletedAt: null }),
        }),
      );
    });

    it("treats an empty cursor param as the first page (no keyset predicate)", async () => {
      findManyMock.mockResolvedValue([]);

      const response = await GET(getRequest("cursor="));

      expect(response.status).toBe(200);
      expect(findManyMock).toHaveBeenCalledWith(
        expect.objectContaining({ where: { workspaceId: "ws-1", deletedAt: null } }),
      );
    });

    it("never issues a COUNT — 'more pages' comes from take: limit + 1 alone", async () => {
      findManyMock.mockResolvedValue(makeRows(61));

      await GET(getRequest());

      expect(countMock).not.toHaveBeenCalled();
      expect(findManyMock).toHaveBeenCalledTimes(1);
    });
  });
});
