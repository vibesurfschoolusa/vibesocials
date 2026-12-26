import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";

import { lockWorkspaceOwners } from "@/server/account/deleteWorkspace";

import { prisma } from "./db";
import { SIGNED_OUT_ERROR, signedOutResponse } from "./signedOutResponse";
import { ROLE_CHANGED_MESSAGE } from "./workspaceChanged";

/**
 * Red team follow-up 2026-12-24: a request reads the session and role, then
 * waits for its body. Held open, it could finish after a password reset, a
 * demotion or a removal and write on that old answer. So a write that grants
 * lasting access or destroys data asks again here, inside its own transaction.
 */
export type AuthorityGone = "signed_out" | "role_changed";

type Caller = { id: string; sessionVersion: number };
type Reader = Pick<Prisma.TransactionClient, "$queryRaw">;

/**
 * Whether this session was ended since the request read it. Locks the User row
 * until the transaction ends, so a reset lands either before this (and is seen)
 * or after the commit (and cleans up what was written). NO KEY UPDATE conflicts
 * with that reset but not with other inserts that only reference the user.
 */
export async function sessionGone(db: Reader, caller: Caller): Promise<AuthorityGone | null> {
  const [row] = await db.$queryRaw<{ sessionVersion: number }[]>`
    SELECT "sessionVersion" FROM "User" WHERE "id" = ${caller.id} FOR NO KEY UPDATE`;
  return row && row.sessionVersion === caller.sessionVersion ? null : "signed_out";
}

/**
 * sessionGone, and whether the caller is no longer an owner of the workspace.
 * The role holds until the commit only under the ws-owners lock, which every
 * change of an owner takes; take that lock first (ownerTransaction does).
 */
export async function ownerAuthorityGone(
  db: Reader,
  caller: Caller,
  workspaceId: string,
): Promise<AuthorityGone | null> {
  const [row] = await db.$queryRaw<{ sessionVersion: number; role: string | null }[]>`
    SELECT u."sessionVersion", m."role"
    FROM "User" u
    LEFT JOIN "WorkspaceMember" m ON m."userId" = u."id" AND m."workspaceId" = ${workspaceId}
    WHERE u."id" = ${caller.id}
    FOR NO KEY UPDATE OF u`;
  if (!row || row.sessionVersion !== caller.sessionVersion) return "signed_out";
  return row.role === "owner" ? null : "role_changed";
}

const GONE_MESSAGE: Record<AuthorityGone, string> = {
  signed_out: SIGNED_OUT_ERROR,
  role_changed: ROLE_CHANGED_MESSAGE,
};

/** The answers the session and owner gates give: the signed-out 401, or the 403 to reload. */
export function authorityGoneResponse(gone: AuthorityGone): NextResponse {
  return gone === "signed_out"
    ? signedOutResponse()
    : NextResponse.json({ error: GONE_MESSAGE[gone] }, { status: 403 });
}

/** Thrown inside a deletion transaction, so it rolls back; `message` is the answer's sentence. */
export class AuthorityGoneError extends Error {
  constructor(readonly gone: AuthorityGone) {
    super(GONE_MESSAGE[gone]);
    this.name = "AuthorityGoneError";
  }
}

/**
 * Runs an owner's write in a transaction, under the ws-owners lock, only if
 * the caller is still signed in and still an owner. Otherwise nothing is
 * written and the result is the answer to return:
 *
 *   const link = await ownerTransaction(context, async (tx) => ...);
 *   if (link instanceof NextResponse) return link;
 */
export async function ownerTransaction<T>(
  context: { user: Caller; workspace: { id: string } },
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T | NextResponse> {
  return prisma.$transaction(async (tx) => {
    await lockWorkspaceOwners(tx, context.workspace.id);
    const gone = await ownerAuthorityGone(tx, context.user, context.workspace.id);
    return gone ? authorityGoneResponse(gone) : write(tx);
  });
}
