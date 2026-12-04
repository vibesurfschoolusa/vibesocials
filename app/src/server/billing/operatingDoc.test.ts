import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * R92-B: switching billing on is done by hand from docs/OPERATING.md, so the
 * section must name every event the webhook acts on (invoice.paid is the only
 * one that writes planPaidAt) and every variable the billing code reads, and
 * app/.env.example must list the same variables.
 */

const APP = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(APP, path), "utf8");

function sourceFiles(dir: string): string[] {
  return readdirSync(join(APP, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => join(dir, file));
}

function billingSection(): string {
  const doc = read("../docs/OPERATING.md");
  const start = doc.indexOf("## Switching billing on (and off)");
  expect(start, "docs/OPERATING.md has the section").toBeGreaterThanOrEqual(0);
  const next = doc.indexOf("\n## ", start + 1);
  return next === -1 ? doc.slice(start) : doc.slice(start, next);
}

/** Every event type handleStripeEvent compares against, and every prefix it accepts. */
function handledEvents(): { exact: string[]; prefixes: string[] } {
  const source = read("src/server/billing/stripeWebhook.ts");
  const exact = [...source.matchAll(/event\.type === "([a-z_.]+)"/g)].map((match) => match[1]);
  const prefixes = [...source.matchAll(/event\.type\.startsWith\("([a-z_.]+)"\)/g)].map((match) => match[1]);
  return { exact: [...new Set(exact)], prefixes: [...new Set(prefixes)] };
}

/** Every environment variable the billing code and its routes read. */
function billingVariables(): string[] {
  const files = [
    "src/lib/billing.ts",
    ...sourceFiles("src/server/billing"),
    ...sourceFiles("src/app/api/billing"),
    ...sourceFiles("src/app/api/webhooks/stripe"),
  ];
  const names = new Set<string>();
  for (const file of files) {
    const source = read(file);
    for (const match of source.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) names.add(match[1]);
    for (const match of source.matchAll(/"((?:STRIPE|BILLING)_[A-Z0-9_]+)"/g)) names.add(match[1]);
  }
  // Not configuration: Next sets it.
  names.delete("NODE_ENV");
  return [...names].sort();
}

describe("docs/OPERATING.md, Switching billing on (and off)", () => {
  it("the handler's events are what the parse finds (so the parse is not empty)", () => {
    const { exact, prefixes } = handledEvents();
    expect(exact).toEqual(["checkout.session.completed", "invoice.paid", "invoice.payment_failed"]);
    expect(prefixes).toEqual(["customer.subscription."]);
  });

  it("names every event the webhook acts on", () => {
    const section = billingSection();
    const { exact, prefixes } = handledEvents();
    for (const type of exact) expect(section, type).toContain(`\`${type}\``);
    // A prefix stands for the subscription's whole life at Stripe.
    for (const prefix of prefixes) {
      for (const suffix of ["created", "updated", "deleted"]) expect(section, prefix + suffix).toContain(`\`${prefix}${suffix}\``);
    }
  });

  it("names every variable the billing code reads, and app/.env.example lists each with no value", () => {
    const section = billingSection();
    const example = read(".env.example");
    const names = billingVariables();
    expect(names).toEqual(expect.arrayContaining(["BILLING_ENABLED", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_STARTER_YEARLY"]));
    for (const name of names) {
      expect(section, name).toContain(`\`${name}\``);
      expect(example, name).toMatch(new RegExp(`^${name}=`, "m"));
    }
    for (const name of names.filter((n) => n.startsWith("STRIPE_") || n.startsWith("BILLING_"))) {
      expect(example, name).toMatch(new RegExp(`^${name}=""$`, "m"));
    }
  });
});
