import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getPlanOffersMock, getYearlyPlanOffersMock, notFoundMock, getCurrentUserMock, getWorkspaceContextMock } = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn(),
  getWorkspaceContextMock: vi.fn(),
  getPlanOffersMock: vi.fn(),
  getYearlyPlanOffersMock: vi.fn(),
  notFoundMock: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

// No call to Stripe from a test: the cached price reader is mocked.
vi.mock("@/server/billing/planPrices", () => ({
  getPlanOffers: getPlanOffersMock,
  getYearlyPlanOffers: getYearlyPlanOffersMock,
}));
vi.mock("next/navigation", () => ({ notFound: notFoundMock }));
vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));

import PricingPage, { generateMetadata } from "./page";

/** 23: the public pricing page. */

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

async function render(billing?: string): Promise<string> {
  const page = billing === undefined ? PricingPage() : PricingPage({ searchParams: Promise.resolve({ billing }) });
  return renderToStaticMarkup((await page) as ReactElement);
}

function configurePayments() {
  vi.stubEnv("BILLING_ENABLED", "true");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_placeholder");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_placeholder");
  vi.stubEnv("STRIPE_PRICE_STARTER", "price_starter");
  vi.stubEnv("STRIPE_PRICE_GROWTH", undefined);
  vi.stubEnv("STRIPE_PRICE_PRO", "price_pro");
  vi.stubEnv("BILLING_TRIAL_DAYS", "21");
}

