import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TERMS_LAST_UPDATED } from "@/lib/legalLastUpdated";

import TermsPage from "./page";

/** Billing on: legalPagesBillingOn.test.ts. Billing off, whole page: publicPagesBillingOff.test.ts. */

function text(): string {
  return renderToStaticMarkup(TermsPage() as ReactElement)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

beforeEach(() => {
  vi.stubEnv("BILLING_ENABLED", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// R73-T item 5: Pinterest is on the lists since 2 Dec 2026, so the Service section names it.
describe("Terms: the Service", () => {
  it("names every platform, Pinterest too", () => {
    expect(text()).toContain(
      "TikTok, Instagram, Facebook Pages, YouTube, LinkedIn, X, Google Business Profile and Pinterest.",
    );
  });

  it("carries the date of this change, once", () => {
    expect(TERMS_LAST_UPDATED).toBe("December 18, 2026");
    expect(text()).toContain(`Last updated: ${TERMS_LAST_UPDATED}`);
    expect(text().match(/Last updated:/g)).toHaveLength(1);
  });
});

// R124-K: what a customer posts often shows other people, children among them.
describe("Terms: your content", () => {
  it("makes the customer responsible for the permission of the people shown", () => {
    const page = text();
    const three = page.slice(page.indexOf("3. Your content"), page.indexOf("4. Platform rules"));
    expect(three).toContain(
      "You are responsible for your content and for having the rights to it, including any music. You are also responsible for having the permission of the people shown in what you post, including a parent's or guardian's permission for a child.",
    );
  });

  // Weekly auto-fill schedules posts no person confirmed one by one.
  it("says what is posted: what you create and confirm, or what weekly auto-fill schedules once an owner turns it on", () => {
    const page = text();
    const three = page.slice(page.indexOf("3. Your content"), page.indexOf("4. Platform rules"));
    expect(three).toContain(
      "Nothing is posted unless you create the post and confirm it, or an owner turns on weekly auto-fill, which schedules posts from your workspace's photos and videos until it is turned off.",
    );
  });
});
