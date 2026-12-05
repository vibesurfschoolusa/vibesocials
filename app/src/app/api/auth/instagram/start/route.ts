import { NextRequest, NextResponse } from "next/server";
import { INSTAGRAM_SCOPES } from "@/lib/oauthScopes";

import { META_OAUTH_DIALOG_URL } from "@/lib/metaGraph";
import { createOAuthState } from "@/lib/oauthState";
import { requireOwnerContextForOAuthStart } from "@/lib/workspace";
import { oauthErrorRedirect } from "@/lib/oauthErrorRedirect";
import { signedOutConnectRedirect } from "@/lib/signedOutConnect";

export async function GET(request: NextRequest) {
  const contextOrRedirect = await requireOwnerContextForOAuthStart(
    request,
    "instagram_not_workspace_owner",
  );
  if (contextOrRedirect instanceof NextResponse) {
    return contextOrRedirect;
  }
  if (!contextOrRedirect) {
    return signedOutConnectRedirect(request.url);
  }
  const { user, workspace } = contextOrRedirect;

  const clientId = process.env.FACEBOOK_APP_ID;
  const redirectUri = process.env.INSTAGRAM_REDIRECT_URI;

  if (!clientId || !redirectUri) {
    return oauthErrorRedirect("instagram", "not_configured", request.url);
  }

  const encodedState = createOAuthState({ userId: user.id, workspaceId: workspace.id });

  // Instagram uses Facebook OAuth with specific scopes
  const authUrl = new URL(META_OAUTH_DIALOG_URL);
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set(
    "scope",
    // Only what the app uses (2026-11-09, for Meta App Review): no comment
    // or message permissions (lib/oauthScopes.ts).
    INSTAGRAM_SCOPES.join(","),
  );
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("state", encodedState);
  // R105-P: Facebook asks again for a permission the person declined only
  // with this, so a Reconnect after a removed permission can restore it
  // (developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow).
  authUrl.searchParams.set("auth_type", "rerequest");

  return NextResponse.redirect(authUrl.toString());
}
