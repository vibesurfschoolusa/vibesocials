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

import { logger } from "@/lib/logger";
import { resetOperatorNoticesForTest } from "@/server/notifications/operatorNotice";

import {
  DEFAULT_BLOB_STORAGE_LIMIT_BYTES,
  SERVICE_STORAGE_FULL_CODE,
  SERVICE_STORAGE_FULL_LINK_MESSAGE,
  SERVICE_STORAGE_FULL_MESSAGE,
  SERVICE_STORAGE_READ_BOUND_MS,
  blobStorageLimitBytes,
  readServiceStorage,
  serviceStorageFull,
  serviceStorageLine,
  serviceStorageRefusal,
  storageHighNotice,
  storageIsHigh,
} from "./storageCeiling";

const NOW = new Date("2026-12-05T12:00:00Z");
const OLD = new Date("2026-10-01T00:00:00Z");
const MB = 1_000_000;

/** What the one total query answers: live media, today's signed token bytes (KiB), media registered today. */
function totals(media: number, tokenKib = 0, registeredToday = 0) {
  m.queryRaw.mockResolvedValue([{ media: BigInt(media), tokenKib: BigInt(tokenKib), registeredToday: BigInt(registeredToday) }]);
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
  it("adds live media and today's signed bytes not yet registered", async () => {
    // 1,000,000 KiB signed today, 300 MB of it already registered as media.
    totals(400 * MB, 1_000_000, 300 * MB);
    await expect(readServiceStorage(NOW)).resolves.toEqual({
      storedBytes: 400 * MB + (1_000_000 * 1024 - 300 * MB),
      limitBytes: DEFAULT_BLOB_STORAGE_LIMIT_BYTES,
    });
  });

  it("never subtracts below the live media when more was registered than signed today", async () => {
    totals(400 * MB, 10, 300 * MB);
    await expect(readServiceStorage(NOW)).resolves.toEqual({ storedBytes: 400 * MB, limitBytes: DEFAULT_BLOB_STORAGE_LIMIT_BYTES });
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
  it("lets a file through while the total stays under 70%", async () => {
    totals(600 * MB);
    await expect(serviceStorageRefusal("ws-1", 100 * MB, "signed-in", NOW)).resolves.toBeNull();
  });

  it("refuses a file that would take the total past 70% in a self-serve workspace, and tells the operator", async () => {
    totals(650 * MB);
    const refusal = await serviceStorageRefusal("ws-1", 60 * MB, "signed-in", NOW);
    expect(refusal).toEqual({ error: SERVICE_STORAGE_FULL_MESSAGE, code: SERVICE_STORAGE_FULL_CODE });
    expect(SERVICE_STORAGE_FULL_MESSAGE).toMatch(/We've been told/);
    expect(SERVICE_STORAGE_FULL_MESSAGE).toMatch(/already in Media/);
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
    totals(650 * MB);
    await expect(serviceStorageRefusal("ws-1", 60 * MB, "link", NOW)).resolves.toEqual({
      error: SERVICE_STORAGE_FULL_LINK_MESSAGE,
      code: SERVICE_STORAGE_FULL_CODE,
    });
    expect(SERVICE_STORAGE_FULL_LINK_MESSAGE).not.toMatch(/Media/);
  });

  it("never refuses a workspace the operator owns", async () => {
    totals(990 * MB);
    m.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: OLD } }]);
    await expect(serviceStorageRefusal("ws-ops", 60 * MB, "signed-in", NOW)).resolves.toBeNull();
    expect(m.queryRaw).not.toHaveBeenCalled();
  });

  it("never refuses an Exempt workspace", async () => {
    totals(990 * MB);
    m.workspaceFindUnique.mockResolvedValue({ billingExempt: true });
    await expect(serviceStorageRefusal("ws-exempt", 60 * MB, "link", NOW)).resolves.toBeNull();
    expect(m.queryRaw).not.toHaveBeenCalled();
  });

  it("lets the file through when the total can't be read", async () => {
    m.queryRaw.mockRejectedValue(new Error("db down"));
    await expect(serviceStorageRefusal("ws-1", 60 * MB, "signed-in", NOW)).resolves.toBeNull();
  });

  it("lets the file through when the workspace can't be read", async () => {
    totals(990 * MB);
    m.memberFindMany.mockRejectedValue(new Error("db down"));
    await expect(serviceStorageRefusal("ws-1", 60 * MB, "signed-in", NOW)).resolves.toBeNull();
  });

  it(
    "lets the file through within the bound when the total read hangs",
    async () => {
      m.queryRaw.mockReturnValue(new Promise(() => {}));
      const started = Date.now();
      await expect(serviceStorageRefusal("ws-1", 60 * MB, "signed-in", NOW)).resolves.toBeNull();
      expect(Date.now() - started).toBeLessThan(SERVICE_STORAGE_READ_BOUND_MS + 500);
    },
    5_000,
  );

  it("tells the operator once for many refusals (the notice's hour and its cap)", async () => {
    totals(800 * MB);
    for (let i = 0; i < 5; i += 1) {
      await expect(serviceStorageRefusal("ws-1", MB, "signed-in", NOW)).resolves.not.toBeNull();
    }
    expect(m.sendEmail).toHaveBeenCalledTimes(1);
  });
});

// The page's question after a refused upload (GET /api/upload): any file at all.
describe("serviceStorageFull", () => {
  it("is the sentence once the total is at 70% in a self-serve workspace, without a refusal's log or notice", async () => {
    totals(700 * MB);
    await expect(serviceStorageFull("ws-1", NOW)).resolves.toEqual({
      error: SERVICE_STORAGE_FULL_MESSAGE,
      code: SERVICE_STORAGE_FULL_CODE,
    });
    expect(warn).not.toHaveBeenCalled();
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it("is null under 70%, and for the operator's workspace", async () => {
    totals(699 * MB);
    await expect(serviceStorageFull("ws-1", NOW)).resolves.toBeNull();
    totals(990 * MB);
    m.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: OLD } }]);
    await expect(serviceStorageFull("ws-ops", NOW)).resolves.toBeNull();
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
