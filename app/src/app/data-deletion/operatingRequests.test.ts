import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * R118-P items 2-5: the Privacy Policy and this page send requests about a
 * person's information to the support address. docs/OPERATING.md says how to
 * answer them with read-only queries the owner runs in Neon's SQL editor.
 * A query naming a table or column that does not exist would fail on the day
 * it is needed, so every quoted name in the section's SQL is checked against
 * the Prisma schema.
 */

const APP = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(APP, path), "utf8").replace(/\r\n/g, "\n");

function section(doc: string, heading: string): string {
  const start = doc.indexOf(`\n## ${heading}\n`);
  expect(start, `docs/OPERATING.md has "${heading}"`).toBeGreaterThanOrEqual(0);
  const next = doc.indexOf("\n## ", start + 1);
  return next === -1 ? doc.slice(start) : doc.slice(start, next);
}

/** Every model and field name in schema.prisma. */
function schemaNames(): Set<string> {
  const schema = read("prisma/schema.prisma");
  const names = new Set<string>();
  let inModel = false;
  for (const line of schema.split("\n")) {
    const model = /^model (\w+) \{/.exec(line);
    if (model) {
      names.add(model[1]);
      inModel = true;
      continue;
    }
    if (line.startsWith("}")) inModel = false;
    const field = /^\s+(\w+)\s+\w/.exec(line);
    if (inModel && field && !line.trim().startsWith("//") && !line.trim().startsWith("@@")) names.add(field[1]);
  }
  return names;
}

const doc = read("../docs/OPERATING.md");
const requests = section(doc, "Requests about a person's information");
const sqlBlocks = [...requests.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1]);

describe("docs/OPERATING.md: requests about a person's information", () => {
  it("has the queries: the account, memberships, posts, media, a client's uploads and review notes", () => {
    const sql = sqlBlocks.join("\n");
    expect(sqlBlocks.length).toBeGreaterThanOrEqual(6);
    for (const table of ['FROM "User"', '"WorkspaceMember"', 'FROM "PostJob"', 'FROM "MediaItem"', "'upload_link'", '"clientNote"']) {
      expect(sql).toContain(table);
    }
  });

  it("every table and column the SQL quotes exists in the schema", () => {
    const names = schemaNames();
    expect(names.has("MediaItem") && names.has("senderName") === false).toBe(true);
    const quoted = sqlBlocks.flatMap((block) => [...block.matchAll(/"([A-Za-z]+)"/g)].map((match) => match[1]));
    expect(quoted.length).toBeGreaterThan(20);
    // Aliases the queries name with AS are not schema names.
    const aliases = new Set(sqlBlocks.flatMap((block) => [...block.matchAll(/\bAS "(\w+)"/g)].map((match) => match[1])));
    const unknown = [...new Set(quoted)].filter((name) => !names.has(name) && !aliases.has(name));
    expect(unknown).toEqual([]);
  });

  it("the reading queries are SELECTs; the only writes are the named UPDATEs that clear a client's words, and step 4's stills", () => {
    const writes = sqlBlocks.filter((block) => /\b(UPDATE|DELETE|INSERT|ALTER|DROP|TRUNCATE)\b/i.test(block));
    expect(writes.length).toBeGreaterThan(0);
    for (const block of writes) {
      // The one DELETE allowed: the stills of the file step 4 marks deleted.
      const others = block.replace(/^DELETE FROM "MediaVideoFrames" WHERE "mediaItemId" = 'MEDIA_ID';$/m, "");
      expect(others).not.toMatch(/\b(DELETE|INSERT|ALTER|DROP|TRUNCATE)\b/i);
      expect(block).toMatch(/^UPDATE "(MediaItem|PostJob)"/m);
      expect(block).toMatch(/WHERE "id" = '/);
    }
  });

  // C1: a video's stills are a row of their own that the file's mark leaves;
  // nothing else removes them for a file marked deleted by hand.
  it("step 4 marks the file deleted and deletes its stills in one transaction", () => {
    const step4 = sqlBlocks.filter((block) => block.includes('DELETE FROM "MediaVideoFrames"'));
    expect(step4).toHaveLength(1);
    const lines = step4[0].trim().split("\n");
    expect(lines[0]).toBe("BEGIN;");
    expect(lines.at(-1)).toBe("COMMIT;");
    expect(lines[1]).toMatch(/^UPDATE "MediaItem" SET "deletedAt" = now\(\)/);
    expect(lines[2]).toBe(`WHERE "id" = 'MEDIA_ID' AND "metadata"->>'source' = 'upload_link';`);
    expect(lines[3]).toBe(`DELETE FROM "MediaVideoFrames" WHERE "mediaItemId" = 'MEDIA_ID';`);
    expect(requests).toContain("A video's stills are stored in a table of their own, not with the file, so they must be deleted with it");
  });

  it("says the 30 days, the support address, and how a correction is made", () => {
    expect(requests).toContain("within 30 days");
    expect(requests).toContain("hello@vibesocials.wtf");
    expect(requests).toContain("Settings, Account");
  });

  it("step 1 of a deletion request finds a member by email too, not only an owner", () => {
    const deletion = section(doc, "A deletion or disconnect request");
    expect(deletion).toContain("A member who owns no workspace");
    expect(deletion).toContain("Requests about a person's information");
  });

  it("the ADMIN_EMAILS rows (who gets the notices, and Settings) say a changed sign-in email ends operator status", () => {
    for (const heading of ["Who gets them", "Settings"]) {
      const rows = section(doc, heading)
        .split("\n")
        .filter((line) => line.startsWith("| `ADMIN_EMAILS`"));
      expect(rows.length, heading).toBe(1);
      expect(rows[0], heading).toContain("changes their sign-in email");
    }
  });

  // R124-K review: a person shown in a file is not its sender, so query 7's name filter can't find it.
  it("finds a file by workspace and dates with no name, and the deletion procedure covers a person shown in a file", () => {
    const byDates = sqlBlocks.filter((block) => block.includes('"createdAt" >=') && block.includes('FROM "MediaItem"'));
    expect(byDates).toHaveLength(1);
    expect(byDates[0]).toContain('"storageLocation"');
    expect(byDates[0]).toContain("'upload_link'");
    expect(byDates[0]).not.toContain("senderName' ILIKE");
    expect(requests).toContain("open each `storageLocation` and compare it with what the person describes");
    const procedure = requests.slice(requests.indexOf("**A client's deletion request**"));
    expect(procedure).toContain("a person shown in a file");
    expect(procedure).toContain("within 14 days");
  });

  it("the notices table lists the operator-email-changed notice", () => {
    expect(section(doc, "The notices")).toMatch(/^\| `operator-email-changed` \|/m);
  });
});
