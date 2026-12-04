import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// R85-A fix round 1: the kind each route passes to deliverAccountEmail decides
// its caps (lib/accountEmails.ts). A notice about the holder's own action is
// never capped; a link a stranger can ask for is.
const EXPECTED: Record<string, string[]> = {
  "forgot-password/route.ts": ["password-reset"],
  "register/route.ts": ["verify"],
  "resend-verification/route.ts": ["verify"],
  "change-email/route.ts": ["email-change"],
  "change-email/confirm/route.ts": ["notice"],
  "change-email/undo/route.ts": ["notice"],
  "change-password/route.ts": ["notice"],
  "account/route.ts": ["notice"],
};

/** The kind named in each deliverAccountEmail(...) call in `source`. */
function kindsIn(source: string): string[] {
  const kinds: string[] = [];
  for (const match of source.matchAll(/deliverAccountEmail\(/g)) {
    let depth = 0;
    let end = match.index! + "deliverAccountEmail".length;
    for (; end < source.length; end += 1) {
      if (source[end] === "(") depth += 1;
      if (source[end] === ")" && --depth === 0) break;
    }
    const call = source.slice(match.index!, end + 1);
    kinds.push(call.match(/"(notice|password-reset|verify|email-change)"/)?.[1] ?? "?");
  }
  return kinds;
}

describe("the kind of every account email", () => {
  it.each(Object.entries(EXPECTED))("%s sends %j", (file, kinds) => {
    expect(kindsIn(readFileSync(join(__dirname, file), "utf8"))).toEqual(kinds);
  });
});
