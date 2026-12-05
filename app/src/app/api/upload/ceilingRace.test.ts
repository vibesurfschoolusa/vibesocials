import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// R105-B fix round 2: token requests sent at once must not pass the storage
// ceiling together. Each request adds its file to its day counter first (the
// atomic add), then reads the total, which includes every counter, so two
// racing requests see each other. Here the real day counters, the real
// ceiling and both real routes run over an in-memory RateLimitEntry table.
// R106-L fix round 2: the total is the sweep's measurement (a row of that
// table) plus the counters counted since the measurement's UTC day.

type Row = { key: string; count: number; expiresAt: Date };

const h = vi.hoisted(() => ({
  rows: new Map<string, { key: string; count: number; expiresAt: Date }>(),
  getWorkspaceContext: vi.fn(),
  notify: vi.fn(),
  /** Fix round 3: run while the counters are read (the clock passing midnight). */
  onCounterRead: null as null | (() => void),
}));

/** Let other requests run between two store calls, as a database round trip does. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

function apply(row: Row, data: Record<string, unknown>): Row {
  const next = { ...row };
  for (const [field, value] of Object.entries(data)) {
    if (field === "count" && typeof value === "object" && value !== null) {
      const change = value as { increment?: number; decrement?: number };
      next.count += (change.increment ?? 0) - (change.decrement ?? 0);
    } else {
      (next as Record<string, unknown>)[field] = value;
    }
  }
  return next;
}

function matches(row: Row | undefined, where: { key: string; count?: { gte?: number; gt?: number } }): row is Row {
  if (!row) return false;
  if (where.count?.gte !== undefined && row.count < where.count.gte) return false;
  if (where.count?.gt !== undefined && row.count <= where.count.gt) return false;
  return true;
}

vi.mock("@/lib/db", () => ({
  prisma: {
    rateLimitEntry: {
      upsert: async ({ where, create, update }: { where: { key: string }; create: Row; update: Record<string, unknown> }) => {
        await turn();
        const existing = h.rows.get(where.key);
        const row = existing ? apply(existing, update) : { ...create };
        h.rows.set(where.key, row);
        return { ...row };
      },
      update: async ({ where, data }: { where: { key: string }; data: Record<string, unknown> }) => {
        await turn();
        const row = apply(h.rows.get(where.key)!, data);
        h.rows.set(where.key, row);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: { key: string; count?: { gte?: number; gt?: number } }; data: Record<string, unknown> }) => {
        await turn();
        const row = h.rows.get(where.key);
        if (!matches(row, where)) return { count: 0 };
        h.rows.set(where.key, apply(row, data));
        return { count: 1 };
      },
      findUnique: async ({ where }: { where: { key: string } }) => {
        await turn();
        return h.rows.get(where.key) ?? null;
      },
      deleteMany: async ({ where }: { where: { key: string } }) => {
        await turn();
        return { count: h.rows.delete(where.key) ? 1 : 0 };
      },
    },
    $queryRaw: async (strings: readonly string[], ...values: unknown[]) => {
      await turn();
      // Fix round 3: media rows stored outside the sweep's places (none here).
      if (strings.join("?").includes('FROM "MediaItem"')) return [{ bytes: BigInt(0) }];
      if (!strings.join("?").includes("RateLimitEntry")) throw new Error("unexpected query");
      h.onCounterRead?.();
      // The counters not yet expired, of the measurement's UTC day or later (the key ends in the day).
      const [now, fromDay] = values as [Date, number];
      let kib = 0;
      for (const row of h.rows.values()) {
        const isCounter = row.key.includes(":upload/bytes-day:") || row.key.includes(":upload-link/bytes-day:");
        const day = Number(row.key.split(":").pop());
        if (isCounter && row.expiresAt.getTime() > now.getTime() && day >= fromDay) kib += row.count;
      }
      return [{ kib: BigInt(kib) }];
    },
    workspaceMember: {
      findMany: async () => [{ user: { email: "ana@example.com", emailVerifiedAt: new Date("2026-10-01T00:00:00Z") } }],
    },
    workspace: { findUnique: async () => ({ billingExempt: false }) },
  },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: h.getWorkspaceContext }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@vercel/blob/client", () => ({
  handleUpload: async () => ({ type: "blob.generate-client-token", clientToken: "tok" }),
}));
vi.mock("@/server/usage/workspaceUsage", () => ({ checkStorageLimit: async () => null }));
vi.mock("@/server/uploadLink", () => ({
  findActiveUploadLink: async () => ({ id: "link-1", workspaceId: "ws-1", createdById: "owner-1", workspaceName: "Surf Co" }),
}));
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperatorAfterResponse: h.notify,
}));

import { makeWorkspaceContext } from "../__test-helpers__/workspaceContextMock";
import {
  STORAGE_MEASUREMENT_KEY,
  STORAGE_MEASUREMENT_ROW_KEEP_MS,
  readServiceStorage,
  recordStorageMeasurement,
} from "@/server/usage/storageCeiling";

import { consumeUploadLinkDayBytes } from "../upload-link/[token]/upload/linkBytes";

import { POST as linkPost } from "../upload-link/[token]/upload/route";
import { POST } from "./route";

const MB = 1024 * 1024;
const FILE = 50 * MB;
/** 70% of the default 1,000,000,000-byte ceiling. */
const HIGH = 700_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function signedInRequest(): Request {
  return new Request("http://localhost/api/upload?workspaceId=ws-1", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "blob.generate-client-token",
      payload: { pathname: "1731600000000-ab12cd34-cat.png", clientPayload: JSON.stringify({ size: FILE }), multipart: false },
    }),
  });
}

