import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { flagRejectedTokenMock } = vi.hoisted(() => ({ flagRejectedTokenMock: vi.fn() }));
vi.mock("@/server/platforms/connectionHealth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/platforms/connectionHealth")>()),
  flagRejectedToken: flagRejectedTokenMock,
}));

import { googleFailureKind } from "@/server/googleFailure";
import { readGbpLocations, resolveGbpLocationName } from "@/server/platforms/gbpLocation";
import { bodyBreaksOff } from "@/lib/stallingFetch.testkit";
import { MIN_REQUEST_WINDOW_MS, PUBLISH_BUDGET_EXCEEDED_CODE } from "@/server/platforms/publishBudget";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveGbpLocationName", () => {
  it("returns a full resource name as-is without any network call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await resolveGbpLocationName(
      "token-abc",
      "accounts/111/locations/999",
    );

    expect(result).toBe("accounts/111/locations/999");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves a store code to a full location resource name", async () => {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = input.toString();
      if (url.includes("/locations")) {
        return Promise.resolve(
          jsonResponse({
            locations: [{ name: "locations/999", storeCode: "STORE-1" }],
          }),
        );
      }
      return Promise.resolve(jsonResponse({ accounts: [{ name: "accounts/111" }] }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await resolveGbpLocationName("token-abc", "STORE-1");

    expect(result).toBe("accounts/111/locations/999");
  });

  it("throws GBP_STORE_CODE_NOT_FOUND when no location matches the store code", async () => {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = input.toString();
      if (url.includes("/locations")) {
        return Promise.resolve(jsonResponse({ locations: [] }));
      }
      return Promise.resolve(jsonResponse({ accounts: [{ name: "accounts/111" }] }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const error = await resolveGbpLocationName("token-abc", "MISSING")
      .then(() => null)
      .catch((e: unknown) => e as Error & { code?: string });

    expect(error?.code).toBe("GBP_STORE_CODE_NOT_FOUND");
  });

  // R21 platform-clients L1: the sentence says where the location is chosen.
  it("throws GBP_STORE_CODE_NOT_UNIQUE, saying where to choose the location, when two locations match", async () => {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = input.toString();
      if (url.includes("/locations")) {
        return Promise.resolve(jsonResponse({ locations: [{ name: "locations/999", storeCode: "STORE-1" }] }));
      }
      return Promise.resolve(jsonResponse({ accounts: [{ name: "accounts/111" }, { name: "accounts/222" }] }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const error = await resolveGbpLocationName("token-abc", "STORE-1")
      .then(() => null)
      .catch((e: unknown) => e as Error & { code?: string });

    expect(error?.code).toBe("GBP_STORE_CODE_NOT_UNIQUE");
    expect(error?.message).toBe(
      "This store code matches more than one Google Business Profile location. In Settings, choose the location from the list under Google Business Profile, or paste its full resource name under Advanced, then retry.",
    );
  });

  it("throws sanitized GBP_ACCOUNTS_LIST_FAILED when the accounts list request fails", async () => {
    const consoleSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("permission denied SECRET_TOKEN", { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await resolveGbpLocationName("token-abc", "STORE-1")
      .then(() => null)
      .catch((e: unknown) => e as Error & { code?: string });

    expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
    expect(error?.message).not.toContain("SECRET_TOKEN");
    // Logged by kind and status only (googleFailure.ts), never Google's body.
    expect(JSON.stringify(consoleSpy.mock.calls)).not.toContain("SECRET_TOKEN");
  });

  // R27 platform-clients L2: Google's reasons stay on the lookup's failure, so
  // Reviews tells our own setup or quota (try later) from the account's access.
  describe("a 403 during the lookup keeps Google's reasons", () => {
    const refused = (reason: string) =>
      jsonResponse({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason }] } }, 403);

    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    it.each([
      ["SERVICE_DISABLED", "tryLater", ["servicedisabled"]],
      ["PERMISSION_DENIED", "access", ["permissiondenied"]],
    ])("the accounts list refused with %s reads %s", async (reason, kind, reasons) => {
      vi.stubGlobal("fetch", vi.fn(async () => refused(reason)));

      const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403, googleReasons: reasons });
      expect(googleFailureKind(error)).toBe(kind);
    });

    it.each([
      ["SERVICE_DISABLED", "tryLater"],
      ["PERMISSION_DENIED", "access"],
    ])("every account's locations refused with %s reads %s", async (reason, kind) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) =>
          String(input).includes("/locations") ? refused(reason) : jsonResponse({ accounts: [{ name: "accounts/111" }] }),
        ),
      );

      const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
      expect(googleFailureKind(error)).toBe(kind);
    });
  });

  // 2026-11-01 scale audit (platform limits, V17): the account and location
  // lookups are classified too. A location-lookup 429 must not be swallowed as
  // a soft "skip this account" failure (it would end as GBP_STORE_CODE_NOT_FOUND).
  describe("rate limits (RATE_LIMITED)", () => {
    type LimitedError = Error & { code?: string; kind?: string; retryAt?: number | null; platform?: string };

    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("accounts list 429 -> RATE_LIMITED, not GBP_ACCOUNTS_LIST_FAILED", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("", { status: 429, headers: { "Retry-After": "30" } })),
      );

      const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
        () => null,
        (e: unknown) => e as LimitedError,
      );

      expect(error).toMatchObject({
        code: "RATE_LIMITED",
        platform: "google_business_profile",
        kind: "rate_limited",
      });
      expect(error?.retryAt).toBeGreaterThan(Date.now());
    });

    it("location lookup 429 -> RATE_LIMITED instead of skipping the account", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL) =>
          Promise.resolve(
            input.toString().includes("/locations")
              ? new Response("", { status: 429 })
              : jsonResponse({ accounts: [{ name: "accounts/111" }] }),
          ),
        ),
      );

      const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
        () => null,
        (e: unknown) => e as LimitedError,
      );

      expect(error).toMatchObject({ code: "RATE_LIMITED", retryAt: null });
    });

    // R25: when no account's locations could be read, Google failed: a failure
    // with its status (so a 5xx is retried), never "store code not found".
    it("the only account's locations failing is Google's failure, not store code not found", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL) =>
          Promise.resolve(
            input.toString().includes("/locations")
              ? new Response("", { status: 500 })
              : jsonResponse({ accounts: [{ name: "accounts/111" }] }),
          ),
        ),
      );

      const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
        () => null,
        (e: unknown) => e as LimitedError,
      );

      expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 500 });
    });

    // R25 lead review: the code may be in the account that failed, so this is
    // Google's failure to retry ("try later"), never "choose the location again".
    it("an account failing while another answers, and no match: Google's failure with its status", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL) => {
          const url = input.toString();
          if (url.includes("accounts/111/locations")) return Promise.resolve(new Response("", { status: 500 }));
          if (url.includes("/locations")) return Promise.resolve(jsonResponse({ locations: [] }));
          return Promise.resolve(jsonResponse({ accounts: [{ name: "accounts/111" }, { name: "accounts/222" }] }));
        }),
      );

      const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
        () => null,
        (e: unknown) => e as LimitedError,
      );

      expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 500 });
    });

    it("an account refusing access while another answers, and no match: not found (it can't be posted to)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL) => {
          const url = input.toString();
          if (url.includes("accounts/111/locations")) return Promise.resolve(new Response("{}", { status: 403 }));
          if (url.includes("/locations")) return Promise.resolve(jsonResponse({ locations: [] }));
          return Promise.resolve(jsonResponse({ accounts: [{ name: "accounts/111" }, { name: "accounts/222" }] }));
        }),
      );

      const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
        () => null,
        (e: unknown) => e as LimitedError,
      );

      expect(error?.code).toBe("GBP_STORE_CODE_NOT_FOUND");
    });
  });
});