beforeEach(() => {
  getCurrentUserMock.mockReset();
  getCurrentUserMock.mockResolvedValue(null);
  getWorkspaceContextMock.mockReset();
  getWorkspaceContextMock.mockResolvedValue(null);
  getPlanOffersMock.mockReset();
  getYearlyPlanOffersMock.mockReset();
  notFoundMock.mockClear();
  for (const name of [
    "BILLING_ENABLED",
    "BILLING_TRIAL_DAYS",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_STARTER",
    "STRIPE_PRICE_GROWTH",
    "STRIPE_PRICE_PRO",
    "STRIPE_PRICE_STARTER_YEARLY",
    "STRIPE_PRICE_GROWTH_YEARLY",
    "STRIPE_PRICE_PRO_YEARLY",
  ]) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("/pricing without payments configured", () => {
  it("answers the 404 with billing off, without asking for prices", async () => {
    await expect(PricingPage()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(generateMetadata()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(getPlanOffersMock).not.toHaveBeenCalled();
  });

  it("answers the 404 with billing on but no Stripe secrets", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    vi.stubEnv("STRIPE_PRICE_STARTER", "price_starter");
    await expect(PricingPage()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(getPlanOffersMock).not.toHaveBeenCalled();
  });
});

describe("/pricing with payments configured", () => {
  beforeEach(() => {
    configurePayments();
    getPlanOffersMock.mockResolvedValue([
      { plan: "starter", name: "Starter", price: "$99 a month" },
      { plan: "pro", name: "Pro", price: "€2,490.50 a year" },
    ]);
  });

  it("asks the cached reader for the offered plans only", async () => {
    await render();
    expect(getPlanOffersMock).toHaveBeenCalledTimes(1);
    expect(getPlanOffersMock.mock.calls[0][0]).toEqual(["starter", "pro"]);
  });

  it("shows one card per offered plan, in plan order, with Stripe's price as given", async () => {
    const page = text(await render());
    expect(page).toContain("Starter $99 a month");
    expect(page).toContain("Pro €2,490.50 a year");
    // P1: no Growth card; the Pro card itself says "Everything in Growth".
    expect(await render()).not.toMatch(/<h2[^>]*>Growth<\/h2>/);
    expect(page.indexOf("Starter")).toBeLessThan(page.indexOf("Pro "));
    expect(page).not.toContain("Prices are unavailable");
  });

  it("says what each plan allows, in words from its limits", async () => {
    const page = text(await render());
    for (const line of [
      "Up to 3 posts a day (about 90 a month)",
      "Up to 15 posts to X a month",
      "Up to 1 YouTube upload a day",
      "2 GB of photos and videos",
      "Up to 15 posts a day (about 450 a month)",
      "15 GB of photos and videos",
    ]) {
      expect(page).toContain(line);
    }
  });

  // S1 fix round 1: the access-to-period-end line is true only for one portal
  // setting, so cancelling is said by the FAQ answer (Settings, Plan, the Terms).
  it("states the trial above the cards, and cancelling and the Terms under them", async () => {
    const html = await render();
    const page = text(html);
    expect(page).toContain("21-day free trial. No card needed to start.");
    expect(page.indexOf("21-day free trial")).toBeLessThan(page.indexOf("Starter"));
    expect(page).not.toContain("You keep access");
    expect(page).toContain("Cancel any time in Settings, under Plan.");
    expect(page.indexOf("Cancel any time")).toBeGreaterThan(page.indexOf("Pro "));
    expect(html).toMatch(/<a [^>]*href="\/terms"[^>]*>/);
  });

  it("gives each card one button to start a trial", async () => {
    const html = await render();
    const buttons = html.match(/<a [^>]*href="\/register"[^>]*>Start your free trial<\/a>/g) ?? [];
    expect(buttons).toHaveLength(2);
  });

  // R5-new-customer L7: a signed-in person already has an account; the trial
  // button would send them to the sign-up form.
  it("sends a signed-in owner to Settings, Plan instead of the sign-up form", async () => {
    getCurrentUserMock.mockResolvedValue({ id: "user-1", email: "owner@example.com" });
    getWorkspaceContextMock.mockResolvedValue({ role: "owner" });
    const html = await render();
    expect(html).not.toContain('href="/register"');
    const buttons = html.match(/<a [^>]*href="\/settings#plan"[^>]*>Choose a plan in Settings<\/a>/g) ?? [];
    expect(buttons).toHaveLength(2);
  });

  // R6-pages L7 / new-customer L7: a member has no Plan section in Settings,
  // so the button would lead nowhere; the page says who chooses instead.
  // R17-pages L1: the header offered "Log in" to someone already signed in.
  it("offers a signed-in visitor Dashboard in the header, not Log in", async () => {
    getCurrentUserMock.mockResolvedValue({ id: "user-1", email: "owner@example.com" });
    getWorkspaceContextMock.mockResolvedValue({ role: "owner" });
    const html = await render();
    expect(html).toMatch(/<nav aria-label="Main"[^>]*>[\s\S]*>Dashboard<\/a>[\s\S]*<\/nav>/);
    expect(html).not.toContain('href="/login"');
    expect(html).not.toContain(">Log in<");
  });

  it("tells a signed-in member that an owner chooses the plan, with no dead link and no sign-up", async () => {
    getCurrentUserMock.mockResolvedValue({ id: "user-2", email: "member@example.com" });
    getWorkspaceContextMock.mockResolvedValue({ role: "member" });
    const html = await render();
    expect(html).not.toContain('href="/settings#plan"');
    expect(html).not.toContain('href="/register"');
    const page = text(html);
    expect(page.match(/An owner of your workspace chooses its plan in Settings, Plan\./g) ?? []).toHaveLength(2);
  });

  it("says the same when the workspace cannot be read for a signed-in person", async () => {
    getCurrentUserMock.mockResolvedValue({ id: "user-2", email: "member@example.com" });
    getWorkspaceContextMock.mockRejectedValue(new Error("db down"));
    const html = await render();
    expect(html).not.toContain('href="/settings#plan"');
    expect(text(html)).toContain("An owner of your workspace chooses its plan in Settings, Plan.");
  });

  it("still offers the trial when the session cannot be read", async () => {
    getCurrentUserMock.mockRejectedValue(new Error("session store down"));
    const html = await render();
    expect(html.match(/<a [^>]*href="\/register"[^>]*>Start your free trial<\/a>/g) ?? []).toHaveLength(2);
  });

  it("shows the plans without prices, and says so, when Stripe cannot be reached", async () => {
    getPlanOffersMock.mockResolvedValue([
      { plan: "starter", name: "Starter", price: null },
      { plan: "pro", name: "Pro", price: null },
    ]);
    const page = text(await render());
    expect(page).toContain("Starter");
    expect(page).toContain("Pro");
    expect(page).toContain("Prices are unavailable right now. Try again in a minute.");
    expect(page).not.toMatch(/[$€£]\s?\d/);
  });

  it("has a title", async () => {
    expect(await generateMetadata()).toMatchObject({ title: "Pricing | Vibe Socials" });
  });
});

describe("/pricing: one plan per workspace (S1 item 3)", () => {
  it("says above the cards that each plan covers one workspace", async () => {
    configurePayments();
    getPlanOffersMock.mockResolvedValue([{ plan: "starter", name: "Starter", price: "$19 a month" }]);
    const page = text(await render());
    const sentence =
      "Each plan covers one workspace: one business with its own connected accounts. A second workspace needs its own plan once your trial ends.";
    expect(page).toContain(sentence);
    expect(page.indexOf(sentence)).toBeLessThan(page.indexOf("Starter"));
  });
});

describe("/pricing sells and explains (S1 item 5)", () => {
  beforeEach(() => {
    configurePayments();
    getPlanOffersMock.mockResolvedValue([{ plan: "starter", name: "Starter", price: "$19 a month" }]);
  });

  it("sits in the public site's header and footer", async () => {
    const html = await render();
    expect(html).toMatch(/<header[^>]*>[\s\S]*Vibe Socials[\s\S]*<\/header>/);
    expect(html).toMatch(/<nav aria-label="Main"[^>]*>[\s\S]*href="\/about"[\s\S]*href="\/login"[\s\S]*<\/nav>/);
    expect(html).toMatch(/<footer[^>]*>[\s\S]*operated by[\s\S]*href="\/terms"[\s\S]*<\/footer>/);
  });

  it("says above the cards what every plan includes", async () => {
    const page = text(await render());
    const lines = [
      "Every plan includes:",
      "Google Business Profile posts with buttons, offers and events.",
      "AI drafts of replies to your Google reviews.",
      "A monthly report with the calls, direction requests and website clicks from your Google listing.",
    ];
    for (const line of lines) {
      expect(page).toContain(line);
      expect(page.indexOf(line)).toBeLessThan(page.indexOf("Starter"));
    }
    // P1: client links come with Growth and Pro, so they are no longer under every plan.
    expect(page).not.toContain("Links your clients use");
  });

  it("answers the common questions under the cards, true to the code and the Terms", async () => {
    const page = text(await render());
    const answers = [
      "What is a workspace?",
      "A workspace is one business: its connected accounts, posts, media and team.",
      "What happens when the trial ends?",
      "Posting stops until you choose a plan. A scheduled post that comes due while there is no plan is marked failed, and you can retry it from Activity once you have chosen a plan, as long as its photos and videos are still kept. Photos and videos are removed 30 days after the last post that used them is published, fails, is cancelled or isn't approved.",
      "How do I cancel?",
      "Cancel any time in Settings, under Plan. The Terms say what happens to the time you have already paid for. When the plan ends, the workspace works as after a trial.",
      "Do you give refunds?",
      "We do not refund a period that has already started, except where the law requires it.",
      "Who do I write to?",
    ];
    for (const answer of answers) {
      expect(page).toContain(answer);
      expect(page.indexOf(answer)).toBeGreaterThan(page.indexOf("Starter"));
    }
    expect(await render()).toMatch(/<a [^>]*href="mailto:[^"]+"/);
    // S1 follow-up: the 30-day media sweep runs on every workspace, so no absolute.
    expect(page).not.toMatch(/nothing is deleted|nothing has been deleted/i);
  });
});

describe("/pricing: the cancel answer holds whatever the Stripe portal does (S1 follow-up)", () => {
  it("links the Terms instead of promising access to the end of the period", async () => {
    configurePayments();
    getPlanOffersMock.mockResolvedValue([{ plan: "starter", name: "Starter", price: "$19 a month" }]);
    const html = await render();
    const faq = html.slice(html.indexOf("How do I cancel?"), html.indexOf("Do you give refunds?"));
    expect(faq).toMatch(/The <a [^>]*href="\/terms"[^>]*>Terms<\/a> say what happens/);
    expect(text(faq)).not.toContain("You keep access");
  });
});

describe("/pricing: a way back into the app (S1 fix round 1)", () => {
  // "/" is the dashboard when signed in and the landing when not, so one link serves both.
  it("makes the header brand a link to /", async () => {
    configurePayments();
    getPlanOffersMock.mockResolvedValue([{ plan: "starter", name: "Starter", price: "$19 a month" }]);
    const html = await render();
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).toMatch(/<a [^>]*href="\/"[^>]*>[\s\S]*<img [^>]*src="\/icon\.svg"[\s\S]*Vibe Socials[\s\S]*?<\/a>/);
  });
});

describe("/pricing: what each plan includes (P1)", () => {
  it("lists it first on each card, then the limits", async () => {
    configurePayments();
    vi.stubEnv("STRIPE_PRICE_GROWTH", "price_growth");
    getPlanOffersMock.mockResolvedValue([
      { plan: "starter", name: "Starter", price: "$19 a month" },
      { plan: "growth", name: "Growth", price: "$39 a month" },
      { plan: "pro", name: "Pro", price: "$79 a month" },
    ]);
    const page = text(await render());
    const starter = "All your platforms, AI captions and alt text, Google posts with buttons, offers and events, AI drafts for Google review replies";
    const growth =
      "Everything in Starter, plus weekly auto-fill, client upload, review and connect links, a monthly report email with your logo, Add many, brand voice and new-review alerts";
    const pro = "Everything in Growth, with higher limits and priority email support";
    expect(page).toContain(`Starter $19 a month ${starter} Up to 3 posts a day`);
    expect(page).toContain(`Growth $39 a month ${growth} Up to 6 posts a day`);
    expect(page).toContain(`Pro $79 a month ${pro} Up to 15 posts a day`);
  });
});

describe("/pricing: monthly or yearly (P1)", () => {
  const MONTHLY = [
    { plan: "starter", name: "Starter", price: "$19 a month" },
    { plan: "pro", name: "Pro", price: "$79 a month" },
  ];
  const YEARLY = [
    { plan: "starter", name: "Starter", price: "$190 a year", twoMonthsFree: true },
    { plan: "pro", name: "Pro", price: "$900 a year", twoMonthsFree: false },
  ];
  const SAVING = "Two months free compared with monthly";
  /** The opening tag of the switch link with this label. */
  const tag = (html: string, label: string) => html.match(new RegExp(`<a [^>]*>${label}</a>`))?.[0] ?? "";

  beforeEach(() => {
    configurePayments();
    getPlanOffersMock.mockResolvedValue(MONTHLY);
    getYearlyPlanOffersMock.mockResolvedValue(YEARLY);
  });

  it("with no yearly price configured: no switch, and yearly prices are not read", async () => {
    const html = await render();
    expect(html).not.toContain("?billing=year");
    expect(html).not.toContain("Yearly");
    expect(getYearlyPlanOffersMock).not.toHaveBeenCalled();
    // ?billing=year without a yearly price is the monthly page.
    expect(await render("year")).toBe(html);
  });

  it("with a yearly price: a switch of two links above the cards, monthly first and current", async () => {
    vi.stubEnv("STRIPE_PRICE_STARTER_YEARLY", "price_test_starter_year");
    const html = await render();
    expect(tag(html, "Monthly")).toContain('href="/pricing"');
    expect(tag(html, "Monthly")).toContain('aria-current="page"');
    expect(tag(html, "Yearly")).toContain('href="/pricing?billing=year"');
    expect(tag(html, "Yearly")).not.toContain("aria-current");
    expect(html.indexOf("Yearly")).toBeLessThan(html.indexOf("Starter"));
    const page = text(html);
    expect(page).toContain("Starter $19 a month");
    expect(page).not.toContain(SAVING);
  });

  it("?billing=year shows Stripe's yearly prices, and the saving line only where it is true", async () => {
    vi.stubEnv("STRIPE_PRICE_STARTER_YEARLY", "price_test_starter_year");
    vi.stubEnv("STRIPE_PRICE_PRO_YEARLY", "price_test_pro_year");
    const html = await render("year");
    expect(getYearlyPlanOffersMock.mock.calls[0][0]).toEqual(["starter", "pro"]);
    expect(tag(html, "Yearly")).toContain('aria-current="page"');
    expect(tag(html, "Monthly")).not.toContain("aria-current");
    const page = text(html);
    expect(page).toContain(`Starter $190 a year ${SAVING}`);
    // Fix round 2: Growth has no yearly price here, so the Pro card lists its features.
    expect(page).toContain("Pro $900 a year Everything in Starter, plus weekly auto-fill, client upload");
    expect(page.split(SAVING)).toHaveLength(2);
    expect(page).not.toContain("$19 a month");
    expect(getPlanOffersMock).not.toHaveBeenCalled();
  });

  it("?billing=year when Stripe cannot be reached: no prices, no saving, the existing sentence", async () => {
    vi.stubEnv("STRIPE_PRICE_STARTER_YEARLY", "price_test_starter_year");
    getYearlyPlanOffersMock.mockResolvedValue([{ plan: "starter", name: "Starter", price: null, twoMonthsFree: false }]);
    const page = text(await render("year"));
    expect(page).toContain("Prices are unavailable right now. Try again in a minute.");
    expect(page).not.toMatch(/[$€£]\s?\d/);
    expect(page).not.toContain(SAVING);
  });
});

describe("/pricing: the Pro card names only plans the page shows (P1 fix round 2)", () => {
  const G =
    "weekly auto-fill, client upload, review and connect links, a monthly report email with your logo, Add many, brand voice and new-review alerts";

  it("Growth not offered: Pro lists Growth's features instead of 'Everything in Growth'", async () => {
    configurePayments();
    getPlanOffersMock.mockResolvedValue([
      { plan: "starter", name: "Starter", price: "$19 a month" },
      { plan: "pro", name: "Pro", price: "$79 a month" },
    ]);
    const page = text(await render());
    expect(page).not.toContain("Everything in Growth");
    expect(page).toContain(`Pro $79 a month Everything in Starter, plus ${G}, with higher limits and priority email support`);
  });

  it("only Pro: the card lists everything", async () => {
    configurePayments();
    vi.stubEnv("STRIPE_PRICE_STARTER", undefined);
    getPlanOffersMock.mockResolvedValue([{ plan: "pro", name: "Pro", price: "$79 a month" }]);
    const page = text(await render());
    expect(page).not.toContain("Everything in");
    expect(page).toContain(`Pro $79 a month All your platforms,`);
  });
});
