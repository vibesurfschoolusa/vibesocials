import { CONNECT_CALL_TIMEOUT_MS, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { META_GRAPH_BASE_URL } from "@/lib/metaGraph";
import { metaDeclinedSuffix } from "@/lib/oauthResult";

/**
 * Fix round 2: the permissions a connect is refused without: only those a
 * publish path uses, as the clients and Meta's references they cite say.
 *  - facebook_page: POST /{page}/photos, /videos, /feed, /photo_stories and
 *    /video_stories "need pages_manage_posts, pages_read_engagement and
 *    pages_show_list" (facebookPageClient.ts, Page photos/videos and Page
 *    Stories references).
 *  - instagram: /{ig-user}/media and /media_publish need instagram_basic and
 *    instagram_content_publish, with pages_show_list and pages_read_engagement
 *    as Meta's dependencies of instagram_content_publish (lib/oauthScopes.ts).
 * business_management is asked for but optional: it only lists a Page that a
 * business portfolio owns, and a Page outside one posts without it. R106-P:
 * when no Page came back and it was switched off, that is the cause, so the
 * callback refuses with {@link PORTFOLIO_DECLINED} instead of "no Page".
 */
export const META_NEEDED_PERMISSIONS = {
  facebook_page: ["pages_show_list", "pages_manage_posts", "pages_read_engagement"],
  instagram: ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement"],
} as const satisfies Record<"facebook_page" | "instagram", readonly string[]>;

/** R106-P: the code suffix for business_management switched off and no Page listed. */
export const PORTFOLIO_DECLINED = metaDeclinedSuffix("business_management");

/**
 * R105-P: the one read of the permissions a Meta sign-in granted, shared by the
 * Facebook Page and Instagram callbacks. GET /me/permissions answers a `data`
 * list of `{ permission, status }`, where status is "granted" or "declined"
 * (developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow).
 *
 * Returns `refusal`, the error code suffix for the callback's
 * oauthErrorRedirect, or null when every permission in
 * META_NEEDED_PERMISSIONS[platform] was left on, and `portfolioDeclined`,
 * whether business_management was switched off (R106-P: used only when the
 * Pages list comes back empty). `refusal` is:
 *  - `declined_<permission>` (lib/oauthResult.ts) for the first needed one
 *    switched off. Any other (business_management, or email) never refuses.
 *  - `permissions_unread` when the answer isn't such a list (a refused or
 *    failed call, or an unexpected body): the callback refuses, as it does
 *    when another Graph read fails, and Settings shows the failed-connect
 *    sentence. A timeout or a dropped connection throws, which the callback's
 *    catch answers with `<platform>_connect_failed`.
 * Only the status is logged, never the token or the body.
 */
export async function readMetaPermissions(
  accessToken: string,
  platform: keyof typeof META_NEEDED_PERMISSIONS,
  logTag: string,
): Promise<{ refusal: string | null; portfolioDeclined: boolean }> {
  const needed: readonly string[] = META_NEEDED_PERMISSIONS[platform];
  const url = new URL(`${META_GRAPH_BASE_URL}/me/permissions`);
  url.searchParams.set("access_token", accessToken);
  const response = await fetchWithinLimit(url.toString(), undefined, CONNECT_CALL_TIMEOUT_MS);
  const body = response.ok ? ((await response.json().catch(() => null)) as { data?: unknown } | null) : null;
  if (!body || !Array.isArray(body.data)) {
    console.error(`${logTag} Couldn't read the granted permissions`, { status: response.status });
    return { refusal: "permissions_unread", portfolioDeclined: false };
  }
  const declined = new Set(
    body.data.flatMap((entry: unknown) => {
      const { permission, status } = (entry ?? {}) as { permission?: unknown; status?: unknown };
      return typeof permission === "string" && status === "declined" ? [permission] : [];
    }),
  );
  const portfolioDeclined = declined.has("business_management");
  const first = needed.find((permission) => declined.has(permission));
  if (first === undefined) return { refusal: null, portfolioDeclined };
  console.warn(`${logTag} A needed permission was switched off; nothing saved`, { permission: first });
  return { refusal: metaDeclinedSuffix(first), portfolioDeclined };
}
