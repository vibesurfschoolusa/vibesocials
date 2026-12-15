import { expect, test } from "@playwright/test";

import { trackPageErrors } from "./test-helpers";

/**
 * Health track H3 smoke suite.
 *
 * These are the only routes this sandbox can genuinely exercise end-to-end:
 * no database, no OAuth credentials. All four are statically prerendered
 * (confirmed via `npm run build` output — each is marked `○ (Static)`) and
 * `isPublicRoute()` (src/components/shell/nav.ts) renders them with no app
 * shell and no session-gated redirect, so they render identically whether or
 * not a database is reachable. See e2e/README.md for what is deliberately
 * NOT covered here.
 */

interface PublicRoute {
  path: string;
  /** Expected accessible name of the page's single <h1>. */
  heading: string;
  /** Accessible names of labelled form controls that must be present, if any. */
  labelledFields?: string[];
}

const PUBLIC_ROUTES: PublicRoute[] = [
  { path: "/login", heading: "Log in", labelledFields: ["Email", "Password"] },
  {
    path: "/register",
    heading: "Create an account",
    labelledFields: ["Email", "Password"],
  },
  { path: "/privacy", heading: "Privacy Policy" },
  { path: "/terms", heading: "Terms of Service" },
  // Platform app reviews (Meta especially) require a publicly reachable data
  // deletion URL — if this ever stops being public, a review fails.
  { path: "/data-deletion", heading: "Delete your data" },
];

for (const route of PUBLIC_ROUTES) {
  test.describe(`${route.path}`, () => {
    test("returns HTTP 200 and renders the expected heading", async ({ page }) => {
      const response = await page.goto(route.path);

      expect(response?.status()).toBe(200);
      await expect(
        page.getByRole("heading", { level: 1, name: route.heading }),
      ).toBeVisible();
    });

    test("refuses to be framed and to have its content type guessed", async ({ page }) => {
      const headers = (await page.goto(route.path))?.headers() ?? {};

      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-content-type-options"]).toBe("nosniff");
    });

    test("has exactly one <h1> (basic a11y sanity)", async ({ page }) => {
      await page.goto(route.path);

      await expect(page.locator("h1")).toHaveCount(1);
    });

    if (route.labelledFields) {
      for (const fieldName of route.labelledFields) {
        test(`has a labelled "${fieldName}" form control`, async ({ page }) => {
          await page.goto(route.path);

          // exact: true — both /login and /register also render a
          // "Show password" icon-button (aria-label), and getByLabel's
          // default substring match would otherwise resolve "Password" to
          // both that button and the actual <input>.
          await expect(page.getByLabel(fieldName, { exact: true })).toBeVisible();
        });
      }
    }

    test("has no unexpected console or page errors", async ({ page }) => {
      const tracker = trackPageErrors(page);

      await page.goto(route.path);
      await page.waitForLoadState("networkidle");

      expect(tracker.pageErrors, "uncaught exceptions").toEqual([]);
      expect(tracker.consoleErrors, "unexpected console.error calls").toEqual([]);
    });
  });
}

/**
 * Link previews (src/lib/linkPreview.ts): what a text, email or chat shows for
 * a link. Only a built site has the tags, so they are checked here: each page
 * names itself, and the picture loads for a fetcher that is not signed in.
 */
for (const path of ["/", "/privacy"]) {
  test.describe(`link preview of ${path}`, () => {
    test("has the page's own title and line, and the picture with its size and alt text", async ({ page }) => {
      await page.goto(path);
      const meta = (selector: string) => page.locator(`meta[${selector}]`).first().getAttribute("content");

      const title = await page.title();
      const description = await meta('name="description"');
      expect(await meta('property="og:title"')).toBe(title);
      expect(await meta('property="og:description"')).toBe(description);
      expect(await meta('property="og:site_name"')).toBe("Vibe Socials");
      expect(await meta('property="og:type"')).toBe("website");
      expect(await meta('name="twitter:card"')).toBe("summary_large_image");
      expect(await meta('name="twitter:title"')).toBe(title);

      const origin = new URL(page.url()).origin;
      const image = await meta('property="og:image"');
      expect(image?.startsWith(`${origin}/opengraph-image.png`), String(image)).toBe(true);
      expect(await meta('name="twitter:image"')).toBe(image);
      expect(await meta('property="og:image:width"')).toBe("1200");
      expect(await meta('property="og:image:height"')).toBe("630");
      const alt = await meta('property="og:image:alt"');
      expect(alt).toMatch(/^Vibe Socials logo/);
      expect(alt).toBe(alt?.trim());
    });

    test("serves the picture to a fetcher with no cookies", async ({ page, playwright }) => {
      await page.goto(path);
      const image = await page.locator('meta[property="og:image"]').first().getAttribute("content");
      const fetcher = await playwright.request.newContext();
      try {
        const response = await fetcher.get(image ?? "", { maxRedirects: 0 });
        expect(response.status()).toBe(200);
        expect(response.headers()["content-type"]).toBe("image/png");
      } finally {
        await fetcher.dispose();
      }
    });
  });
}
