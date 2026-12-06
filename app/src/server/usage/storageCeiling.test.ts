import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// R105-B item 1: one customer could fill Vercel Blob for every customer.
// R106-L fix round 2: the total is MEASURED: the daily orphan sweep sums every
// stored file's size and records it; the ceiling adds the upload counters
// counted since that measurement's UTC day. Uploads to self-serve workspaces
// stop at 70% of the ceiling.

const m = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
  memberFindMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => m.queryRaw(...args),
    rateLimitEntry: {
      findUnique: (...args: unknown[]) => m.findUnique(...args),
      upsert: (...args: unknown[]) => m.upsert(...args),
    },
    workspaceMember: { findMany: (...args: unknown[]) => m.memberFindMany(...args) },
    workspace: { findUnique: (...args: unknown[]) => m.workspaceFindUnique(...args) },
  },
}));
// The operator notice runs for real (its hour and its day's cap); only the email is mocked.
vi.mock("@/server/notifications/email", () => ({ sendEmail: (...args: unknown[]) => m.sendEmail(...args) }));

import { STORAGE_MEASUREMENT_MAX_AGE_MS } from "@/app/api/upload/uploadBudget";
import { logger } from "@/lib/logger";
import { resetOperatorNoticesForTest } from "@/server/notifications/operatorNotice";

import {
  DEFAULT_BLOB_STORAGE_LIMIT_BYTES,
  SERVICE_STORAGE_FULL_CODE,
  SERVICE_STORAGE_FULL_LINK_MESSAGE,
  SERVICE_STORAGE_FULL_MESSAGE,
  SERVICE_STORAGE_READ_BOUND_MS,
  STORAGE_MEASUREMENT_KEY,
  STORAGE_MEASUREMENT_ROW_KEEP_MS,
  blobStorageLimitBytes,
  readServiceStorage,
  recordStorageMeasurement,
  serviceStorageLine,
  serviceStorageRefusal,
  storageHighNotice,
  storageIsHigh,
  storageUnmeasuredNotice,
} from "./storageCeiling";

const NOW = new Date("2026-12-05T12:00:00Z");
/** This morning's sweep. */
const MEASURED_AT = new Date("2026-12-05T00:01:00Z");
const OLD = new Date("2026-10-01T00:00:00Z");
const MB = 1_000_000;
const HOUR = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR;

/** The SQL text of a $queryRaw call (a tagged template: its strings first). */
const sqlOf = (call: unknown[]) => (call[0] as readonly string[]).join("?");

/** The measurement row as recordStorageMeasurement writes it: KiB, and its time in the expiry. */
function measured(bytes: number, at: Date = MEASURED_AT) {
  m.findUnique.mockResolvedValue({ count: Math.ceil(bytes / 1024), expiresAt: new Date(at.getTime() + STORAGE_MEASUREMENT_ROW_KEEP_MS) });
}

/** The bytes a measurement of `bytes` reads back as (rounded up to whole KiB). */
const asStored = (bytes: number) => Math.ceil(bytes / 1024) * 1024;

/** The upload counters since the measurement's day, in KiB. */
function counters(kib: number) {
  m.queryRaw.mockResolvedValue([{ kib: BigInt(kib) }]);
}

