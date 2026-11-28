import { cutBlobUrls, mentionsBlobHost } from "./blobKey";

// R70 review M1: about 400 direct console.* calls write to the Vercel log without
// going through the logger, and some print a provider's raw reply (auto-caption's
// error body, Instagram's "media could not be fetched from this URI", assertOk's
// body). Those can quote a stored file's address, which ends in the customer's
// file name. Cutting at each call site is what R65 to R69 kept doing, so the cut
// is made once, here, on the console itself. Pure and edge-safe: no Node imports.
//
// An argument with no blob host in it reaches the console as the very same value,
// so an ordinary log prints exactly as before, and a format string ("%s", "%o")
// still works because only the arguments are replaced, never the format.

const METHODS = ["log", "info", "warn", "error", "debug"] as const;
const INSTALLED = Symbol.for("vibesocials.consoleCut");

/** Objects nested deeper than this are not looked through (as the logger's own bound). */
const MAX_DEPTH = 16;

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** An Error, an array or a plain object: what a provider's reply, once parsed, is made of. */
function isWalked(value: object): boolean {
  return value instanceof Error || Array.isArray(value) || isPlainObject(value);
}

/** The own keys to look through: all of an Error's (message and stack are not enumerable), the enumerable ones of anything else. */
function walkedKeys(value: object): Array<string | symbol> {
  return value instanceof Error ? Reflect.ownKeys(value) : Object.keys(value);
}

/**
 * The descriptor of an own property with a readable value. V8 keeps an Error's
 * stack as an own accessor, not a data property, so it is read through the Error
 * (a built-in read, no code of ours is run) and handed back as a data property.
 */
function dataDescriptor(value: object, key: string | symbol | number): PropertyDescriptor | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor && "value" in descriptor) return descriptor;
  if (descriptor && value instanceof Error && key === "stack" && typeof value.stack === "string") {
    return { value: value.stack, writable: true, enumerable: false, configurable: true };
  }
  return undefined;
}

/**
 * Whether a blob host stands in a string inside `value`. A property that is a
 * getter is never called: a log call must not run code.
 */
function holdsBlobHost(value: unknown, depth: number, seen: Set<object>): boolean {
  if (typeof value === "string") return mentionsBlobHost(value);
  if (value === null || typeof value !== "object" || depth > MAX_DEPTH || seen.has(value) || !isWalked(value)) return false;
  seen.add(value);
  for (const key of walkedKeys(value)) {
    const descriptor = dataDescriptor(value, key);
    if (descriptor && holdsBlobHost(descriptor.value, depth + 1, seen)) return true;
  }
  return false;
}

/** A copy of `value` with every blob URL in its strings cut; a cycle is copied as a cycle. */
function copyCut(value: unknown, depth: number, copies: Map<object, unknown>): unknown {
  if (typeof value === "string") return cutBlobUrls(value);
  if (value === null || typeof value !== "object" || depth > MAX_DEPTH || !isWalked(value)) return value;
  const known = copies.get(value);
  if (known) return known;

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    copies.set(value, copy);
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = dataDescriptor(value, index);
      if (descriptor) copy[index] = copyCut(descriptor.value, depth + 1, copies);
    }
    return copy;
  }

  // An Error keeps its prototype (so instanceof, name and the class's methods hold), its
  // own properties and its cause; a plain object keeps its enumerable ones.
  const copy = Object.create(Object.getPrototypeOf(value)) as object;
  copies.set(value, copy);
  for (const key of walkedKeys(value)) {
    const data = dataDescriptor(value, key);
    if (data) {
      data.value = copyCut(data.value, depth + 1, copies);
      Object.defineProperty(copy, key, data);
      continue;
    }
    // A getter or setter of the object's own is kept as it is; it is never called here.
    const accessor = Object.getOwnPropertyDescriptor(value, key);
    if (accessor) Object.defineProperty(copy, key, accessor);
  }
  return copy;
}

/** `value` as it should be logged: the same value if no blob host is in it, else a cut copy. */
function cutArgument(value: unknown): unknown {
  if (typeof value === "string") return cutBlobUrls(value);
  if (value === null || typeof value !== "object") return value;
  try {
    return holdsBlobHost(value, 0, new Set()) ? copyCut(value, 0, new Map()) : value;
  } catch {
    // An argument that cannot be read (a hostile Proxy) is logged as it was: a log call never throws.
    return value;
  }
}

/**
 * Wraps `log`, `info`, `warn`, `error` and `debug` of `target` so every argument
 * is cut (see above). Installing twice wraps once. The wrapper calls the method it
 * replaced on `target` itself and returns what that returns.
 */
export function installConsoleCut(target: Console): void {
  const marked = target as unknown as Record<symbol, unknown>;
  if (marked[INSTALLED]) return;
  Object.defineProperty(target, INSTALLED, { value: true, enumerable: false });
  for (const method of METHODS) {
    const original = target[method];
    if (typeof original !== "function") continue;
    target[method] = (...args: unknown[]): void => original.apply(target, args.map(cutArgument));
  }
}
