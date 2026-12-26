import crypto from "crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Red team follow-up 2026-12-24: these routes read the session and role, then
 * wait for the body. A request held open past a password reset, demotion or
 * removal must write nothing: every write asks again in its transaction,
 * under the ws-owners lock.
 */
const m = vi.hoisted(() => ({
  steps: [] as string[],
  caller: { sessionVersion: 0, role: "owner" as string | null },
}));

vi.mock("@/lib/db", () => {
  const row = {
    id: "row-1",
    platforms: ["tiktok"],
    createdById: "user-1",
    tokenSealed: "",
    uploadCount: 0,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
  };
  const table = (name: string) => ({
    findFirst: async () => row,
    count: async () => 1,
    create: async () => {
      m.steps.push(`create ${name}`);
      return row;
    },
    updateMany: async () => {
      m.steps.push(`update ${name}`);
      return { count: 1 };
    },
    update: async () => {
      m.steps.push(`update ${name}`);
      return row;
    },
  });
  const prisma: Record<string, unknown> = {
    $executeRaw: async (_sql: unknown, key: string) => m.steps.push(`lock ${key}`),
    $queryRaw: async (sql: readonly string[]) =>
      sql.join("").includes('"User"') ? [{ ...m.caller }] : [{ logoUrl: "https://files.example/logos/old.png" }],
    $transaction: async (work: (tx: unknown) => unknown) => work(prisma),
  };
  for (const name of [
    "workspaceReviewLink",
    "workspaceUploadLink",
    "workspaceConnectLink",
    "workspaceInvite",
    "workspaceMember",
    "workspace",
    "pendingBlobDeletion",
  ]) {
    prisma[name] = table(name);
  }
  return { prisma };
});
vi.mock("@/lib/workspace", () => ({
  requireOwnerContext: async () => ({
    user: { id: "user-1", sessionVersion: 0, emailVerifiedAt: new Date() },
    workspace: { id: "ws-1", name: "Surf Co" },
    role: "owner",
  }),
  isWorkspaceOwner: async () => true,
}));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@vercel/blob", () => ({
  put: async () => ({ url: "https://files.example/logos/new.png" }),
  del: async () => undefined,
}));
vi.mock("@/server/workspaceLogo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/workspaceLogo")>()),
  normalizeLogo: async () => Buffer.from("png"),
}));

import { SIGNED_OUT_ERROR } from "@/lib/signedOutMessage";
import { ROLE_CHANGED_MESSAGE } from "@/lib/workspaceChanged";

import * as clientLinks from "./client-links/route";
import * as connectLink from "./connect-link/route";
import * as invites from "./invites/route";
import * as logo from "./logo/route";
import * as reviewLink from "./review-link/route";
import * as uploadLink from "./upload-link/route";

const request = (method: string) =>
  new Request("http://localhost/api/workspaces/x?workspaceId=ws-1", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: "ws-1", platforms: ["tiktok"] }),
  });

const WRITES: Array<[string, () => Promise<Response>]> = [
  ["POST review-link", () => reviewLink.POST(request("POST"))],
  ["DELETE review-link", () => reviewLink.DELETE(request("DELETE"))],
  ["POST upload-link", () => uploadLink.POST(request("POST"))],
  ["DELETE upload-link", () => uploadLink.DELETE(request("DELETE"))],
  ["POST connect-link", () => connectLink.POST(request("POST"))],
  ["DELETE connect-link", () => connectLink.DELETE(request("DELETE"))],
  ["POST client-links", () => clientLinks.POST(request("POST"))],
  ["DELETE client-links", () => clientLinks.DELETE(request("DELETE"))],
  ["POST invites", () => invites.POST(request("POST"))],
  ["DELETE invites", () => invites.DELETE(request("DELETE"))],
  ["POST logo", () => logo.POST(request("POST"))],
  ["DELETE logo", () => logo.DELETE(request("DELETE"))],
];
const writes = () => m.steps.filter((step) => !step.startsWith("lock"));

beforeEach(() => {
  m.steps = [];
  m.caller = { sessionVersion: 0, role: "owner" };
  vi.stubEnv("BILLING_ENABLED", "");
  vi.stubEnv("NEXTAUTH_URL", "https://app.example");
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", crypto.randomBytes(32).toString("base64"));
  vi.stubEnv("TIKTOK_CLIENT_KEY", "k");
  vi.stubEnv("TIKTOK_CLIENT_SECRET", "s");
  vi.stubEnv("TIKTOK_REDIRECT_URI", "r");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(WRITES)("%s", (_name, call) => {
  it("still an owner: writes, under the ws-owners lock taken first", async () => {
    expect((await call()).status).toBe(200);
    expect(m.steps[0]).toBe("lock ws-owners:ws-1");
    expect(writes().length).toBeGreaterThan(0);
  });

  it.each([
    ["made a member", "member"],
    ["removed", null],
  ])("%s while the request was open: the role answer, nothing written", async (_label, role) => {
    m.caller.role = role;
    const response = await call();
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: ROLE_CHANGED_MESSAGE });
    expect(writes()).toEqual([]);
  });

  it("signed out by a reset while the request was open: the signed-out answer, nothing written", async () => {
    m.caller.sessionVersion = 1;
    const response = await call();
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: SIGNED_OUT_ERROR });
    expect(writes()).toEqual([]);
  });
});