/** A total of `bytes`: this morning's measurement, no uploads since. */
function totals(bytes: number) {
  measured(bytes);
  counters(0);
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
  m.sendEmail.mockResolvedValue(true);
  m.upsert.mockResolvedValue({});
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

describe("recordStorageMeasurement (the sweep's write)", () => {
  it("keeps the total in KiB and its time in one long-lived row the rate limiter's clean-up leaves alone", async () => {
    await recordStorageMeasurement({ totalBytes: 600 * MB, startedAt: MEASURED_AT });
    const expiresAt = new Date(MEASURED_AT.getTime() + STORAGE_MEASUREMENT_ROW_KEEP_MS);
    const kib = Math.ceil((600 * MB) / 1024);
    expect(m.upsert).toHaveBeenCalledWith({
      where: { key: STORAGE_MEASUREMENT_KEY },
      create: { key: STORAGE_MEASUREMENT_KEY, count: kib, expiresAt },
      update: { count: kib, expiresAt },
    });
    // The clean-up deletes only rows whose expiry has passed; the next sweep replaces this one daily.
    expect(STORAGE_MEASUREMENT_ROW_KEEP_MS).toBeGreaterThanOrEqual(365 * DAY_MS);
  });

  // Fix round 3: the sweep lists four places; media stored elsewhere (Media
  // uploads before 2026-07-11 at `<userId>/<ts>-<name>`) is added from its rows.
  describe("live media rows stored outside the four measured places", () => {
    const HOST = "https://store1.public.blob.vercel-storage.com";
    /** SQL LIKE, as Postgres applies it, for the patterns the query is given. */
    const like = (pattern: string, value: string) =>
      new RegExp(`^${pattern.split("%").map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join(".*")}$`).test(value);
    /** Whether the query's patterns take this stored address. */
    function counted(address: string): boolean {
      const [call] = m.queryRaw.mock.calls;
      const [include, ...exclude] = call.slice(1) as string[];
      return like(include, address) && !exclude.some((pattern) => like(pattern, address));
    }

    beforeEach(() => {
      m.queryRaw.mockResolvedValue([{ bytes: BigInt(250 * MB) }]);
    });

    it("adds their sizes to the listed total, one SQL sum", async () => {
      await recordStorageMeasurement({ totalBytes: 600 * MB, startedAt: MEASURED_AT });
      expect(m.queryRaw).toHaveBeenCalledTimes(1);
      expect(m.upsert.mock.calls[0][0].create.count).toBe(Math.ceil((850 * MB) / 1024));
    });

    it("counts an old <userId>/ row, never a row in a measured place, never a deleted one", async () => {
      await recordStorageMeasurement({ totalBytes: 0, startedAt: MEASURED_AT });
      expect(counted(`${HOST}/user_abc123/1720000000000-photo.jpg`)).toBe(true);
      // The sweep already listed these: counting the row too would count them twice.
      expect(counted(`${HOST}/1731600000000-ab12cd34-cat.png`)).toBe(false);
      expect(counted(`${HOST}/ul/link-1/0123456789abcdef-IMG_1.jpg`)).toBe(false);
      expect(counted(`${HOST}/covers/ws-1/c.jpg`)).toBe(false);
      expect(counted(`${HOST}/logos/0123456789abcdef0123456789abcdef.png`)).toBe(false);
      expect(sqlOf(m.queryRaw.mock.calls[0])).toContain('"deletedAt" IS NULL');
    });

    it("records nothing when that sum can't be read (the previous measurement stays)", async () => {
      m.queryRaw.mockRejectedValue(new Error("db down"));
      await recordStorageMeasurement({ totalBytes: 600 * MB, startedAt: MEASURED_AT });
      expect(m.upsert).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  it("never throws: a failed write is logged and the old measurement stays", async () => {
    m.upsert.mockRejectedValue(new Error("db down"));
    await expect(recordStorageMeasurement({ totalBytes: MB, startedAt: MEASURED_AT })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("readServiceStorage", () => {
  it("is the latest measurement plus the upload counters counted since its UTC day", async () => {
    measured(400 * MB);
    counters(250_000);
    await expect(readServiceStorage(NOW)).resolves.toEqual({
      measured: true,
      storage: {
        storedBytes: asStored(400 * MB) + 250_000 * 1024,
        limitBytes: DEFAULT_BLOB_STORAGE_LIMIT_BYTES,
        measuredAt: MEASURED_AT,
      },
    });
    const [call] = m.queryRaw.mock.calls;
    // Signed-in and client link counters alike, from the measurement's day on (that day whole).
    expect(sqlOf(call)).toContain(":upload/bytes-day:");
    expect(sqlOf(call)).toContain(":upload-link/bytes-day:");
    expect(call).toContain(Math.floor(MEASURED_AT.getTime() / DAY_MS));
    expect(m.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { key: STORAGE_MEASUREMENT_KEY } }));
  });

  it("a measurement up to 48 hours old is used", async () => {
    measured(400 * MB, new Date(NOW.getTime() - STORAGE_MEASUREMENT_MAX_AGE_MS));
    await expect(readServiceStorage(NOW)).resolves.toMatchObject({ measured: true });
    expect(STORAGE_MEASUREMENT_MAX_AGE_MS).toBe(48 * HOUR);
  });

  it("one older than 48 hours is not: not measured, with when it last was", async () => {
    const at = new Date(NOW.getTime() - STORAGE_MEASUREMENT_MAX_AGE_MS - 1);
    measured(400 * MB, at);
    await expect(readServiceStorage(NOW)).resolves.toEqual({ measured: false, lastMeasuredAt: at });
    expect(m.queryRaw).not.toHaveBeenCalled();
  });

  it("none at all (the first day, before the first sweep): not measured", async () => {
    m.findUnique.mockResolvedValue(null);
    await expect(readServiceStorage(NOW)).resolves.toEqual({ measured: false, lastMeasuredAt: null });
  });

  it("reads the ceiling from the environment", async () => {
    vi.stubEnv("BLOB_STORAGE_LIMIT_BYTES", "100000000000");
    await expect(readServiceStorage(NOW)).resolves.toMatchObject({ storage: { limitBytes: 100_000_000_000 } });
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
      m.findUnique.mockReturnValue(new Promise((_, reject) => (rejectLate = reject)));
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
    expect(storageIsHigh({ storedBytes: 690 * MB, limitBytes: 1_000 * MB, measuredAt: MEASURED_AT })).toBe(false);
    expect(storageIsHigh({ storedBytes: 700 * MB, limitBytes: 1_000 * MB, measuredAt: MEASURED_AT })).toBe(true);
  });
});

describe("serviceStorageRefusal", () => {
  // Fix round 2: the routes add the file to its day counter first, so the total holds it.
  it("lets a file through while the total, this file in it, stays at or under 70%", async () => {
    totals(699 * MB);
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
  });

  it("never refuses an Exempt workspace", async () => {
    totals(990 * MB);
    m.workspaceFindUnique.mockResolvedValue({ billingExempt: true });
    await expect(serviceStorageRefusal("ws-exempt", "link", NOW)).resolves.toBeNull();
  });

  // R124-F item 2: every client workspace is the operator's, and a client link
  // takes 20 GB a day, so their uploads must also tell the operator at 70%.
  describe("an upload to the operator's or an Exempt workspace (never refused)", () => {
    const operatorOwned = () =>
      m.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: OLD } }]);

    it("that takes the total to 70% or more is let through and sends storage-high once", async () => {
      operatorOwned();
      totals(710 * MB);
      for (let i = 0; i < 3; i += 1) {
        await expect(serviceStorageRefusal("ws-ops", "link", NOW)).resolves.toBeNull();
      }
      expect(m.sendEmail).toHaveBeenCalledTimes(1);
      expect(m.sendEmail.mock.calls[0][0].subject).toContain("File storage is at 71% of its ceiling");
      expect(m.sendEmail.mock.calls[0][0].html).toContain("Notice: storage-high.");
      expect(warn).not.toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ reason: "service-storage-full" }));
    });

    it("in an Exempt workspace does the same", async () => {
      m.workspaceFindUnique.mockResolvedValue({ billingExempt: true });
      totals(800 * MB);
      await expect(serviceStorageRefusal("ws-exempt", "signed-in", NOW)).resolves.toBeNull();
      expect(m.sendEmail).toHaveBeenCalledTimes(1);
    });

    it("below 70%: let through, nothing sent", async () => {
      operatorOwned();
      totals(699 * MB);
      await expect(serviceStorageRefusal("ws-ops", "link", NOW)).resolves.toBeNull();
      expect(m.sendEmail).not.toHaveBeenCalled();
    });

    it("when the total can't be read: let through, nothing sent", async () => {
      operatorOwned();
      measured(990 * MB);
      m.queryRaw.mockRejectedValue(new Error("db down"));
      await expect(serviceStorageRefusal("ws-ops", "link", NOW)).resolves.toBeNull();
      expect(m.sendEmail).not.toHaveBeenCalled();
    });

    it(
      "when the total read hangs: let through within the bound, nothing sent",
      async () => {
        operatorOwned();
        m.findUnique.mockReturnValue(new Promise(() => {}));
        const started = Date.now();
        await expect(serviceStorageRefusal("ws-ops", "link", NOW)).resolves.toBeNull();
        expect(Date.now() - started).toBeLessThan(SERVICE_STORAGE_READ_BOUND_MS + 500);
        expect(m.sendEmail).not.toHaveBeenCalled();
      },
      5_000,
    );
  });

  it("lets the file through when the total can't be read", async () => {
    m.queryRaw.mockRejectedValue(new Error("db down"));
    await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.toBeNull();
  });

  it("lets the file through when the store hasn't been measured for over 48 hours, or ever", async () => {
    measured(990 * MB, new Date(NOW.getTime() - STORAGE_MEASUREMENT_MAX_AGE_MS - 1));
    counters(10_000_000);
    await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.toBeNull();
    m.findUnique.mockResolvedValue(null);
    await expect(serviceStorageRefusal("ws-1", "link", NOW)).resolves.toBeNull();
  });

  it("lets the file through when the workspace can't be read", async () => {
    totals(990 * MB);
    m.memberFindMany.mockRejectedValue(new Error("db down"));
    await expect(serviceStorageRefusal("ws-1", "signed-in", NOW)).resolves.toBeNull();
  });

  it(
    "lets the file through within the bound when the total read hangs",
    async () => {
      m.findUnique.mockReturnValue(new Promise(() => {}));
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
    const [subject, lines] = storageHighNotice({ storedBytes: 720 * MB, limitBytes: 1_000 * MB, measuredAt: MEASURED_AT });
    expect(subject).toBe("File storage is at 72% of its ceiling");
    const text = lines.join("\n");
    expect(text).toContain("720 MB of the 1.0 GB ceiling");
    expect(text).toContain("measured 2026-12-05 00:01 UTC");
    expect(text).toContain("BLOB_STORAGE_LIMIT_BYTES");
    expect(text).toContain("docs/OPERATING.md");
    expect(text).toMatch(/30 days/);
    // R106-L M1: what is true: pausing stops uploads and frees nothing.
    expect(text).toMatch(/frees nothing/);
    expect(text).not.toMatch(/pause any abuse/);
  });
});

// No measurement for over 48 hours, or none yet: the daily self-check says so.
describe("the storage-unmeasured notice", () => {
  it("says since when, that uploads are not held back, and to check the sweep's runs in Inngest", () => {
    const [subject, lines] = storageUnmeasuredNotice(new Date("2026-12-03T00:01:00Z"));
    expect(subject).toBe("File storage couldn't be measured since 2026-12-03 00:01 UTC");
    const text = lines.join("\n");
    expect(text).toContain("orphan-blob-sweep");
    expect(text).toContain("Inngest");
    // R107-L: the sweep runs at 00:01 UTC.
    expect(text).toContain("daily at 00:01 UTC");
    expect(text).toMatch(/not held back/);
  });

  it("says it was never measured when there is no measurement", () => {
    expect(storageUnmeasuredNotice(null)[0]).toBe("File storage hasn't been measured yet");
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
    expect(section).not.toContain("deleted after a day");
  });

  // Fix round 2: how the total is measured, the first day, and how to find who filled it.
  it("says the total is measured daily by the sweep plus uploads since, and how to find who filled it", () => {
    const start = doc.indexOf("## File storage is filling");
    const section = doc.slice(start, doc.indexOf("\n## ", start + 1));
    expect(section).toContain("measured once a day by the orphan sweep");
    expect(section).toContain("no finished measurement in 48 hours");
    expect(section).toContain("ul/<linkId>/");
    expect(section).toContain("[upload-link] Generating token");
    expect(section).toContain("[Upload] Generating token");
    expect(section).not.toContain("8 days");
  });

  // Fix round 3: the first day as it happens, logs that last about an hour,
  // link folders traced through /admin, and what is added from rows.
  it("says when a release gets storage-unmeasured, how long logs last, and what is added from rows", () => {
    const start = doc.indexOf("## File storage is filling");
    const section = doc.slice(start, doc.indexOf("\n## ", start + 1));
    // R107-L: the measurement survives releases, so nothing is said about a release;
    // the sweep runs at 00:01 UTC, so the day's counters overlap it by about a minute.
    expect(section).not.toMatch(/release (before|between|after)/);
    expect(section).not.toContain("06:25");
    expect(section).toContain("00:01 UTC");
    expect(section).not.toContain("00:10");
    expect(section).toContain("about a minute");
    expect(section).toContain("lists its upload links' ids");
    expect(section).toContain("only about an hour");
    expect(section).toContain("can't be traced to a person");
    expect(section).toContain("added from its rows");
    expect(doc).toMatch(/`storage-high` notice \(its own email\)[^\n]*`storage-unmeasured` notice/);
  });

  it("lists storage-unmeasured among the notices, with what to check", () => {
    expect(doc).toMatch(/^\| `storage-unmeasured` \|.*orphan-blob-sweep/m);
    // R107-L: true for every day, not only for one release.
    const row = doc.split("\n").find((line) => line.startsWith("| `storage-unmeasured` |")) ?? "";
    expect(row).not.toMatch(/release/);
    expect(row).toContain("no finished measurement in 48 hours");
  });

  it("lists storage-high among the notices, with what to do", () => {
    expect(doc).toMatch(/^\| `storage-high` \|.*\| See "File storage is filling" below\./m);
  });
});

describe("serviceStorageLine (/admin)", () => {
  it("shows the measured total and its time against the ceiling", () => {
    expect(
      serviceStorageLine({ measured: true, storage: { storedBytes: 712 * MB, limitBytes: 1_000 * MB, measuredAt: MEASURED_AT } }),
    ).toBe(
      "File storage, all workspaces: 712 MB of the 1.0 GB ceiling (71%): measured 2026-12-05 00:01 UTC, plus uploads since. From 70%, uploads to self-serve workspaces are refused.",
    );
  });

  it("says when it hasn't been measured, and that uploads are not held back meanwhile", () => {
    expect(serviceStorageLine({ measured: false, lastMeasuredAt: new Date("2026-12-03T00:01:00Z") })).toBe(
      "File storage, all workspaces: not measured since 2026-12-03 00:01 UTC. Uploads are not held back until the daily sweep measures it again.",
    );
    expect(serviceStorageLine({ measured: false, lastMeasuredAt: null })).toBe(
      "File storage, all workspaces: not measured yet. Uploads are not held back until the daily sweep measures it.",
    );
  });

  it("says when the total couldn't be read", () => {
    expect(serviceStorageLine(null)).toBe("File storage, all workspaces: couldn't be read just now. Reload the page to try again.");
  });
});