// R25 (lead follow-up): the store-code lookup reads every page, with the same
// paged listing as Reviews and the Settings picker.
describe("resolveGbpLocationName reads every page", () => {
  const ACCOUNTS = "https://mybusinessaccountmanagement.googleapis.com/v1/accounts";
  const INFO = "https://mybusinessbusinessinformation.googleapis.com/v1";

  function google(pages: Record<string, { status?: number; body?: Record<string, unknown> }>) {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(input.toString());
      const page = pages[`${url.origin}${url.pathname}|${url.searchParams.get("pageToken") ?? ""}`];
      if (!page) throw new Error(`unexpected request ${url.toString()}`);
      return jsonResponse(page.body ?? {}, page.status ?? 200);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    flagRejectedTokenMock.mockReset();
    flagRejectedTokenMock.mockResolvedValue("flagged");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("finds a store code on the second page of locations, asking 100 a page", async () => {
    const fetchMock = google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/111" }] } },
      [`${INFO}/accounts/111/locations|`]: { body: { locations: [{ name: "locations/1", storeCode: "A" }], nextPageToken: "p2" } },
      [`${INFO}/accounts/111/locations|p2`]: { body: { locations: [{ name: "locations/2", storeCode: "STORE-1" }] } },
    });

    await expect(resolveGbpLocationName("token-abc", "STORE-1")).resolves.toBe("accounts/111/locations/2");
    const locationCalls = fetchMock.mock.calls.map(([u]) => new URL(u.toString())).filter((u) => u.pathname.endsWith("/locations"));
    expect(locationCalls.map((u) => u.searchParams.get("pageSize"))).toEqual(["100", "100"]);
    // R25 lead review: Google's own storeCode filter, so a large account costs one or two calls.
    expect(locationCalls.map((u) => u.searchParams.get("filter"))).toEqual(['storeCode="STORE-1"', 'storeCode="STORE-1"']);
  });

  it("finds a store code in an account on the second page of accounts", async () => {
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/111" }], nextPageToken: "a2" } },
      [`${ACCOUNTS}|a2`]: { body: { accounts: [{ name: "accounts/222" }] } },
      [`${INFO}/accounts/111/locations|`]: { body: { locations: [] } },
      [`${INFO}/accounts/222/locations|`]: { body: { locations: [{ name: "locations/7", storeCode: "STORE-1" }] } },
    });

    await expect(resolveGbpLocationName("token-abc", "STORE-1")).resolves.toBe("accounts/222/locations/7");
  });

  // Google's filter compares case-insensitively, by tokens: a near match it
  // returns is not the saved code, so only the exact code counts.
  it("a near match Google's filter returns is ignored, and doesn't make the code not unique", async () => {
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/111" }] } },
      [`${INFO}/accounts/111/locations|`]: {
        body: {
          locations: [
            { name: "locations/1", storeCode: "store-1" },
            { name: "locations/2", storeCode: "STORE-1" },
          ],
        },
      },
    });

    await expect(resolveGbpLocationName("token-abc", "STORE-1")).resolves.toBe("accounts/111/locations/2");
  });

  it("only a near match: not found", async () => {
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/111" }] } },
      [`${INFO}/accounts/111/locations|`]: { body: { locations: [{ name: "locations/1", storeCode: "Store 1" }] } },
    });

    await expect(resolveGbpLocationName("token-abc", "STORE-1")).rejects.toMatchObject({ code: "GBP_STORE_CODE_NOT_FOUND" });
  });

  it.each(['A"B', "A\\B"])("a code with a quote or backslash (%s) is matched on the unfiltered list", async (code) => {
    const fetchMock = google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/111" }] } },
      [`${INFO}/accounts/111/locations|`]: { body: { locations: [{ name: "locations/3", storeCode: code }] } },
    });

    await expect(resolveGbpLocationName("token-abc", code)).resolves.toBe("accounts/111/locations/3");
    const locationCalls = fetchMock.mock.calls.map(([u]) => new URL(u.toString())).filter((u) => u.pathname.endsWith("/locations"));
    expect(locationCalls.map((u) => u.searchParams.has("filter"))).toEqual([false]);
  });

  it("a store code on two pages is not unique", async () => {
    google({
      [`${ACCOUNTS}|`]: { body: { accounts: [{ name: "accounts/111" }] } },
      [`${INFO}/accounts/111/locations|`]: { body: { locations: [{ name: "locations/1", storeCode: "STORE-1" }], nextPageToken: "p2" } },
      [`${INFO}/accounts/111/locations|p2`]: { body: { locations: [{ name: "locations/2", storeCode: "STORE-1" }] } },
    });

    await expect(resolveGbpLocationName("token-abc", "STORE-1")).rejects.toMatchObject({ code: "GBP_STORE_CODE_NOT_UNIQUE" });
  });

  // R25 (lead follow-up): a 401 here flags the row, as on every Google call.
  it("a 401 flags the row, with the tokens that call sent, and fails with the 401", async () => {
    google({ [`${ACCOUNTS}|`]: { status: 401 } });
    const used = { id: "conn-1", accessToken: "token-abc", refreshToken: "refresh" };

    const error = await resolveGbpLocationName("token-abc", "STORE-1", undefined, used).then(
      () => null,
      (e: unknown) => e as Error & { status?: number },
    );

    expect(flagRejectedTokenMock).toHaveBeenCalledWith(used, "GOOGLE_API_TOKEN_REJECTED");
    expect(error?.status).toBe(401);
  });

  // R26 platform-clients L1: the token ran out before the lookup reached Google.
  it("a 401 on a token past its stored expiry flags nothing, and fails as one to retry after a refresh", async () => {
    google({ [`${ACCOUNTS}|`]: { status: 401 } });
    const used = { id: "conn-1", accessToken: "token-abc", refreshToken: "refresh", expiresAt: new Date(Date.now() - 1000) };

    const error = await resolveGbpLocationName("token-abc", "STORE-1", undefined, used).catch((e: unknown) => e);

    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: "GOOGLE_TOKEN_EXPIRED" });
  });

  it("a 503 flags nothing", async () => {
    google({ [`${ACCOUNTS}|`]: { status: 503 } });

    const error = await resolveGbpLocationName("token-abc", "STORE-1", undefined, {
      id: "conn-1",
      accessToken: "token-abc",
      refreshToken: null,
    }).catch((e: unknown) => e as Error & { status?: number });

    expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 503 });
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });
});

