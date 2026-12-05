import { after, NextResponse } from "next/server";

import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { adminNotFoundResponse, adminOtherMethods, requireOperator } from "@/lib/operator";
import { platformLabel } from "@/lib/platforms";
import { disconnectWorkspacePlatform, validateDisconnectBody } from "@/server/admin/actions";
import { notifyOwnersOfOperatorDisconnect } from "@/server/admin/disconnectEmail";
import { revokeAtPlatform } from "@/server/connections/revokeAtPlatform";

type AdminWorkspaceRouteContext = { params: Promise<{ id: string }> };

/**
 * POST /api/admin/workspaces/[id]/disconnect { platform, connectionId } — operator only
 * (R85-S item 4). Disconnects the platform as the owner's Disconnect does and
 * records it, to honour a deletion request from whoever connected it. The
 * owners are emailed after the response, so the email never fails the
 * disconnect, and the old token is revoked at the platform then too (R100-V,
 * best effort). Anyone else gets the plain 404 of a route that does not exist.
 */
export async function POST(request: Request, context: AdminWorkspaceRouteContext) {
  const operator = await requireOperator("change");
  if (operator instanceof NextResponse) return operator;

  const { id } = await context.params;
  const body = await readJsonObject(request);
  if (!body) return invalidJsonBodyResponse();
  const parsed = validateDisconnectBody(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const result = await disconnectWorkspacePlatform({
    operator,
    workspaceId: id,
    platform: parsed.platform,
    connectionId: parsed.connectionId,
  });
  if (result.status === "not_found") return adminNotFoundResponse();
  // Fix round 2: a delete that removed nothing changed nothing; the page is out of date.
  if (result.status === "unchanged") {
    return NextResponse.json(
      { error: "Nothing is connected for that platform now. Reload the page.", code: "NOT_CONNECTED" },
      { status: 409 },
    );
  }
  if (result.status !== "changed") {
    return NextResponse.json(
      {
        error:
          result.status === "replaced"
            ? "This account was replaced since the page loaded. Reload to see the one connected now."
            : `This account is not the one connected for ${platformLabel(parsed.platform)} now. Reload the page.`,
        code: "CONNECTION_REPLACED",
      },
      { status: 409 },
    );
  }

  const { actionId, workspaceName, revokes } = result;
  after(() =>
    Promise.all([
      notifyOwnersOfOperatorDisconnect({ actionId, workspaceId: id, workspaceName, platform: parsed.platform }),
      revokeAtPlatform(revokes),
    ]),
  );
  return NextResponse.json({ ok: true, changed: true });
}

export const GET = adminOtherMethods.GET;
export const PUT = adminOtherMethods.PUT;
export const PATCH = adminOtherMethods.PATCH;
export const DELETE = adminOtherMethods.DELETE;
export const OPTIONS = adminOtherMethods.OPTIONS;
