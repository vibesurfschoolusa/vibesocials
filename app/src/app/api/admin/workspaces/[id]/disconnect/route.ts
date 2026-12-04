import { after, NextResponse } from "next/server";

import { invalidJsonBodyResponse, readJsonObject } from "@/lib/http";
import { adminNotFoundResponse, adminOtherMethods, requireOperator } from "@/lib/operator";
import { disconnectWorkspacePlatform, validateDisconnectBody } from "@/server/admin/actions";
import { notifyOwnersOfOperatorDisconnect } from "@/server/admin/disconnectEmail";

type AdminWorkspaceRouteContext = { params: Promise<{ id: string }> };

/**
 * POST /api/admin/workspaces/[id]/disconnect { platform, connectionId } — operator only
 * (R85-S item 4). Disconnects the platform as the owner's Disconnect does and
 * records it, to honour a deletion request from whoever connected it. The
 * owners are emailed after the response, so the email never fails the
 * disconnect. Anyone else gets the plain 404 of a route that does not exist.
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
  if (result.status === "replaced") {
    return NextResponse.json(
      {
        error: "This account was replaced since the page loaded. Reload to see the one connected now.",
        code: "CONNECTION_REPLACED",
      },
      { status: 409 },
    );
  }

  if (result.status === "changed") {
    after(() =>
      notifyOwnersOfOperatorDisconnect({
        actionId: result.actionId,
        workspaceId: id,
        workspaceName: result.workspaceName,
        platform: parsed.platform,
      }),
    );
  }
  return NextResponse.json({ ok: true, changed: result.status === "changed" });
}

export const GET = adminOtherMethods.GET;
export const PUT = adminOtherMethods.PUT;
export const PATCH = adminOtherMethods.PATCH;
export const DELETE = adminOtherMethods.DELETE;
export const OPTIONS = adminOtherMethods.OPTIONS;
