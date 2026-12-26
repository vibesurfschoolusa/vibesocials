import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Review 2026-12-25: a route that checked the caller and then waited for the
 * body could be held open past a password reset, a demotion or a removal, and
 * act on the old answer. So a write reads its body first and asks who is
 * calling after. (lib/currentAuthority.ts is the stronger rule, for writes a
 * reset has to clean up: those ask again inside their transaction.)
 */
const API = path.join(__dirname, "..", "app", "api");

const CALLER = /\b(requireOwnerContext|getWorkspaceContext|ownerGate|getCurrentUser)\(/;
const BODY = /\breadJsonObject\(|\brequest\.(json|formData|text)\(/;
const RECHECKS = /\b(ownerTransaction|ownerAuthorityGone|sessionGone)\(/;

/** Routes that may keep the other order, and why. */
const EXCEPTIONS: Record<string, string> = {
  "auth/change-password": "writes only over the sessionVersion and hash it checked",
  "me/name": "the caller's own display name",
  "me/time-zone": "the caller's own time zone",
};

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return entry.name === "route.ts" ? [full] : [];
  });
}

/** Each write handler of the file, up to the next exported handler, without comments. */
function writeHandlers(source: string): { method: string; body: string }[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const starts = [...code.matchAll(/^export async function (GET|POST|PUT|PATCH|DELETE)\b/gm)];
  return starts.flatMap((start, i) =>
    start[1] === "GET" ? [] : [{ method: start[1], body: code.slice(start.index, starts[i + 1]?.index) }],
  );
}

describe("a write reads its body before it asks who is calling", () => {
  const checked: string[] = [];
  const wrong: string[] = [];
  for (const file of routeFiles(API)) {
    const name = path.relative(API, path.dirname(file)).split(path.sep).join("/");
    const source = readFileSync(file, "utf8");
    if (name in EXCEPTIONS) continue;
    for (const { method, body } of writeHandlers(source)) {
      const caller = body.search(CALLER);
      const read = body.search(BODY);
      if (caller === -1 || read === -1 || RECHECKS.test(body)) continue;
      checked.push(`${method} ${name}`);
      if (caller < read) wrong.push(`${method} ${name}`);
    }
  }

  it("holds in every workspace route", () => {
    expect(wrong).toEqual([]);
  });

  it("looks at the routes that publish, disconnect and save settings", () => {
    expect(checked).toEqual(
      expect.arrayContaining([
        "POST settings",
        "PUT auto-fill",
        "DELETE connections/[platform]",
        "POST posts/[postJobId]/approval",
        "POST posts/[postJobId]/publish",
      ]),
    );
  });
});
