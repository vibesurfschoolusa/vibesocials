import { NextRequest, NextResponse } from "next/server";
import { YOUTUBE_SCOPES, googleSignInScope } from "@/lib/oauthScopes";

import { createOAuthState } from "@/lib/oauthState";
import { requireOwnerContextForOAuthStart } from "@/lib/workspace";
import { oauthErrorRedirect } from "@/lib/oauthErrorRedirect";
import { signedOutConnectRedirect } from "@/lib/signedOutConnect";

export async function GET(request: NextRequest) {
  const contextOrRedirect = await requireOwnerContextForOAuthStart(
    request,
    "youtube_not_workspace_owner",
  );
  if (contextOrRedirect instanceof NextResponse) {
    return contextOrRedirect;
  }
  if (!contextOrRedirect) {
    return signedOutConnectRedirect(request.url);
  }
  const { user, workspace } = contextOrRedirect;

  const clientId = process.env.GOOGLE_GBP_CLIENT_ID;
  const redirectUriEnv = process.env.YOUTUBE_REDIRECT_URI;

  if (!clientId || !redirectUriEnv) {
    return oauthErrorRedirect("youtube", "not_configured", request.url);
  }

  // Sign the state with the canonical HMAC helper so the callback can trust
  // both userId and workspaceId.
  const encodedState = createOAuthState({ userId: user.id, workspaceId: workspace.id });

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUriEnv);
  authUrl.searchParams.set("response_type", "code");
  // Only what the app uses (2026-11-09, for Google verification): upload, and
  // read-only for the channel name and view counts. Not youtube.force-ssl.
  // Plus openid, so Google names the account (lib/oauthScopes.ts).
  authUrl.searchParams.set("scope", googleSignInScope(YOUTUBE_SCOPES));
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", encodedState);

  return NextResponse.redirect(authUrl.toString());
}
