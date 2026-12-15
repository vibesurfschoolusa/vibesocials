import type { Metadata } from "next";

import { siteOrigin } from "@/lib/siteOrigin";

const FALLBACK_ORIGIN = "https://vibesocials.wtf";

/**
 * Link previews (Open Graph, and the X card): the title, line and picture a
 * text message, email, chat or social post shows for a vibesocials.wtf link.
 * Set once in the root layout for every page.
 *
 * The picture is app/opengraph-image.png; Next adds its address, size and type,
 * and its alt text from opengraph-image.alt.txt. metadataBase makes that
 * address absolute, which link previews need.
 *
 * No title or description here on purpose: when openGraph leaves them out,
 * Next fills og:title and og:description from each page's own title and
 * description, and the X card from those, so each page's preview names that
 * page. Setting them here would give every page the home page's words.
 */
export function siteLinkPreview(
  env: Record<string, string | undefined> = process.env,
): Pick<Metadata, "metadataBase" | "openGraph" | "twitter"> {
  return {
    metadataBase: originUrl(siteOrigin(env)),
    openGraph: { type: "website", siteName: "Vibe Socials", locale: "en_US" },
    twitter: { card: "summary_large_image" },
  };
}

// Every page's metadata comes through here: a NEXTAUTH_URL that is not an
// address (no https://) must cost the preview its own origin, never the page.
function originUrl(origin: string): URL {
  try {
    return new URL(origin);
  } catch {
    return new URL(FALLBACK_ORIGIN);
  }
}

/**
 * The preview line for each client link page (/u, /v, /v/report, /c), which an
 * operator usually sends by text. Without one, the preview would repeat the
 * site's sales line to a client. Fixed text: the page's metadata is built
 * without the link, so it never names the business.
 */
export const CLIENT_LINK_PREVIEW = {
  upload: "Send the photos and videos for your posts. No Vibe Socials account needed.",
  review: "Look over your upcoming posts, and approve each one or ask for a change. No Vibe Socials account needed.",
  report: "Everything that went out on your accounts in a month, with links.",
  connect: "Connect your social media accounts so your posts can go out on them. No Vibe Socials account needed.",
} as const;
