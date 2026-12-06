import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The extension db.ts installs, captured from a stand-in PrismaClient so the
// real query hook runs without a database.
const captured = vi.hoisted(() => ({ extension: null as null | { query: { socialConnection: { $allOperations: AllOperations } } } }));
type AllOperations = (input: { operation: string; args: unknown; query: (args: unknown) => Promise<unknown> }) => Promise<unknown>;

vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    $extends(extension: typeof captured.extension) {
      captured.extension = extension;
      return this;
    }
  },
}));

import "./db";
import { logger } from "./logger";
import { resetTokenOpenWarningForTests, sealSecret } from "./tokenCrypto";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");

function hook(): AllOperations {
  if (!captured.extension) throw new Error("db.ts installed no extension");
  return captured.extension.query.socialConnection.$allOperations;
}

// R124-T: one saved token that can't be opened failed the whole read, so every
// page listing a workspace's connections failed with it.
describe("lib/db.ts: reading connections when one token can't be opened", () => {
  const prev = process.env.TOKEN_ENCRYPTION_KEY;

  beforeEach(() => {
    resetTokenOpenWarningForTests();
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prev === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = prev;
  });

  it("returns every row: the one sealed with another key reads null and needing a reconnect, the others open", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = OTHER_KEY;
    const old = { id: "old", platform: "instagram", accessToken: sealSecret("old-token"), refreshToken: null, needsReconnect: false };
    process.env.TOKEN_ENCRYPTION_KEY = KEY;
    const fresh = { id: "new", platform: "x", accessToken: sealSecret("new-token"), refreshToken: sealSecret("new-secret"), needsReconnect: false };

    const rows = await hook()({ operation: "findMany", args: {}, query: async () => [old, fresh] });

    expect(rows).toEqual([
      { ...old, accessToken: null, refreshToken: null, needsReconnect: true },
      { ...fresh, accessToken: "new-token", refreshToken: "new-secret", needsReconnect: false },
    ]);
  });

  it("a single-row read does not throw either", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = OTHER_KEY;
    const old = { id: "old", accessToken: sealSecret("old-token"), refreshToken: sealSecret("old-refresh"), needsReconnect: false };
    process.env.TOKEN_ENCRYPTION_KEY = KEY;
    await expect(hook()({ operation: "findUnique", args: {}, query: async () => old })).resolves.toMatchObject({
      accessToken: null,
      refreshToken: null,
      needsReconnect: true,
    });
  });
});
