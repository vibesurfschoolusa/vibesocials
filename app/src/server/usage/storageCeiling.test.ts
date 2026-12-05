import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// R105-B item 1: one customer could fill Vercel Blob for every customer. The
// service's stored total is read from the database and compared with a
// ceiling; uploads to self-serve workspaces stop at 70% of it.

const m = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  memberFindMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => m.queryRaw(...args),
    workspaceMember: { findMany: (...args: unknown[]) => m.memberFindMany(...args) },
    workspace: { findUnique: (...args: unknown[]) => m.workspaceFindUnique(...args) },
  },
}));
// The operator notice runs for real (its hour and its day's cap); only the email is mocked.
vi.mock("@/server/notifications/email", () => ({ sendEmail: (...args: unknown[]) => m.sendEmail(...args) }));

import { UPLOAD_COUNT_WINDOW_MS } from "@/app/api/upload/uploadBudget";
import { logger } from "@/lib/logger";
import { SIGNED_IN_UPLOAD_MIN_AGE_MS } from "@/server/jobs/orphanBlobSweep";
import { resetOperatorNoticesForTest } from "@/server/notifications/operatorNotice";

import {
  DEFAULT_BLOB_STORAGE_LIMIT_BYTES,
  SERVICE_STORAGE_FULL_CODE,
  SERVICE_STORAGE_FULL_LINK_MESSAGE,
  SERVICE_STORAGE_FULL_MESSAGE,
  SERVICE_STORAGE_READ_BOUND_MS,
  STORAGE_COUNT_WINDOW_MS,
  blobStorageLimitBytes,
  readServiceStorage,
  resetServiceStorageCacheForTest,
  serviceStorageLine,
  serviceStorageRefusal,
  storageHighNotice,
  storageIsHigh,
} from "./storageCeiling";

const NOW = new Date("2026-12-05T12:00:00Z");
const OLD = new Date("2026-10-01T00:00:00Z");
const MB = 1_000_000;

/** The SQL text of a $queryRaw call (a tagged template: its strings first). */
const sqlOf = (call: unknown[]) => (call[0] as readonly string[]).join("?");
const isCounterQuery = (call: unknown[]) => sqlOf(call).includes("RateLimitEntry");

/**
 * What the two reads answer. `settled`: live media registered before the
 * window; `kib`: the upload day counters kept for the window (signed-in and
 * the client links alike, R106-L).
 */
function store(parts: { settled?: number; kib?: number }) {
  m.queryRaw.mockImplementation(async (...call: unknown[]) =>
    isCounterQuery(call) ? [{ kib: BigInt(parts.kib ?? 0) }] : [{ settled: BigInt(parts.settled ?? 0) }],
  );
}

/** A total of `bytes`, all of it in settled media. */
function totals(bytes: number) {
  store({ settled: bytes });
}

