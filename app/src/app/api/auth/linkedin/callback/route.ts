import { NextResponse } from "next/server";
import { refusedSaveSettingsUrl } from "@/lib/differentAccount";
import { SAME_END_PARAM, signInEndsSoon } from "@/lib/connectionExpiry";
import { prisma } from "@/lib/db";
import type { ConnectLinkFlow } from "@/lib/connectLink";
import { guardOAuthCallbackSession, oauthCallbackFailed } from "@/lib/oauthCallbackGuard";
import { verifyOAuthState } from "@/lib/oauthState";
import { isWorkspaceOwner } from "@/lib/workspace";
import {
  findAdministeredOrganizations,
  lookupOrganization,
  lookupOrganizationByVanityNameOutcome,
  lookupOrganizationOutcome,
  type OrganizationLookup,
} from "@/server/connections/linkedinOrganizations";
import { createPendingConnection } from "@/server/connections/pendingConnection";
import {
  saveLinkedInConnection,
  type LinkedInOrganization,
  type LinkedInProfile,
} from "@/server/connections/saveConnection";
import { Platform } from "@prisma/client";
import { withConnectLink } from "@/server/connectLink/callback";
import { oauthErrorRedirect } from "@/lib/oauthErrorRedirect";
import { CONNECT_CALL_TIMEOUT_MS, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { refreshExpiresAtFrom } from "@/lib/refreshExpiry";

async function handleCallback(request: Request, link: ConnectLinkFlow | null) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const error = searchParams.get("error");

  if (error) {
    console.error("[LinkedIn OAuth] Authorization error:", error);
    // LinkedIn's own code (user_cancelled_login, unauthorized_scope_error), so
    // Settings tells a cancel from a failure (R44 pages-a L7).
    return oauthErrorRedirect("linkedin", error, process.env.NEXTAUTH_URL!);
  }

  if (!code || !state) {
    console.error("[LinkedIn OAuth] Missing code or state");
    return oauthErrorRedirect("linkedin", "missing_params", process.env.NEXTAUTH_URL!);
  }

  // Verify the signed state. userId must come only from the verified HMAC state.
  // An optional vanity-name hint may be appended after a "." separator (unsigned;
  // used only as an organization lookup fallback, never as a source of identity).
  const [signedState, encodedVanityName] = state.split(".");
  const stateCheck = verifyOAuthState(signedState, link);
  if (!stateCheck.valid || !stateCheck.userId || !stateCheck.workspaceId) {
    console.error("[LinkedIn OAuth] Invalid state");
    return oauthErrorRedirect("linkedin", "invalid_state", process.env.NEXTAUTH_URL!);
  }

  const userId = stateCheck.userId;
  // Team Workspaces (Task 6, design §5): workspaceId now rides the signed
  // state itself (embedded at /start, verified above) — no separate
  // resolve/provision DB call needed at all, which is what fixes the Task 2
  // review note's "early-resolution quirk": the OLD `resolveWorkspaceForUser`
  // call sat here, before the config check and every LinkedIn API call
  // below, doing a DB round trip that was wasted whenever any of THOSE later
  // steps failed. Reused below at Strategy 4's existing-connection lookup and
  // the final upsert, same two call sites as before.
  const workspaceId = stateCheck.workspaceId;

  try {
    // Connection-CSRF guard: the browser finishing this flow must be signed
    // in as the user carried by the SIGNED state (never the unsigned vanity
    // suffix). Before the code exchange; writes nothing.
    const sessionRedirect = await guardOAuthCallbackSession({
      platform: "linkedin",
      stateUserId: userId,
      baseUrl: process.env.NEXTAUTH_URL!,
      link,
    });
    if (sessionRedirect) {
      return sessionRedirect;
    }

    // Re-verify the caller is STILL an owner of this workspace before writing
    // a connection — ownership could have changed between the redirect to
    // LinkedIn and this return trip. Checked here (right after the session
    // check, before the config check and any LinkedIn API calls) so an
    // unauthorized request fails fast instead of spending a token exchange and
    // several organization-lookup calls first.
    if (!(await isWorkspaceOwner(userId, workspaceId))) {
      return oauthErrorRedirect("linkedin", "not_workspace_owner", process.env.NEXTAUTH_URL!);
    }

    const clientId = process.env.LINKEDIN_CLIENT_ID;
    const clientSecret = process.env.LINKEDIN_CLIENT_SECRET;
    const redirectUri = process.env.LINKEDIN_REDIRECT_URI;

    if (!clientId || !clientSecret || !redirectUri) {
      console.error("[LinkedIn OAuth] Missing environment variables");
      return oauthErrorRedirect("linkedin", "not_configured", process.env.NEXTAUTH_URL!);
    }

    // Exchange authorization code for access token
    console.log("[LinkedIn OAuth] Exchanging code for token", { userId });
    
    const tokenResponse = await fetchWithinLimit("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
      }),
    }, CONNECT_CALL_TIMEOUT_MS);

    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      console.error("[LinkedIn OAuth] Token exchange failed", {
        status: tokenResponse.status,
        error: errorText,
      });
      return oauthErrorRedirect("linkedin", "token_exchange_failed", process.env.NEXTAUTH_URL!);
    }

    const tokenData = await tokenResponse.json();
    console.log("[LinkedIn OAuth] Token received", {
      expiresIn: tokenData.expires_in,
      scope: tokenData.scope,
    });

    // No member profile: the app requests no profile scope (lib/oauthScopes.ts
    // LINKEDIN_SCOPES) and posts as the company page, so the legacy /v2/me call
    // it used to make always failed. The connection is named after the page.
    const profile: LinkedInProfile = {
      sub: `linkedin_${Date.now()}`,
      name: "LinkedIn User",
      email: null,
      picture: null,
    };

    // R67 pages-a-2 L1: whether LinkedIn sent them, never the member's id or name.
    console.log("[LinkedIn OAuth] Profile data", {
      hasSub: !!profile.sub,
      hasName: !!profile.name,
      hasEmail: !!profile.email,
    });

    // The company pages the member administers, through LinkedIn's versioned
    // REST APIs (server/connections/linkedinOrganizations.ts). Until 2026-11
    // this tried /v2/organizationalEntityAcls, /v2/organizations?q=roleAssignee
    // and /rest/organizations?q=roleAssignee under the sunset 202405 version;
    // organizationAcls replaces all three.
    let organizations: LinkedInOrganization[] = [];

    // Strategy 1: organizationAcls (approved ADMINISTRATOR roles), with each
    // page's name from GET /rest/organizations/{id}.
    console.log("[LinkedIn OAuth] Attempting to fetch organizations - Strategy 1: organizationAcls");
    const administered = await findAdministeredOrganizations(tokenData.access_token);
    if (administered && administered.length > 0) {
      organizations = administered;
      console.log("[LinkedIn OAuth] Strategy 1 SUCCESS", {
        count: organizations.length,
      });
    } else {
      console.log("[LinkedIn OAuth] Strategy 1 found no organizations", {
        failed: administered === null,
      });
    }

    // organizationAcls answered, and the member administers no page: that list
    // is LinkedIn's own, so no fallback may connect a page by name (2026-11-09,
    // live: a page found that way refused every post). The fallbacks below are
    // only for when organizationAcls could not be read at all.
    if (administered !== null && administered.length === 0) {
      return oauthErrorRedirect("linkedin", "no_admin_pages", process.env.NEXTAUTH_URL!);
    }

    // Strategy 2: Check if user has a previous LinkedIn connection with organization data
    if (organizations.length === 0) {
      console.log("[LinkedIn OAuth] Checking for existing LinkedIn connection");
      
      try {
        const existingConnection = await prisma.socialConnection.findUnique({
          where: {
            workspaceId_platform: {
              workspaceId,
              platform: "linkedin" as Platform,
            },
          },
        });
        
        if (existingConnection?.metadata) {
          const metadata = existingConnection.metadata as { organizations?: LinkedInOrganization[] };
          const previousOrgs = metadata.organizations || [];
          
          if (previousOrgs.length > 0 && previousOrgs[0].id !== undefined) {
            console.log("[LinkedIn OAuth] Found organization from previous connection");
            
            // Verify the organization is still accessible with new token
            const org = await lookupOrganization(tokenData.access_token, String(previousOrgs[0].id));
            if (org) {
              organizations = [{
                id: org.id,
                name: org.name || previousOrgs[0].name,
                vanityName: org.vanityName || previousOrgs[0].vanityName || null,
              }];
              console.log("[LinkedIn OAuth] Previous organization verified and reused!");
            } else {
              console.log("[LinkedIn OAuth] Previous organization verification failed");
            }
          }
        }
      } catch (error) {
        console.log("[LinkedIn OAuth] Error checking previous connection:", error);
      }
    }

    // Strategy 3: Check if organization was provided in the state
    // R54 platform-clients L1: why the hint found no page, so a LinkedIn that
    // refused or didn't answer isn't reported as a wrong address.
    let hintLookup: OrganizationLookup["outcome"] | null = null;
    if (organizations.length === 0) {
      console.log("[LinkedIn OAuth] Checking for organization in state/session");
      
      // Check if user provided vanity name/ID in the authorization state
      // This will be set if user came from the setup page (appended, unsigned segment)
      const vanityName = encodedVanityName
        ? Buffer.from(encodedVanityName, "base64url").toString("utf8")
        : undefined;
      
      if (vanityName) {
        // Check if it's a numeric ID or a vanity name
        const isNumericId = /^\d+$/.test(vanityName);
        
        if (isNumericId) {
          // Strategy 3a: Direct lookup by numeric organization ID
          // R65 client-journey-2 L1: whether a hint was sent, never its value.
          console.log("[LinkedIn OAuth] Attempting to lookup organization by ID", { hasVanityName: true });
          const lookup = await lookupOrganizationOutcome(tokenData.access_token, vanityName);
          hintLookup = lookup.outcome;
          if (lookup.outcome === "found") {
            const org = lookup.organization;
            organizations = [{
              id: org.id,
              name: org.name,
              vanityName: org.vanityName || null,
            }];
            console.log("[LinkedIn OAuth] Organization found by ID!");
          }
        } else {
          // Strategy 3b: Lookup by vanity name
          console.log("[LinkedIn OAuth] Attempting to lookup organization by vanity name", { hasVanityName: true });
          const lookup = await lookupOrganizationByVanityNameOutcome(tokenData.access_token, vanityName);
          hintLookup = lookup.outcome;
          if (lookup.outcome === "found") {
            const org = lookup.organization;
            organizations = [{
              id: org.id,
              name: org.name,
              vanityName: org.vanityName,
            }];
            console.log("[LinkedIn OAuth] Organization found by vanity name!");
          }
        }
      }
    }

    // If still no organization, redirect to setup page. After the dialog's
    // page address found nothing, the dialog says so; reopened as on a first
    // try, it looped with nothing saying why (R53 new-customer L1). A lookup
    // LinkedIn refused or didn't answer says so instead (R54 platform-clients L1).
    if (organizations.length === 0) {
      const setup = hintLookup === "not_found" ? "not_found" : hintLookup === "failed" ? "lookup_failed" : "true";
      console.warn("[LinkedIn OAuth] No organizations found - redirecting to setup", { setup });
      return NextResponse.redirect(
        new URL(`/settings?linkedin_setup=${setup}`, process.env.NEXTAUTH_URL!)
      );
    }

    console.log("[LinkedIn OAuth] Final organizations result", {
      count: organizations.length,
    });

    // Calculate token expiry
    const expiresAt = new Date(Date.now() + tokenData.expires_in * 1000);
    const refreshToken: string | null = tokenData.refresh_token || null;
    // R96: the refresh token lasts a fixed 365 days and refreshing does not
    // extend it, so its end is stored and warned about a week ahead.
    const refreshExpiresAt = refreshToken ? refreshExpiresAtFrom(tokenData.refresh_token_expires_in) : null;
    const scope: string | null = tokenData.scope || null;

    // Several company pages (an agency administering its own and its
    // clients'): connect none of them yet — the user chooses one in Settings.
    if (organizations.length > 1) {
      const pendingId = await createPendingConnection({
        workspaceId,
        userId,
        connectLinkId: link?.id ?? null,
        payload: {
          platform: "linkedin",
          token: {
            accessToken: tokenData.access_token,
            refreshToken,
            expiresAt: expiresAt.toISOString(),
            refreshExpiresAt: refreshExpiresAt?.toISOString() ?? null,
            scope,
          },
          profile,
          organizations,
        },
      });
      console.log("[LinkedIn OAuth] Several organizations found; waiting for the user to choose", {
        userId,
        count: organizations.length,
      });
      return NextResponse.redirect(
        new URL(`/settings?choose=${encodeURIComponent(pendingId)}`, process.env.NEXTAUTH_URL!)
      );
    }

    // Upsert social connection
    const saved = await saveLinkedInConnection({
      userId,
      workspaceId,
      viaConnectLink: link !== null,
      token: { accessToken: tokenData.access_token, refreshToken, expiresAt, refreshExpiresAt, scope },
      profile,
      organization: organizations[0],
    });
    if (!saved.ok) {
      // R6 review low 1: a different account (or, for Business Profile, one
      // that couldn't be checked) than the one connected; nothing changed.
      return NextResponse.redirect(refusedSaveSettingsUrl(process.env.NEXTAUTH_URL!, Platform.linkedin, saved));
    }

    console.log("[LinkedIn OAuth] Connection saved successfully", { userId });

    const settingsUrl = new URL("/settings?success=linkedin_connected", process.env.NEXTAUTH_URL!);
    // Unconfirmed (R7 client-journey): LinkedIn may answer a reconnect with the
    // same end date; then the new sign-in already ends inside the warning
    // window, and Settings (or /c) says so instead of nothing.
    if (signInEndsSoon(Platform.linkedin, { expiresAt, refreshToken, refreshExpiresAt })) {
      settingsUrl.searchParams.set(SAME_END_PARAM, "1");
    }
    return NextResponse.redirect(settingsUrl);
  } catch (error) {
    return oauthCallbackFailed({
      platform: "linkedin",
      baseUrl: process.env.NEXTAUTH_URL!,
      error,
    });
  }
}

export const GET = withConnectLink("linkedin", handleCallback);
