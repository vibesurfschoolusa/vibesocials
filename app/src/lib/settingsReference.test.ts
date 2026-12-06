import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * R115-C: docs/OPERATING.md's "Settings" table is the operator's one reference
 * for every setting the app reads (what it does, its default, what happens when
 * it is wrong), and app/.env.example lists each. A setting added to the code
 * without either fails here.
 */

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(APP, path), "utf8");

/** Set by Node, Next, Vercel or the CI runner, or by the E2E harness only: not the operator's settings. */
const NOT_SETTINGS = new Set(["NODE_ENV", "NEXT_RUNTIME", "CI", "VERCEL_ENV", "VERCEL_URL", "NEXT_PHASE"]);

/** Every environment variable the app's source reads by name. */
function variablesRead(): string[] {
  const files = readdirSync(join(APP, "src"), { recursive: true, encoding: "utf8" }).filter(
    (file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file),
  );
  const names = new Set<string>();
  for (const file of files) {
    const source = read(join("src", file));
    for (const match of source.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)) names.add(match[1]);
    for (const match of source.matchAll(/\benv\[\s*"([A-Z][A-Z0-9_]+)"\s*\]/g)) names.add(match[1]);
    for (const match of source.matchAll(/\benv(?:Limit|Number|Int)?\(\s*env\s*,\s*"([A-Z][A-Z0-9_]+)"/g)) names.add(match[1]);
  }
  for (const name of [...names]) if (NOT_SETTINGS.has(name) || name.startsWith("E2E_")) names.delete(name);
  return [...names].sort();
}

function settingsSection(): string {
  const doc = read("../docs/OPERATING.md");
  const start = doc.indexOf("\n## Settings\n");
  expect(start, "docs/OPERATING.md has a Settings section").toBeGreaterThanOrEqual(0);
  const next = doc.indexOf("\n## ", start + 1);
  return next === -1 ? doc.slice(start) : doc.slice(start, next);
}

describe("docs/OPERATING.md, Settings", () => {
  it("the parse finds the settings (so it is not empty)", () => {
    expect(variablesRead()).toEqual(
      expect.arrayContaining(["NEXTAUTH_URL", "PINTEREST_API_ENV", "XAI_TEXT_MODEL", "OPENAI_VISION_MODEL", "LIMIT_ACCOUNT_EMAILS_PER_DAY", "ADMIN_EMAILS"]),
    );
  });

  it("has a row for every setting the code reads, and app/.env.example lists each once", () => {
    const section = settingsSection();
    const example = read(".env.example");
    for (const name of variablesRead()) {
      expect(section, name).toMatch(new RegExp(`^\\| [^\\n]*\`${name}\``, "m"));
      const listed = example.match(new RegExp(`^(?:# )?${name}=`, "gm")) ?? [];
      expect(listed.length, `${name} in .env.example`).toBe(1);
    }
  });
});