function linkRequest(): Promise<Response> {
  const request = new Request(`http://localhost/api/upload-link/${"T".repeat(43)}/upload`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify({
      type: "blob.generate-client-token",
      payload: { pathname: "IMG_1.jpg", clientPayload: JSON.stringify({ contentType: "image/jpeg", size: FILE }), multipart: false },
    }),
  });
  return linkPost(request, { params: Promise.resolve({ token: "T".repeat(43) }) });
}

/** The sweep's measurement, as recordStorageMeasurement writes it. */
function setMeasurement(bytes: number, at: number) {
  h.rows.set(STORAGE_MEASUREMENT_KEY, {
    key: STORAGE_MEASUREMENT_KEY,
    count: Math.ceil(bytes / 1024),
    expiresAt: new Date(at + STORAGE_MEASUREMENT_ROW_KEEP_MS),
  });
}
let measuredBytes = 0;

const counterBytes = (fragment: string) =>
  [...h.rows.values()].filter((row) => row.key.includes(fragment)).reduce((sum, row) => sum + row.count, 0) * 1024;

beforeEach(() => {
  h.rows.clear();
  // 500 MB measured this morning: room for 200 MB under 70%, so at most 3 files of 50 MiB.
  measuredBytes = 500_000_000;
  setMeasurement(measuredBytes, Date.now() - 60 * 60 * 1000);
  h.notify.mockReset();
  h.notify.mockResolvedValue(undefined);
  const context = makeWorkspaceContext();
  h.getWorkspaceContext.mockResolvedValue({ ...context, user: { ...context.user, emailVerifiedAt: new Date("2026-10-01T00:00:00Z") } });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("the storage ceiling under requests sent at once", () => {
  it("signed in: of 10 files sent together, only what fits under 70% passes; the refused ones' bytes are given back", async () => {
    const answers = await Promise.all(Array.from({ length: 10 }, () => POST(signedInRequest())));

    const passed = answers.filter((answer) => answer.status === 200).length;
    const refused = answers.filter((answer) => answer.status === 403).length;
    expect(passed + refused).toBe(10);
    expect(measuredBytes + passed * FILE).toBeLessThanOrEqual(HIGH);
    expect(refused).toBeGreaterThanOrEqual(7);
    // The day allowance holds exactly the files that passed: a refusal left it as it was.
    expect(counterBytes(":upload/bytes-day:")).toBe(passed * FILE);
  });

  it("the client link: the same, with the link's day given back for each refused file", async () => {
    const answers = await Promise.all(Array.from({ length: 10 }, () => linkRequest()));

    const passed = answers.filter((answer) => answer.status === 200).length;
    expect(answers.every((answer) => answer.status === 200 || answer.status === 403)).toBe(true);
    expect(measuredBytes + passed * FILE).toBeLessThanOrEqual(HIGH);
    expect(counterBytes(":upload-link/bytes-day:")).toBe(passed * FILE);
  });

  // Fix round 3: counted at 23:59:59.900 UTC, refused at 00:00:00.300: the
  // bytes go back to the day they were counted on, not the new day.
  describe("across midnight UTC", () => {
    const COUNTED = Date.UTC(2026, 11, 5, 23, 59, 59, 900);
    const REFUSED = Date.UTC(2026, 11, 6, 0, 0, 0, 300);
    const yesterday = Math.floor(COUNTED / DAY_MS);
    const today = yesterday + 1;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(COUNTED);
      setMeasurement(690_000_000, COUNTED - 60 * 60 * 1000);
      // The total is read after midnight: the clock moves while it is read.
      h.onCounterRead = () => vi.setSystemTime(REFUSED);
    });

    afterEach(() => {
      h.onCounterRead = null;
      vi.useRealTimers();
    });

    it("signed in: yesterday's counter goes back to what it was, today's is untouched", async () => {
      const key = (day: number) => `user-1:upload/bytes-day:${day}`;
      h.rows.set(key(yesterday), { key: key(yesterday), count: 1000, expiresAt: new Date((yesterday + 9) * DAY_MS) });
      h.rows.set(key(today), { key: key(today), count: 500, expiresAt: new Date((today + 9) * DAY_MS) });

      expect((await POST(signedInRequest())).status).toBe(403);

      expect(h.rows.get(key(yesterday))?.count).toBe(1000);
      expect(h.rows.get(key(today))?.count).toBe(500);
    });

    it("the client link: the same for the link's bytes", async () => {
      const key = (day: number) => `upload-link:link-1:upload-link/bytes-day:${day}`;
      h.rows.set(key(yesterday), { key: key(yesterday), count: 1000, expiresAt: new Date((yesterday + 1) * DAY_MS) });
      h.rows.set(key(today), { key: key(today), count: 500, expiresAt: new Date((today + 1) * DAY_MS) });

      expect((await linkRequest()).status).toBe(403);

      expect(h.rows.get(key(yesterday))?.count).toBe(1000);
      expect(h.rows.get(key(today))?.count).toBe(500);
    });
  });

  it("a refusal on its own leaves the person's day as it was", async () => {
    setMeasurement(690_000_000, Date.now() - 60 * 60 * 1000);
    const bucket = Math.floor(Date.now() / DAY_MS);
    h.rows.set(`user-1:upload/bytes-day:${bucket}`, { key: `user-1:upload/bytes-day:${bucket}`, count: 1000, expiresAt: new Date(Date.now() + 9 * DAY_MS) });

    const answer = await POST(signedInRequest());

    expect(answer.status).toBe(403);
    expect(h.rows.get(`user-1:upload/bytes-day:${bucket}`)?.count).toBe(1000);
  });
});

