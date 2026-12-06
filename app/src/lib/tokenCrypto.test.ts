import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isSealedSecret,
  openSecret,
  openTokenFields,
  resetTokenOpenWarningForTests,
  sealSecret,
  sealTokenFields,
} from "./tokenCrypto";
import { logger } from "./logger";

const TEST_KEY = Buffer.alloc(32, 7).toString("base64");

describe("tokenCrypto", () => {
  const prev = process.env.TOKEN_ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
  });

  afterEach(() => {
    if (prev === undefined) {
      delete process.env.TOKEN_ENCRYPTION_KEY;
    } else {
      process.env.TOKEN_ENCRYPTION_KEY = prev;
    }
  });

  it("round-trips a secret", () => {
    const sealed = sealSecret("super-secret-token");
    expect(isSealedSecret(sealed)).toBe(true);
    expect(sealed).not.toContain("super-secret-token");
    expect(openSecret(sealed)).toBe("super-secret-token");
  });

  it("produces different ciphertexts for the same plaintext (random IV)", () => {
    const a = sealSecret("same");
    const b = sealSecret("same");
    expect(a).not.toBe(b);
    expect(openSecret(a)).toBe("same");
    expect(openSecret(b)).toBe("same");
  });

  it("passes through legacy plaintext on open", () => {
    expect(openSecret("legacy-plain-token")).toBe("legacy-plain-token");
  });

  it("does not double-seal", () => {
    const once = sealSecret("tok");
    expect(sealSecret(once)).toBe(once);
  });

  it("is identity when the key is unset outside production", () => {
    vi.stubEnv("NODE_ENV", "test");
    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(sealSecret("plain")).toBe("plain");
    expect(openSecret("plain")).toBe("plain");
    vi.unstubAllEnvs();
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
  });

  it("throws in production when the key is unset on seal", () => {
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(() => sealSecret("plain")).toThrow(/TOKEN_ENCRYPTION_KEY is required in production/);
    vi.unstubAllEnvs();
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
  });

  it("sealTokenFields / openTokenFields cover both token columns", () => {
    const sealed = sealTokenFields({
      accessToken: "access",
      refreshToken: "refresh",
      other: "keep",
    } as { accessToken: string; refreshToken: string; other: string });
    expect(isSealedSecret(sealed.accessToken)).toBe(true);
    expect(isSealedSecret(sealed.refreshToken)).toBe(true);
    expect(sealed.other).toBe("keep");

    const opened = openTokenFields(sealed);
    expect(opened.accessToken).toBe("access");
    expect(opened.refreshToken).toBe("refresh");
  });

  it("throws when sealed value cannot be opened with wrong key", () => {
    const sealed = sealSecret("secret");
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    expect(() => openSecret(sealed)).toThrow();
  });
});

// R124-T: one saved token that can't be opened (the key changed, was removed or
// mistyped, or the value is damaged) used to throw and fail the whole query, so
// every page that lists connections failed. It now reads as no token, and the
// connection reads as needing a reconnect; the stored value is left as it is.
describe("openTokenFields: a token that can't be opened", () => {
  const prev = process.env.TOKEN_ENCRYPTION_KEY;
  const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  function sealedRow() {
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
    return {
      id: "conn-1",
      platform: "facebook_page",
      ...sealTokenFields({ accessToken: "access-plain", refreshToken: "refresh-plain" }),
      needsReconnect: false,
      metadata: { pageName: "Surf" },
    };
  }

  beforeEach(() => {
    resetTokenOpenWarningForTests();
    errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    vi.unstubAllEnvs();
    if (prev === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = prev;
  });

  it("a row whose tokens open is unchanged, and nothing is logged", () => {
    const row = sealedRow();
    const opened = openTokenFields(row);
    expect(opened).toEqual({ ...row, accessToken: "access-plain", refreshToken: "refresh-plain" });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("with another key: both tokens read null, the row reads as needing a reconnect, the rest is kept", () => {
    const row = sealedRow();
    process.env.TOKEN_ENCRYPTION_KEY = OTHER_KEY;
    const opened = openTokenFields(row);
    expect(opened).toEqual({ ...row, accessToken: null, refreshToken: null, needsReconnect: true });
    // The row read is a copy: the sealed values are never touched.
    expect(isSealedSecret(row.accessToken)).toBe(true);
    expect(row.needsReconnect).toBe(false);
  });

  it("with the key unset (production or not): the same", () => {
    const row = sealedRow();
    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(openTokenFields(row)).toMatchObject({ accessToken: null, refreshToken: null, needsReconnect: true });
    vi.stubEnv("NODE_ENV", "production");
    expect(openTokenFields(row)).toMatchObject({ accessToken: null, refreshToken: null, needsReconnect: true });
  });

  it("with a key that is not 32 bytes: the same, not a throw", () => {
    const row = sealedRow();
    process.env.TOKEN_ENCRYPTION_KEY = "too-short";
    expect(openTokenFields(row)).toMatchObject({ accessToken: null, refreshToken: null, needsReconnect: true });
  });

  it("a damaged value reads null; a refresh token that opens is kept", () => {
    const row = sealedRow();
    const damaged = { ...row, accessToken: `${row.accessToken.slice(0, -4)}AAAA` };
    expect(openTokenFields(damaged)).toMatchObject({ accessToken: null, refreshToken: "refresh-plain", needsReconnect: true });
  });

  it("adds no needsReconnect to a read that did not select it", () => {
    const { accessToken, refreshToken } = sealedRow();
    process.env.TOKEN_ENCRYPTION_KEY = OTHER_KEY;
    expect(openTokenFields({ accessToken, refreshToken })).toEqual({ accessToken: null, refreshToken: null });
  });

  it("a null refresh token (Facebook, Instagram) never makes a row read as needing a reconnect", () => {
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
    const row = { accessToken: sealSecret("page-token"), refreshToken: null, needsReconnect: false };
    expect(openTokenFields(row)).toEqual({ accessToken: "page-token", refreshToken: null, needsReconnect: false });
  });

  it("logs one line per process naming TOKEN_ENCRYPTION_KEY, with no token text", () => {
    const row = sealedRow();
    process.env.TOKEN_ENCRYPTION_KEY = OTHER_KEY;
    openTokenFields(row);
    openTokenFields(row);
    openTokenFields({ ...row, id: "conn-2" });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain("TOKEN_ENCRYPTION_KEY");
    expect(logged).toContain("[tokenCrypto]");
    for (const secret of [row.accessToken, row.refreshToken, "access-plain", "refresh-plain", OTHER_KEY, TEST_KEY]) {
      expect(logged).not.toContain(secret);
    }
  });
});
