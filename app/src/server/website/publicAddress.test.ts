import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns", () => ({ default: { lookup: dns.lookup }, lookup: dns.lookup }));

import { isPublicAddress, NOT_PUBLIC_CODE, publicLookup } from "./publicAddress";

describe("isPublicAddress", () => {
  // The first and last address of each range, and the neighbours just outside that are public.
  it.each([
    ["0.0.0.0", "0.255.255.255", null, "1.0.0.0"],
    ["10.0.0.0", "10.255.255.255", "9.255.255.255", "11.0.0.0"],
    ["100.64.0.0", "100.127.255.255", "100.63.255.255", "100.128.0.0"],
    ["127.0.0.0", "127.255.255.255", "126.255.255.255", "128.0.0.0"],
    ["169.254.0.0", "169.254.255.255", "169.253.255.255", "169.255.0.0"],
    ["172.16.0.0", "172.31.255.255", "172.15.255.255", "172.32.0.0"],
    ["192.0.0.0", "192.0.0.255", "191.255.255.255", "192.0.1.0"],
    ["192.0.2.0", "192.0.2.255", "192.0.1.255", "192.0.3.0"],
    ["192.88.99.0", "192.88.99.255", "192.88.98.255", "192.88.100.0"],
    ["192.168.0.0", "192.168.255.255", "192.167.255.255", "192.169.0.0"],
    ["198.18.0.0", "198.19.255.255", "198.17.255.255", "198.20.0.0"],
    ["198.51.100.0", "198.51.100.255", "198.51.99.255", "198.51.101.0"],
    ["203.0.113.0", "203.0.113.255", "203.0.112.255", "203.0.114.0"],
    ["224.0.0.0", "239.255.255.255", "223.255.255.255", null],
    ["240.0.0.0", "255.255.255.255", null, null],
    ["2001::", "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff", "2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2001:200::"],
    ["2001:db8::", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db9::"],
    ["2002::", "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2003::"],
    ["3fff::", "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff", "3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "3fff:1000::"],
  ])("refuses %s to %s, and allows its neighbours", (first, last, before, after) => {
    expect(isPublicAddress(first)).toBe(false);
    expect(isPublicAddress(last)).toBe(false);
    if (before) expect(isPublicAddress(before), before).toBe(true);
    if (after) expect(isPublicAddress(after), after).toBe(true);
  });

  it.each(["::", "::1", "1fff:ffff::", "4000::", "fc00::1", "fe80::1", "ff02::1", "::ffff:8.8.8.8", "::ffff:127.0.0.1", "64:ff9b::a00:1"])(
    "refuses %s: IPv6 is public only inside 2000::/3",
    (ip) => expect(isPublicAddress(ip)).toBe(false),
  );

  it.each(["", "example.com", "8.8.8", "8.8.8.8.8", "2606:4700::1111%eth0", "08.8.8.8", " 8.8.8.8"])("refuses what is no address: %s", (ip) =>
    expect(isPublicAddress(ip)).toBe(false),
  );

  it("allows ordinary public addresses", () => {
    for (const ip of ["8.8.8.8", "76.76.21.21", "2606:4700:4700::1111", "2a00:1450:4001::1"]) expect(isPublicAddress(ip)).toBe(true);
  });
});

type Answer = { address: string; family: number }[];
const resolvesTo = (answer: Answer) =>
  dns.lookup.mockImplementation((_host: string, _options: unknown, done: (error: null, all: Answer) => void) => done(null, answer));
const ask = (options: Parameters<typeof publicLookup>[1]) =>
  new Promise<{ error: NodeJS.ErrnoException | null; address: unknown; family: unknown }>((resolve) =>
    publicLookup("site.example", options, (error, address, family) => resolve({ error, address, family })),
  );

describe("publicLookup", () => {
  beforeEach(() => {
    dns.lookup.mockReset();
  });

  it("asks once for every address and hands back exactly those, as a list or as one", async () => {
    const answer = [{ address: "8.8.8.8", family: 4 }, { address: "2606:4700::1111", family: 6 }];
    resolvesTo(answer);
    expect(await ask({ all: true })).toEqual({ error: null, address: answer, family: undefined });
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(dns.lookup).toHaveBeenCalledWith("site.example", { all: true }, expect.any(Function));
    expect(await ask({})).toEqual({ error: null, address: "8.8.8.8", family: 4 });
    expect(await ask({ family: 6 })).toEqual({ error: null, address: "2606:4700::1111", family: 6 });
  });

  it.each([{ all: true }, {}])("refuses a host with one public and one private address (%o)", async (options) => {
    resolvesTo([{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    const { error, address } = await ask(options);
    expect(error?.code).toBe(NOT_PUBLIC_CODE);
    expect(JSON.stringify(address ?? null)).not.toContain("8.8.8.8");
  });

  it("refuses a private address of the family that was not asked for", async () => {
    resolvesTo([{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }]);
    expect((await ask({ family: 4 })).error?.code).toBe(NOT_PUBLIC_CODE);
  });

  it("passes a failed lookup on, and a host with no address is an error", async () => {
    dns.lookup.mockImplementation((_h: string, _o: unknown, done: (error: Error) => void) => done(Object.assign(new Error("x"), { code: "ENOTFOUND" })));
    expect((await ask({ all: true })).error?.code).toBe("ENOTFOUND");
    resolvesTo([]);
    expect((await ask({ all: true })).error).toBeTruthy();
  });
});