// R106-L fix round 2: a token counts the size its page declared, whether or
// not a file ever arrives. It counts only until the next measurement, which
// sees what is really stored; a file that never arrived is not in it.
describe("a token that never uploads", () => {
  const total = async (at: number) => {
    const reading = await readServiceStorage(new Date(at));
    return reading?.measured ? reading.storage.storedBytes : undefined;
  };

  it("counts only until the next measurement", async () => {
    setMeasurement(0, Date.UTC(2026, 11, 5, 6, 25));
    expect((await consumeUploadLinkDayBytes("link-1", 600 * MB, Date.UTC(2026, 11, 5, 10, 0))).allowed).toBe(true);
    const signed = Math.ceil((600 * MB) / 1024) * 1024;

    await expect(total(Date.UTC(2026, 11, 5, 12, 0))).resolves.toBe(signed);
    // Still counted after midnight while that measurement is the latest.
    await expect(total(Date.UTC(2026, 11, 6, 0, 1))).resolves.toBe(signed);

    // The next sweep lists the store: the file never arrived, so it is not there.
    await recordStorageMeasurement({ totalBytes: 0, startedAt: new Date(Date.UTC(2026, 11, 6, 6, 25)) });
    await expect(total(Date.UTC(2026, 11, 6, 7, 0))).resolves.toBe(0);
  });
});
