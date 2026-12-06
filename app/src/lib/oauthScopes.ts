/**
 * The OAuth permissions each connect requests (2026-11-09): only what the app
 * uses, because platform reviews (Meta App Review, Google verification) reject
 * apps that ask for more. Pinned by oauthStarts.test.ts.
 */

/**
 * Facebook Page: pages_show_list (GET /me/accounts), pages_manage_posts
 * (POST /{page}/photos and /videos), pages_read_engagement, which Meta lists
 * as a required dependency of pages_manage_posts, and business_management.
 * No comment moderation.
 *
 * business_management: GET /me/accounts lists a Page that a business portfolio
 * owns only when the token has it. Checked live on 2026-11-09: without it,
 * connecting a portfolio-owned Page returned zero Pages. Most small businesses
 * keep their Page in a portfolio, so this is required.
 */
export const FACEBOOK_PAGE_SCOPES = [
  "pages_show_list",
  "pages_manage_posts",
  "pages_read_engagement",
  "business_management",
] as const;

/**
 * Instagram professional account (through its linked Page): instagram_basic
 * (account id, username, permalinks), instagram_content_publish (media containers
 * and media_publish), pages_show_list + pages_read_engagement (finding the
 * account through its Page; dependencies of instagram_content_publish), and
 * business_management, for a Page owned by a business portfolio (see
 * FACEBOOK_PAGE_SCOPES). No comment or message permissions.
 */
export const INSTAGRAM_SCOPES = [
  "instagram_basic",
  "instagram_content_publish",
  "pages_show_list",
  "pages_read_engagement",
  "business_management",
] as const;

/**
 * YouTube: youtube.upload (videos.insert, multipart and resumable) and
 * youtube.readonly (channels.list mine=true at connect, videos.list statistics).
 * Not youtube.force-ssl: the app never edits, deletes or comments.
 */
/** The upload permission ("Manage your YouTube videos"); the callback refuses a sign-in without it. */
export const YOUTUBE_UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";

export const YOUTUBE_SCOPES = [
  YOUTUBE_UPLOAD_SCOPE,
  "https://www.googleapis.com/auth/youtube.readonly",
] as const;

/**
 * LinkedIn company page (Community Management API): w_organization_social
 * (POST /rest/posts, /rest/images and /rest/videos as the page, and reading a
 * video's processing status) and rw_organization_admin (GET /rest/organizationAcls
 * to find the pages the member administers, and GET /rest/organizations/{id} for
 * each page's name). LinkedIn's docs, checked 2026-11-09: organizationAcls needs
 * r_ or rw_organization_admin, and the app is offered only rw_; the organization
 * lookup lists rw_organization_admin. Not r_organization_social: the app reads
 * no posts. No member profile scope: posts go out as the page.
 */
export const LINKEDIN_SCOPES = ["w_organization_social", "rw_organization_admin"] as const;

/** Google Business Profile: local posts, gallery media and review replies. */
export const GOOGLE_BUSINESS_PROFILE_SCOPES = ["https://www.googleapis.com/auth/business.manage"] as const;

/**
 * Asked with every YouTube and Business Profile sign-in, not part of what a
 * connection needs (googleTokenCovers): Google's tokeninfo names the account
 * (`sub`) only for a sign-in that includes openid (seen live on 6 Dec 2026:
 * a 200 without `sub`), and one live sign-in per Google account
 * (server/platforms/googleAccount.ts) needs that name. A non-sensitive scope.
 */
export const GOOGLE_ACCOUNT_ID_SCOPE = "openid";

/** The `scope` a Google sign-in asks for: the product's own scopes, then openid. */
export function googleSignInScope(scopes: readonly string[]): string {
  return [...scopes, GOOGLE_ACCOUNT_ID_SCOPE].join(" ");
}

/**
 * Pinterest (API v5): pins:write and pins:read (POST /pins, POST /media and
 * GET /media/{id} for a video's processing status), boards:read (GET /boards,
 * to choose the board at connect), boards:write (Pinterest lists it as required
 * for POST /pins; in test mode only, when the account has no board to post to,
 * the app creates one named "Vibe Socials"; it never edits or deletes a board) and user_accounts:read
 * (GET /user_account, for the username shown in Settings). No ads or catalogs
 * scopes. Checked against Pinterest's API description 5.28.0 on 2026-11-10.
 */
export const PINTEREST_SCOPES = [
  "boards:read",
  "boards:write",
  "pins:read",
  "pins:write",
  "user_accounts:read",
] as const;
