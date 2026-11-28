import { describe, expect, it, vi } from "vitest";

import { installConsoleCut } from "./consoleCut";

const HOST = "abc123.public.blob.vercel-storage.com";
const URL_WITH_NAME = `https://${HOST}/1730000000000-ab12cd34-Maria_passport.jpg`;
const CUT = `https://${HOST}/1730000000000-ab12cd34`;
const METHODS = ["log", "info", "warn", "error", "debug"] as const;

/** A console whose methods only record what reaches them. */
function fakeConsole() {
  const spies = Object.fromEntries(METHODS.map((method) => [method, vi.fn()])) as Record<(typeof METHODS)[number], ReturnType<typeof vi.fn>>;
  const target = { ...spies } as unknown as Console;
  return { target, spies };
}

function installed() {
  const fake = fakeConsole();
  installConsoleCut(fake.target);
  return fake;
}

/** What a call put on the Vercel log, as one string. */
function printed(spy: ReturnType<typeof vi.fn>): string {
  return JSON.stringify(spy.mock.calls, (_key, value: unknown) =>
    value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value,
  );
}

// R70 review M1 (the cure at the source): about 400 direct console.* calls write
// to the Vercel log without the logger, and some print a provider's raw reply,
// which can quote the stored file's address (and so the customer's file name).
describe("installConsoleCut", () => {
  it("cuts a blob URL inside an object argument, at any depth, for every method", () => {
    for (const method of METHODS) {
      const { target, spies } = installed();
      target[method]("Auto-caption failed:", { error: { message: `could not download ${URL_WITH_NAME}`, list: [{ image_url: URL_WITH_NAME }] } });
      expect(printed(spies[method]), method).not.toContain("Maria_passport");
      expect(printed(spies[method])).toContain(CUT);
      expect(spies[method].mock.calls[0][0]).toBe("Auto-caption failed:");
    }
  });

  it("cuts a string argument, including an escaped-slash JSON body", () => {
    const { target, spies } = installed();
    const escaped = String.raw`{"url":"https:\/\/${HOST}\/ul\/link_A-1\/0123456789abcdef-Maria_passport.jpg"}`;

    target.error(`failed: ${URL_WITH_NAME}`, escaped);

    expect(printed(spies.error)).not.toContain("Maria_passport");
    expect(spies.error.mock.calls[0][0]).toBe(`failed: ${CUT}`);
    expect(spies.error.mock.calls[0][1]).toBe(String.raw`{"url":"https:\/\/${HOST}\/ul\/link_A-1\/0123456789abcdef"}`);
  });

  it("cuts an Error argument: a copy with the message and stack cut, name, prototype and own props kept", () => {
    const { target, spies } = installed();
    class ProviderError extends Error {
      code = "9004";
      body = { image_url: URL_WITH_NAME };
    }
    const error = new ProviderError(`fetch ${URL_WITH_NAME} failed`);
    error.name = "ProviderError";
    error.stack = `ProviderError: fetch ${URL_WITH_NAME} failed\n    at job (file.ts:1:1)`;

    target.error("x", error);

    const [, copy] = spies.error.mock.calls[0] as [string, ProviderError];
    expect(copy).not.toBe(error);
    expect(copy).toBeInstanceOf(ProviderError);
    expect(copy.name).toBe("ProviderError");
    expect(copy.code).toBe("9004");
    expect(copy.message).toBe(`fetch ${CUT} failed`);
    expect(copy.stack).toBe(`ProviderError: fetch ${CUT} failed\n    at job (file.ts:1:1)`);
    expect(copy.body).toEqual({ image_url: CUT });
    // The original is not touched.
    expect(error.message).toContain("Maria_passport");
  });

  it("cuts the stack an Error has from the engine (an accessor, not an assigned property)", () => {
    const { target, spies } = installed();
    const error = new Error(`fetch ${URL_WITH_NAME} failed`);
    expect(error.stack).toContain("Maria_passport");

    target.error(error);

    const [copy] = spies.error.mock.calls[0] as [Error];
    expect(copy.stack).not.toContain("Maria_passport");
    expect(copy.stack).toContain(CUT);
    expect(copy.message).toBe(`fetch ${CUT} failed`);
  });

  it("cuts an Error's cause", () => {
    const { target, spies } = installed();
    const error = new Error("outer", { cause: new Error(`inner ${URL_WITH_NAME}`) });

    target.error(error);

    const [copy] = spies.error.mock.calls[0] as [Error];
    expect((copy.cause as Error).message).toBe(`inner ${CUT}`);
  });

  it("a format string still applies: the URL argument is cut, the format passes through", () => {
    const { target, spies } = installed();

    target.warn("x %s y", URL_WITH_NAME);
    target.warn("%o and %j", { a: URL_WITH_NAME }, { b: 1 });

    expect(spies.warn.mock.calls[0]).toEqual(["x %s y", CUT]);
    expect(spies.warn.mock.calls[1]).toEqual(["%o and %j", { a: CUT }, { b: 1 }]);
  });

  it("passes everything with no blob host by identity, the same reference", () => {
    const { target, spies } = installed();
    const object = { a: "https://api.example.com/v1/Maria_passport.jpg", nested: { list: [1, 2, { b: null }] } };
    const array = ["plain", { c: 1 }];
    const error = new Error("plain failure");
    const fn = () => 1;
    const date = new Date(0);
    const symbol = Symbol("s");

    target.log("text", object, array, error, fn, date, symbol, 42, null, undefined, true, BigInt(10));

    const args = spies.log.mock.calls[0];
    expect(args[1]).toBe(object);
    expect(args[2]).toBe(array);
    expect(args[3]).toBe(error);
    expect(args[4]).toBe(fn);
    expect(args[5]).toBe(date);
    expect(args.slice(6)).toEqual([symbol, 42, null, undefined, true, BigInt(10)]);
    expect(args[0]).toBe("text");
  });

  it("passes a class instance by identity, whatever it holds", () => {
    const { target, spies } = installed();
    const response = new (class Reply { url = URL_WITH_NAME; })();
    target.log(response);
    expect(spies.log.mock.calls[0][0]).toBe(response);
  });

  it("a cycle and very deep nesting neither throw nor hang, and the name goes", () => {
    const { target, spies } = installed();
    const cyclic: Record<string, unknown> = { url: URL_WITH_NAME };
    cyclic.self = cyclic;
    cyclic.list = [cyclic];
    const cycleFree: Record<string, unknown> = { other: "x" };
    cycleFree.self = cycleFree;
    let deep: Record<string, unknown> = { url: URL_WITH_NAME };
    for (let level = 0; level < 100_000; level += 1) deep = { next: deep };
    const withDeepName: Record<string, unknown> = { top: URL_WITH_NAME, deep };

    expect(() => target.log(cyclic, cycleFree, withDeepName)).not.toThrow();

    const [copy, same] = spies.log.mock.calls[0] as [Record<string, unknown>, unknown, Record<string, unknown>];
    expect(copy.url).toBe(CUT);
    expect(copy.self).toBe(copy);
    expect((copy.list as unknown[])[0]).toBe(copy);
    expect(same).toBe(cycleFree);
    expect((spies.log.mock.calls[0][2] as { top: string }).top).toBe(CUT);
  }, 10_000);

  it("never breaks a log call when an argument cannot be read", () => {
    const { target, spies } = installed();
    const hostile = new Proxy({}, { ownKeys: () => { throw new Error("trap"); } });
    expect(() => target.log("x", hostile)).not.toThrow();
    expect(spies.log.mock.calls[0][1]).toBe(hostile);
  });

  it("does not run a getter on the object it looks through", () => {
    const { target } = installed();
    const getter = vi.fn(() => "x");
    const object = { url: URL_WITH_NAME };
    Object.defineProperty(object, "lazy", { enumerable: true, get: getter });
    target.log(object);
    expect(getter).not.toHaveBeenCalled();
  });

  it("installing twice wraps once", () => {
    const fake = fakeConsole();
    installConsoleCut(fake.target);
    const wrapped = fake.target.error;
    installConsoleCut(fake.target);
    expect(fake.target.error).toBe(wrapped);

    fake.target.error(URL_WITH_NAME);
    expect(fake.spies.error).toHaveBeenCalledTimes(1);
    expect(fake.spies.error).toHaveBeenCalledWith(CUT);
  });

  it("calls the underlying method on the console itself, and returns what it returns", () => {
    const calls: unknown[] = [];
    const target = {
      log(this: unknown) {
        calls.push(this);
        return "r";
      },
    } as unknown as Console;
    installConsoleCut(target);
    expect(target.log("x")).toBe("r");
    expect(calls[0]).toBe(target);
  });

  it("leaves a method the console does not have alone", () => {
    const target = { log: vi.fn() } as unknown as Console;
    expect(() => installConsoleCut(target)).not.toThrow();
    expect((target as unknown as Record<string, unknown>).error).toBeUndefined();
  });
});