// 2026-11-01 scale audit (step budget, Task 7): the store-code lookup makes one
// request for the accounts and one per account, so a business with many
// accounts could outrun the step. Each lookup is clamped to the time left and
// none is started with under 5 s left.
describe("resolveGbpLocationName — step deadline", () => {
  const NOW = Date.parse("2026-11-01T12:00:00Z");
  type CodedError = Error & { code?: string };
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e as CodedError,
    );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Two accounts, neither holding the store code. */
  function stubTwoAccounts(onFetch?: (url: string) => void) {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = input.toString();
      onFetch?.(url);
      return Promise.resolve(
        url.includes("/locations")
          ? jsonResponse({ locations: [] })
          : jsonResponse({ accounts: [{ name: "accounts/111" }, { name: "accounts/222" }] }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("clamps every lookup's timeout to the time left (a deadline 8 s away -> each <= 8 s)", async () => {
    stubTwoAccounts();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    await failure(resolveGbpLocationName("token-abc", "STORE-1", NOW + 8_000));

    const timeouts = setTimeoutSpy.mock.calls.map((c) => c[1] as number);
    // accounts list + one lookup per account
    expect(timeouts).toHaveLength(3);
    for (const timeout of timeouts) {
      expect(timeout).toBeLessThanOrEqual(8_000);
      expect(timeout).toBeGreaterThanOrEqual(MIN_REQUEST_WINDOW_MS);
    }
  });

  // R37 lead follow-up: each lookup is a read bounded headers AND body
  // (fetchWithinLimit), at the 30 s the headers had, so a stalled 403 body
  // becomes unreadable and a lookup that answered in time still does.
  it("gives each lookup the 30 s default, body included, without a deadline", async () => {
    stubTwoAccounts();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");

    await failure(resolveGbpLocationName("token-abc", "STORE-1"));

    expect(setTimeoutSpy.mock.calls.map((c) => c[1])).toEqual([30_000, 30_000, 30_000]);
    expect(timeoutSpy.mock.calls.map((c) => c[0])).toEqual([30_000, 30_000, 30_000]);
  });

  it("refuses to start the accounts request with under 5 s left", async () => {
    const fetchMock = stubTwoAccounts();

    const error = await failure(
      resolveGbpLocationName("token-abc", "STORE-1", NOW + MIN_REQUEST_WINDOW_MS - 1),
    );

    expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops looking up accounts once the budget is spent mid-search (each lookup checks the time left)", async () => {
    // The accounts list answers after 4 s of the 8 s left: the first location
    // lookup would start with 4 s (< 5 s) left and must not be sent.
    const fetchMock = stubTwoAccounts((url) => {
      if (!url.includes("/locations")) vi.setSystemTime(NOW + 4_000);
    });

    const error = await failure(resolveGbpLocationName("token-abc", "STORE-1", NOW + 8_000));

    expect(error?.code).toBe(PUBLISH_BUDGET_EXCEEDED_CODE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns a full resource name as-is even with the budget spent (no request needed)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      resolveGbpLocationName("token-abc", "accounts/111/locations/999", NOW - 1),
    ).resolves.toBe("accounts/111/locations/999");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// R37 platform-clients L1: a 403 whose body can't be read (it stalled past the
// limit or broke off) says nothing about access. The account is one that
// failed (try again), never one that refused access, so a store code it may
// hold is never "not listed".
describe("a 403 whose body can't be read", () => {
  const ACCOUNTS = { accounts: [{ name: "accounts/111" }, { name: "accounts/222" }] };
  const listing = (first: () => Response) =>
    vi.fn(async (input: string | URL) => {
      const url = input.toString();
      if (url.includes("accounts/111/locations")) return first();
      if (url.includes("/locations")) return jsonResponse({ locations: [{ name: "locations/9", storeCode: "OTHER" }] });
      return jsonResponse(ACCOUNTS);
    });
  const read = (get: (url: URL) => Promise<Response>) => readGbpLocations({ where: "test", get, used: () => null });

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    flagRejectedTokenMock.mockReset();
  });

  it("one account's: that account failed, not refused; the rest still listed", async () => {
    const result = await read(listing(() => bodyBreaksOff(403)));
    expect(result).toMatchObject({ ok: true, complete: false, refusedOnly: false, unread: { access: false, failed: true } });
    expect(result.ok && result.locations.map((l) => l.resourceName)).toEqual(["accounts/222/locations/9"]);
  });

  it.each([
    ["an empty 403", () => new Response("", { status: 403 })],
    ["a readable access 403", () => jsonResponse({ error: { details: [{ reason: "PERMISSION_DENIED" }] } }, 403)],
  ])("%s is unchanged: that account refused access", async (_label, answer) => {
    const result = await read(listing(answer));
    expect(result).toMatchObject({ ok: true, refusedOnly: true, unread: { access: true, failed: false } });
  });

  it("the accounts list's: the whole list failed, to try again", async () => {
    const result = await read(vi.fn(async () => bodyBreaksOff(403)));
    expect(result).toMatchObject({ ok: false, kind: "tryLater" });
  });

  it("the store-code lookup, the code nowhere else: Google's failure (try again), never not found; nothing flagged", async () => {
    vi.stubGlobal("fetch", listing(() => bodyBreaksOff(403)));
    const used = { id: "conn-1", accessToken: "token-abc", refreshToken: "r" };

    const error = await resolveGbpLocationName("token-abc", "STORE-1", undefined, used).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
    expect(googleFailureKind(error)).toBe("tryLater");
    expect(flagRejectedTokenMock).not.toHaveBeenCalled();
  });

  it("the store-code lookup, the only account's: try again, never access", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        input.toString().includes("/locations") ? bodyBreaksOff(403) : jsonResponse({ accounts: [{ name: "accounts/111" }] }),
      ),
    );
    const error = await resolveGbpLocationName("token-abc", "STORE-1").then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "GBP_ACCOUNTS_LIST_FAILED", status: 403 });
    expect(googleFailureKind(error)).toBe("tryLater");
  });
});

