import { CONNECT_CALL_TIMEOUT_MS, fetchWithinLimit } from "@/lib/fetchWithTimeout";
import { META_GRAPH_BASE_URL } from "@/lib/metaGraph";
import { metaDeclinedSuffix } from "@/lib/oauthResult";

/**
 * R105-P: the one read of the permissions a Meta sign-in granted, shared by the
 * Facebook Page and Instagram callbacks. GET /me/permissions answers a `data`
 * list of `{ permission, status }`, where status is "granted" or "declined"
 * (developers.facebook.com/docs/facebook-login/guides/advanced/manual-flow).
 *
 * Returns the error code suffix for the callback's oauthErrorRedirect, or null
 * when every permission in `needed` was left on:
 *  - `declined_<permission>` (lib/oauthResult.ts) for the first needed one
 *    switched off. One the app doesn't ask for (email, say) never refuses.
 *  - `permissions_unread` when the answer isn't such a list (a refused or
 *    failed call, or an unexpected body): the callback refuses, as it does
 *    when another Graph read fails, and Settings shows the failed-connect
 *    sentence. A timeout or a dropped connection throws, which the callback's
 *    catch answers with `<platform>_connect_failed`.
 * Only the status is logged, never the token or the body.
 */
export async function metaPermissionsRefusal(
  accessToken: string,
  needed: readonly string[],
  logTag: string,
): Promise<string | null> {
  const url = new URL(`${META_GRAPH_BASE_URL}/me/permissions`);
  url.searchParams.set("access_token", accessToken);
  const response = await fetchWithinLimit(url.toString(), undefined, CONNECT_CALL_TIMEOUT_MS);
  const body = response.ok ? ((await response.json().catch(() => null)) as { data?: unknown } | null) : null;
  if (!body || !Array.isArray(body.data)) {
    console.error(`${logTag} Couldn't read the granted permissions`, { status: response.status });
    return "permissions_unread";
  }
  const declined = new Set(
    body.data.flatMap((entry: unknown) => {
      const { permission, status } = (entry ?? {}) as { permission?: unknown; status?: unknown };
      return typeof permission === "string" && status === "declined" ? [permission] : [];
    }),
  );
  const first = needed.find((permission) => declined.has(permission));
  if (first === undefined) return null;
  console.warn(`${logTag} A needed permission was switched off; nothing saved`, { permission: first });
  return metaDeclinedSuffix(first);
}
