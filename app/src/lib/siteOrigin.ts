import { truncateGraphemesAtWord } from "@/lib/truncate";

/**
 * The start of every absolute link the app emails or hands out (account
 * emails, notification emails, client links, invite links): NEXTAUTH_URL with
 * surrounding spaces and trailing slashes removed (R115-C: a pasted trailing
 * space broke every emailed link while sign-in still worked). Empty when there
 * is none, so a link stays relative; the daily self-check names that case
 * (nextAuthUrlProblem). No secrets: safe anywhere.
 */
export function appLinkBase(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\/+$/, "");
}

/**
 * The site's canonical origin for absolute links outside a request (robots.txt,
 * sitemap.xml). NEXTAUTH_URL is the origin the app already uses for every link
 * it emails or redirects to. The fallback only keeps a build without it from
 * emitting relative addresses, which crawlers reject.
 */
export function siteOrigin(env: Record<string, string | undefined> = process.env): string {
  return appLinkBase(env.NEXTAUTH_URL) || "https://vibesocials.wtf";
}

/**
 * The daily self-check's line when NEXTAUTH_URL is missing or is not an https
 * address, else null. The value is not a secret; it is quoted, on one line and
 * cut short.
 */
export function nextAuthUrlProblem(env: Record<string, string | undefined> = process.env): string | null {
  const base = appLinkBase(env.NEXTAUTH_URL);
  const fix = "In Vercel set it to https://vibesocials.wtf, then redeploy production.";
  if (!base) {
    return `NEXTAUTH_URL is not set, so the links in emails and the client, invite and review links are relative and do not open, and connecting LinkedIn or X fails. ${fix}`;
  }
  let https = false;
  try {
    https = new URL(base).protocol === "https:";
  } catch {
    // Not an address at all: named below.
  }
  if (https) return null;
  const shown = truncateGraphemesAtWord((env.NEXTAUTH_URL ?? "").trim().replace(/[\s"]+/g, " "), 60);
  return `NEXTAUTH_URL is "${shown}", which is not an https:// address, so emailed links and the client, invite and review links may not open, and connecting LinkedIn or X can fail. ${fix}`;
}