// R82-T item 5: with `concurrency`, the accounts' location lists are read a
// few at once; the result is the one the one-by-one reading gives.
describe("readGbpLocations with concurrency", () => {
  const ids = ["111", "222", "333", "444", "555", "666", "777"];
  const ACCOUNTS = { accounts: ids.map((id) => ({ name: `accounts/${id}`, accountName: `Account ${id}` })) };
  const accountOf = (url: string) => /accounts\/(\d+)\/locations/.exec(url)?.[1] ?? null;

  /** Each account's list answers after a delay that makes later accounts finish first. */
  function slowListing(
    answer: (id: string) => Response | Error = (id) => jsonResponse({ locations: [{ name: `locations/${id}` }] }),
    delay: (id: string) => number = (id) => 10 * (ids.length - ids.indexOf(id)),
  ) {
    let open = 0;
    let most = 0;
    const started: string[] = [];
    const get = vi.fn(async (input: URL) => {
      const id = accountOf(input.toString());
      if (!id) return jsonResponse(ACCOUNTS);
      started.push(id);
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, delay(id)));
      open -= 1;
      const result = answer(id);
      if (result instanceof Error) throw result;
      return result;
    });
    return { get, started, most: () => most };
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    flagRejectedTokenMock.mockReset();
  });

  it("keeps the accounts' order, and has no more than 3 lists open at once", async () => {
    const { get, most } = slowListing();
    const result = await readGbpLocations({ where: "test", get, used: () => null, concurrency: 3 });
    expect(result.ok && result.locations.map((l) => l.resourceName)).toEqual(
      ids.map((id) => `accounts/${id}/locations/${id}`),
    );
    expect(result).toMatchObject({ ok: true, complete: true });
    expect(most()).toBe(3);
  }, 5_000);

  it("reads one at a time without it, as before", async () => {
    const { get, most } = slowListing();
    await readGbpLocations({ where: "test", get, used: () => null });
    expect(most()).toBe(1);
  }, 5_000);

  it("one account failing is skipped and said so, the rest listed in order, as one at a time", async () => {
    const answer = (id: string) =>
      id === "333" ? jsonResponse({ error: { status: "UNAVAILABLE" } }, 503) : jsonResponse({ locations: [{ name: `locations/${id}` }] });
    const parallel = await readGbpLocations({ where: "test", get: slowListing(answer).get, used: () => null, concurrency: 3 });
    const serial = await readGbpLocations({ where: "test", get: slowListing(answer).get, used: () => null });
    expect(parallel).toEqual(serial);
    expect(parallel).toMatchObject({ ok: true, complete: false, refusedOnly: false, unread: { access: false, failed: true } });
    expect(parallel.ok && parallel.locations).toHaveLength(6);
  }, 5_000);

  it("a refused token on one account ends the whole list as before, and no list starts after it", async () => {
    const used = { id: "conn-1", accessToken: "token-abc", refreshToken: "r" };
    const answer = (id: string) =>
      id === "222" ? jsonResponse({ error: { status: "UNAUTHENTICATED" } }, 401) : jsonResponse({ locations: [{ name: `locations/${id}` }] });
    const parallel = slowListing(answer, (id) => (id === "222" ? 5 : 50));
    const result = await readGbpLocations({ where: "test", get: parallel.get, used: () => used, concurrency: 3 });
    const serial = await readGbpLocations({ where: "test", get: slowListing(answer).get, used: () => used });
    expect(result).toEqual(serial);
    expect(result).toMatchObject({ ok: false, kind: "reconnect" });
    // 111, 222 and 333 were open together; 222 answers first and stops the rest.
    expect(parallel.started).toEqual(["111", "222", "333"]);
  }, 5_000);

  it("an error `rethrow` keeps is thrown as before, the earliest account's first", async () => {
    const deadline = Object.assign(new Error("deadline"), { code: "DEADLINE" });
    const answer = (id: string) =>
      id === "555" ? deadline : id === "666" ? new Error("other") : jsonResponse({ locations: [{ name: `locations/${id}` }] });
    const read = readGbpLocations({
      where: "test",
      get: slowListing(answer).get,
      used: () => null,
      rethrow: (error) => (error as { code?: string }).code === "DEADLINE" || (error as Error).message === "other",
      concurrency: 3,
    });
    await expect(read).rejects.toBe(deadline);
  }, 5_000);
});
