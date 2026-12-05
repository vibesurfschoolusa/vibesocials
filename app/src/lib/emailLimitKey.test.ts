import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { emailLimitKey } from "./emailLimitKey";

/**
 * R109-C item 5: a rate-limit row keyed by an email address kept the address
 * itself, past account deletion and for people with no account. The key is now
 * a keyed hash of the normalised address, so no row holds an address.
 */

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_SECRET", "test-secret-one");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("emailLimitKey", () => {
  it("never contains the address or any part of it", () => {
    const key = emailLimitKey("someone.unique@example.test");
    expect(key).not.toContain("someone");
    expect(key).not.toContain("example");
    expect(key).not.toContain("@");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("maps one address to one key however it is written (trim + lowercase, as normalizeEmail)", () => {
    expect(emailLimitKey("  User@X.com ")).toBe(emailLimitKey("user@x.com"));
  });

  it("gives different addresses different keys", () => {
    expect(emailLimitKey("a@x.com")).not.toBe(emailLimitKey("b@x.com"));
  });

  it("depends on the server secret, so a key cannot be recomputed from the address alone", () => {
    const first = emailLimitKey("user@x.com");
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret-two");
    expect(emailLimitKey("user@x.com")).not.toBe(first);
  });

  // Unit tests (CI included) and a local copy run without the secret; the
  // limits must still work there and still store no address.
  it("without the secret still works and still never holds the address", () => {
    vi.stubEnv("NEXTAUTH_SECRET", "");
    const key = emailLimitKey("someone.unique@example.test");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(emailLimitKey(" Someone.Unique@Example.test")).toBe(key);
  });
});