function selfServe() {
  m.memberFindMany.mockResolvedValue([{ user: { email: "ana@example.com", emailVerifiedAt: OLD } }]);
  m.workspaceFindUnique.mockResolvedValue({ billingExempt: false });
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  vi.unstubAllEnvs();
  vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  resetOperatorNoticesForTest();
  resetServiceStorageCacheForTest();
  m.sendEmail.mockResolvedValue(true);
  selfServe();
  totals(100 * MB);
  warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("blobStorageLimitBytes", () => {
  it("is Hobby's 1 GB when BLOB_STORAGE_LIMIT_BYTES is unset", () => {
    expect(DEFAULT_BLOB_STORAGE_LIMIT_BYTES).toBe(1_000_000_000);
    expect(blobStorageLimitBytes({})).toBe(1_000_000_000);
  });

  it("takes a whole number of bytes when it is set", () => {
    expect(blobStorageLimitBytes({ BLOB_STORAGE_LIMIT_BYTES: "5000000000" })).toBe(5_000_000_000);
    expect(blobStorageLimitBytes({ BLOB_STORAGE_LIMIT_BYTES: " 2000000000 " })).toBe(2_000_000_000);
  });

  it("falls back to 1 GB when the value can't be read as bytes", () => {
    for (const value of ["abc", "0", "-5", "1.5", "5GB", "", "99999999999999999999"]) {
      expect(blobStorageLimitBytes({ BLOB_STORAGE_LIMIT_BYTES: value })).toBe(1_000_000_000);
    }
  });
});

describe("readServiceStorage", () => {
  const windowStartOf = (now: Date) => new Date(now.getTime() - STORAGE_COUNT_WINDOW_MS);
  const rowsCalls = () => m.queryRaw.mock.calls.filter((call) => !isCounterQuery(call));
  const counterCalls = () => m.queryRaw.mock.calls.filter((call) => isCounterQuery(call));

  it("the window is the orphan sweep's wait for a signed-in upload plus a day", () => {
    expect(STORAGE_COUNT_WINDOW_MS).toBe(SIGNED_IN_UPLOAD_MIN_AGE_MS + 24 * 60 * 60 * 1000);
    expect(UPLOAD_COUNT_WINDOW_MS).toBe(STORAGE_COUNT_WINDOW_MS);
  });

  it("counts uploads that were never registered: the day counters' bytes", async () => {
    // 250,000 KiB signed today and never registered: no media row at all.
    store({ kib: 250_000 });
    await expect(readServiceStorage(NOW)).resolves.toEqual({
      storedBytes: 250_000 * 1024,
      limitBytes: DEFAULT_BLOB_STORAGE_LIMIT_BYTES,
    });
    // The counters kept are read by their expiry: the signed-in ones live for
    // the window, the /u ones until the end of their day.
    const [call] = counterCalls();
    expect(sqlOf(call)).toContain(":upload/bytes-day:");
    expect(sqlOf(call)).toContain(":upload-link/bytes-day:");
    expect(call).toContainEqual(NOW);
  });

  it("counts media rows registered before the window once, by their size", async () => {
    store({ settled: 400 * MB });
    await expect(readServiceStorage(NOW)).resolves.toMatchObject({ storedBytes: 400 * MB });
    const [call] = rowsCalls();
    expect(sqlOf(call)).toMatch(/"createdAt" < \?/);
    expect(call).toContainEqual(windowStartOf(NOW));
  });

  it("a row registered inside the window, signed in or through a client link, is counted only through its upload's counter", async () => {
    // 300 MB uploaded and registered yesterday: its counter holds it (an upper
    // bound), and the rows read takes only rows from before the window.
    store({ settled: 100 * MB, kib: 300_000 });
    await expect(readServiceStorage(NOW)).resolves.toMatchObject({ storedBytes: 100 * MB + 300_000 * 1024 });
    // R106-L: the client links' counters are kept for the window too, so no
    // rule reads their rows inside it any more.
    const rowsSql = sqlOf(rowsCalls()[0]);
    expect(rowsSql).not.toContain("/ul/");
    expect(rowsSql).not.toMatch(/"createdAt" >= /);
  });

  it("keeps the rows' sums a minute, and reads the counters every time", async () => {
    store({ settled: 400 * MB, kib: 0 });
    await readServiceStorage(NOW);
    store({ settled: 999 * MB, kib: 1024 });
    await expect(readServiceStorage(new Date(NOW.getTime() + 59_000))).resolves.toMatchObject({
      storedBytes: 400 * MB + 1024 * 1024,
    });
    expect(rowsCalls()).toHaveLength(1);
    expect(counterCalls()).toHaveLength(2);
    await expect(readServiceStorage(new Date(NOW.getTime() + 61_000))).resolves.toMatchObject({
      storedBytes: 999 * MB + 1024 * 1024,
    });
  });

  it("reads the ceiling from the environment", async () => {
    vi.stubEnv("BLOB_STORAGE_LIMIT_BYTES", "100000000000");
    await expect(readServiceStorage(NOW)).resolves.toMatchObject({ limitBytes: 100_000_000_000 });
  });

  it("answers null, logged once, when the total can't be read", async () => {
    m.queryRaw.mockRejectedValue(new Error("db down"));
    await expect(readServiceStorage(NOW)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it(
    "answers null within its bound, logged once, when the read hangs",
    async () => {
      let rejectLate!: (error: Error) => void;
      m.queryRaw.mockReturnValue(new Promise((_, reject) => (rejectLate = reject)));
      const started = Date.now();
      await expect(readServiceStorage(NOW)).resolves.toBeNull();
      expect(Date.now() - started).toBeLessThan(SERVICE_STORAGE_READ_BOUND_MS + 500);
      // The hung read failing later is not a second line.
      rejectLate(new Error("late"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(warn).toHaveBeenCalledTimes(1);
    },
    5_000,
  );
});

describe("storageIsHigh", () => {
  it("is false at 69% and true from 70%", () => {
    expect(storageIsHigh({ storedBytes: 690 * MB, limitBytes: 1_000 * MB })).toBe(false);
    expect(storageIsHigh({ storedBytes: 700 * MB, limitBytes: 1_000 * MB })).toBe(true);
  });
});

describe("serviceStorageRefusal", () => {
  // Fix round 2: the routes add the file to its day counter first, so the total holds it.
  it("lets a file through while the total, this file in it, stays at or under 70%", async () => {
    totals(700 * MB);
    await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.toBeNull();
  });

  it("refuses a file that would take the total past 70% in a self-serve workspace, and tells the operator", async () => {
    totals(710 * MB);
    const refusal = await serviceStorageRefusal("ws-1", "signed-in", NOW);
    expect(refusal).toEqual({ error: SERVICE_STORAGE_FULL_MESSAGE, code: SERVICE_STORAGE_FULL_CODE });
    expect(SERVICE_STORAGE_FULL_MESSAGE).toMatch(/We've been told/);
    expect(SERVICE_STORAGE_FULL_MESSAGE).toMatch(/already in Media/);
    // R106-L M1: nothing promised that may not happen (no files are removed by us).
    expect(SERVICE_STORAGE_FULL_MESSAGE).not.toMatch(/making room|will be|soon/i);
    expect(SERVICE_STORAGE_FULL_MESSAGE).toMatch(/try again later/i);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: "service-storage-full", workspaceId: "ws-1" }),
    );
    expect(m.sendEmail).toHaveBeenCalledTimes(1);
    expect(m.sendEmail.mock.calls[0][0].subject).toContain("storage");
    expect(m.sendEmail.mock.calls[0][0].html).toContain("Notice: storage-high.");
  });

  it("refuses a client link's file with the link's own sentence", async () => {
    totals(710 * MB);
    await expect(serviceStorageRefusal("ws-1", "link", NOW)).resolves.toEqual({
      error: SERVICE_STORAGE_FULL_LINK_MESSAGE,
      code: SERVICE_STORAGE_FULL_CODE,
    });
    expect(SERVICE_STORAGE_FULL_LINK_MESSAGE).not.toMatch(/Media/);
    expect(SERVICE_STORAGE_FULL_LINK_MESSAGE).not.toMatch(/making room|will be|soon/i);
    expect(SERVICE_STORAGE_FULL_LINK_MESSAGE).toMatch(/another way/);
  });

  it("never refuses a workspace the operator owns", async () => {
    totals(990 * MB);
    m.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: OLD } }]);
    await expect(serviceStorageRefusal("ws-ops", "signed-in", NOW)).resolves.toBeNull();
    expect(m.queryRaw).not.toHaveBeenCalled();
  });

  it("never refuses an Exempt workspace", async () => {
    totals(990 * MB);
    m.workspaceFindUnique.mockResolvedValue({ billingExempt: true });
    await expect(serviceStorageRefusal("ws-exempt", "link", NOW)).resolves.toBeNull();
    expect(m.queryRaw).not.toHaveBeenCalled();
  });

  it("lets the file through when the total can't be read", async () => {
    m.queryRaw.mockRejectedValue(new Error("db down"));
    await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.toBeNull();
  });

  it("lets the file through when the workspace can't be read", async () => {
    totals(990 * MB);
    m.memberFindMany.mockRejectedValue(new Error("db down"));
    await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.toBeNull();
  });

  it(
    "lets the file through within the bound when the total read hangs",
    async () => {
      m.queryRaw.mockReturnValue(new Promise(() => {}));
      const started = Date.now();
      await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.toBeNull();
      expect(Date.now() - started).toBeLessThan(SERVICE_STORAGE_READ_BOUND_MS + 500);
    },
    5_000,
  );

  it("tells the operator once for many refusals (the notice's hour and its cap)", async () => {
    totals(800 * MB);
    for (let i = 0; i < 5; i += 1) {
      await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.not.toBeNull();
    }
    expect(m.sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe("the storage-high notice", () => {
  it("gives the total, the ceiling and what to do", () => {
    const [subject, lines] = storageHighNotice({ storedBytes: 720 * MB, limitBytes: 1_000 * MB });
    expect(subject).toBe("File storage is at 72% of its ceiling");
    const text = lines.join("\n");
    expect(text).toContain("720 MB of the 1.0 GB ceiling");
    expect(text).toContain("BLOB_STORAGE_LIMIT_BYTES");
    expect(text).toContain("docs/OPERATING.md");
    expect(text).toMatch(/30 days/);
    // R106-L M1: what is true: pausing stops uploads and frees nothing.
    expect(text).toMatch(/frees nothing/);
    expect(text).not.toMatch(/pause any abuse/);
  });
});

describe("docs/OPERATING.md, where the notice sends the operator", () => {
  const doc = readFileSync(fileURLToPath(new URL("../../../../docs/OPERATING.md", import.meta.url)), "utf8");

  it("has the section the notice names, with the variable and Vercel's walls", () => {
    const start = doc.indexOf("## File storage is filling");
    expect(start).toBeGreaterThanOrEqual(0);
    const section = doc.slice(start, doc.indexOf("\n## ", start + 1));
    expect(section).toContain("BLOB_STORAGE_LIMIT_BYTES");
    expect(section).toContain("30 days");
    expect(section).toContain("service-storage-full");
  });

  // R106-L M1: the steps say what is true after abuse.
  it("says pausing frees nothing, to ask the owner citing section 5, and where room can come from", () => {
    const start = doc.indexOf("## File storage is filling");
    const section = doc.slice(start, doc.indexOf("\n## ", start + 1));
    expect(section).toContain("it frees nothing");
    expect(section).toContain("section 5");
    expect(section).toContain("a change to the Terms and a tool");
    expect(section).toContain("30 days after its last use");
    expect(section).toContain("up to about 30 hours");
    expect(section).not.toContain("deleted after a day");
  });

  it("lists storage-high among the notices, with what to do", () => {
    expect(doc).toMatch(/^\| `storage-high` \|.*\| See "File storage is filling" below\./m);
  });
});

describe("serviceStorageLine (/admin)", () => {
  it("shows the total against the ceiling", () => {
    expect(serviceStorageLine({ storedBytes: 712 * MB, limitBytes: 1_000 * MB })).toBe(
      "File storage, all workspaces: 712 MB of the 1.0 GB ceiling (71%). From 70%, uploads to self-serve workspaces are refused.",
    );
  });

  it("says when the total couldn't be read", () => {
    expect(serviceStorageLine(null)).toBe("File storage, all workspaces: couldn't be read just now. Reload the page to try again.");
  });
});
