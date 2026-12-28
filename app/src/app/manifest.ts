import type { MetadataRoute } from "next";

// Colours from the light theme in globals.css: --primary and --background.
// They colour only the installed app; layout.tsx's `viewport` keeps the
// browser bar on the page background instead.
const THEME_COLOR = "#4f46e5";
const BACKGROUND_COLOR = "#ffffff";

/**
 * Served at /manifest.webmanifest. Makes the site installable on a phone, and
 * on Android registers it as a share target: a photo or video shared to the
 * app is caught by public/sw.js and opened on the Create page. Holding the
 * installed icon offers "Ask for a review" (Android; iPhone has no shortcuts).
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Vibe Socials",
    short_name: "Vibe Socials",
    start_url: "/",
    display: "standalone",
    theme_color: THEME_COLOR,
    background_color: BACKGROUND_COLOR,
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      {
        src: "/icons/icon-512-maskable.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
    shortcuts: [{ name: "Ask for a review", url: "/reviews/ask" }],
    share_target: {
      action: "/share-target",
      method: "POST",
      enctype: "multipart/form-data",
      params: { files: [{ name: "media", accept: ["image/*", "video/*"] }] },
    },
  };
}
