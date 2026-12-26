import { beforeEach, describe, expect, it, vi } from "vitest";

// Red team follow-up 2026-12-24: the checks a write repeats inside its own
// transaction, so a request held open past a reset, demotion or removal
// changes nothing.
const m = vi.hoisted(() => ({
  steps: [] as string[],
  rows: [] as { sessionVersion: number; role: string | null }[],
}));

vi.mock("./db", () => {
  const tx = {
    $executeRaw: async (_sql: unknown, key: string) => {
      m.steps.push(`lock ${key}`);
      return 0;
    },
    $queryRaw: async (sql: readonly string[], ...values: unknown[]) => {
      m.steps.push(`read ${values.join(",")}`);
      expect(sql.join("?")).toContain("FOR NO KEY UPDATE");
      return m.rows;
    },
  };
  return { prisma: { ...tx, $transaction: async (work: (client: unknown) => unknown) => work(tx) } };
});

import { NextResponse } from "next/server";

import { authorityGoneResponse, ownerAuthorityGone, ownerTransaction, sessionGone } from "./currentAuthority";
import { prisma } from "./db";
import { SIGNED_OUT_ERROR } from "./signedOutMessage";
import { ROLE_CHANGED_MESSAGE } from "./workspaceChanged";

const USER = { id: "user-1", sessionVersion: 3 };
const CONTEXT = { user: USER, workspace: { id: "ws-1" } };

beforeEach(() => {
  m.steps = [];
  m.rows = [{ sessionVersion: 3, role: "owner" }];
});

describe("sessionGone", () => {
  it.each([
    ["the session is the one the request read", [{ sessionVersion: 3, role: null }], null],
    ["a reset, password change or sign-out-everywhere bumped it", [{ sessionVersion: 4, role: null }], "signed_out"],
    ["the account is gone", [], "signed_out"],
  ])("%s", async (_label, rows, expected) => {
    m.rows = rows;
    await expect(sessionGone(prisma, USER)).resolves.toBe(expected);
  });
});

describe("ownerAuthorityGone", () => {
  it.each([
    ["still an owner", [{ sessionVersion: 3, role: "owner" }], null],
    ["made a member meanwhile", [{ sessionVersion: 3, role: "member" }], "role_changed"],
    ["removed meanwhile", [{ sessionVersion: 3, role: null }], "role_changed"],
    ["signed out meanwhile, whatever the role", [{ sessionVersion: 4, role: "owner" }], "signed_out"],
    ["the account is gone", [], "signed_out"],
  ])("%s", async (_label, rows, expected) => {
    m.rows = rows;
    await expect(ownerAuthorityGone(prisma, USER, "ws-1")).resolves.toBe(expected);
  });
});

describe("ownerTransaction", () => {
  it("takes the ws-owners lock, reads the caller again, then writes", async () => {
    const result = await ownerTransaction(CONTEXT, async () => {
      m.steps.push("write");
      return "done";
    });
    expect(result).toBe("done");
    expect(m.steps).toEqual(["lock ws-owners:ws-1", "read ws-1,user-1", "write"]);
  });

  it("answers instead of writing when the authority is gone", async () => {
    m.rows = [{ sessionVersion: 3, role: "member" }];
    const write = vi.fn();
    const result = await ownerTransaction(CONTEXT, write);
    expect(write).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(NextResponse);
  });
});

describe("authorityGoneResponse", () => {
  it("is the signed-out 401 and the owner gate's 403", async () => {
    const signedOut = authorityGoneResponse("signed_out");
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("x-signed-out")).toBe("1");
    await expect(signedOut.json()).resolves.toEqual({ error: SIGNED_OUT_ERROR });
    const role = authorityGoneResponse("role_changed");
    expect(role.status).toBe(403);
    await expect(role.json()).resolves.toEqual({ error: ROLE_CHANGED_MESSAGE });
  });
});