// Cost, in the shape of linearText.guard.test.ts: the best of three runs, a failure
// only for growth over 3x at two size steps AND a material cost; no tight limit.
describe("installConsoleCut costs linear time on a large object", () => {
  const SIZES = [2_500, 5_000, 10_000, 20_000];
  const MATERIAL_MS = 200;

  function bigObject(keys: number, withName: boolean): Record<string, unknown> {
    const object: Record<string, unknown> = {};
    for (let key = 0; key < keys; key += 1) object[`key${key}`] = { text: `value ${key} https://api.example.com/p/${key}`, n: key, list: [key, "x"] };
    if (withName) object.last = URL_WITH_NAME;
    return object;
  }

  function bestOf(run: () => void): number {
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = performance.now();
      run();
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }

  for (const withName of [false, true]) {
    it(`10,000 keys ${withName ? "with a blob URL at the end" : "with no blob host"}: no costly growth, and within a generous budget`, () => {
      const { target } = installed();
      const ms = SIZES.map((size) => {
        const object = bigObject(size, withName);
        return bestOf(() => target.log(object));
      });
      const grew = ms.slice(1).map((value, index) => value > 3 * ms[index]);
      expect(grew.slice(-2).every(Boolean) && ms[ms.length - 1] > MATERIAL_MS, ms.join(", ")).toBe(false);
      // A backstop for a gross case only: about 5 ms for 10,000 keys here.
      expect(ms[2], ms.join(", ")).toBeLessThan(2_000);
    }, 30_000);
  }
});
