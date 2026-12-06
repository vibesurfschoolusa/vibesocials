import { NextResponse } from "next/server";
import { GOOGLE_BUSINESS_PROFILE_SCOPES, googleSignInScope } from "@/lib/oauthScopes";

import { createOAuthState } from "@/lib/oauthState";
import { requireOwnerContextForOAuthStart } from "@/lib/workspace";
import { oauthErrorRedirect } from "@/lib/oauthErrorRedirect";
import { signedOutConnectRedirect } from "@/lib/signedOutConnect";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const contextOrRedirect = await requireOwnerContextForOAuthStart(
    request,
    "google_business_profile_not_workspace_owner",
  );
  if (contextOrRedirect instanceof NextResponse) {
    return contextOrRedirect;
  }
  if (!contextOrRedirect) {
    return signedOutConnectRedirect(request.url);
  }
  const { user, workspace } = contextOrRedirect;

  const clientId = process.env.GOOGLE_GBP_CLIENT_ID;
  const redirectUriEnv = process.env.GOOGLE_GBP_REDIRECT_URI;

  if (!clientId || !redirectUriEnv) {
    return oauthErrorRedirect("google_business_profile", "not_configured", request.url);
  }

  const state = createOAuthState({ userId: user.id, workspaceId: workspace.id });

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUriEnv);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", googleSignInScope(GOOGLE_BUSINESS_PROFILE_SCOPES));
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", state);

  return NextResponse.redirect(authUrl.toString());
}
