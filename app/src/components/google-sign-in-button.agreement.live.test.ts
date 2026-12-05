import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R100-P (reader "legal"; YouTube Developer Policies III.A.2): "Continue with
 * Google" on /login makes a new account for a new Google address, so it says
 * what that agrees to, as /register does. The line goes with the button, so it
 * shows only where Google sign-in is set up; /register has its own line.
 */

const { providers } = vi.hoisted(() => ({ providers: { value: null as Record<string, unknown> | null } }));

vi.mock("next/link", async () => {
  const { createElement: h } = await import("react");
  return { default: ({ href, children, ...rest }: { href: string; children: unknown }) => h("a", { href, ...rest }, children as never) };
});
vi.mock("next-auth/react", () => ({ getProviders: vi.fn(async () => providers.value) }));

import { makeDocument, type FakeNode } from "@/components/shell/fakeDom.testkit";

import { GOOGLE_AGREEMENT, GoogleSignInButton } from "./google-sign-in-button";

let root: Root;
let container: FakeNode;

function all(node: FakeNode, test: (n: FakeNode) => boolean, hits: FakeNode[] = []): FakeNode[] {
  if (test(node)) hits.push(node);
  for (const child of node.childNodes) all(child, test, hits);
  return hits;
}
const text = () => String(container.textContent).replace(/\s+/g, " ");

async function mount(agreement: boolean) {
  await act(async () => {
    root.render(createElement(GoogleSignInButton, { callbackUrl: "/dashboard", agreement }));
  });
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const made = makeDocument();
  container = made.container;
  vi.stubGlobal("window", made.doc.defaultView);
  vi.stubGlobal("document", made.doc);
  providers.value = null;
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const SENTENCE = "By continuing with Google you agree to the Terms and the Privacy Policy.";

describe("Continue with Google: the agreement line", () => {
  it("is worded as register's, with Google in place of creating an account", () => {
    expect(`${GOOGLE_AGREEMENT.before}${GOOGLE_AGREEMENT.terms}${GOOGLE_AGREEMENT.between}${GOOGLE_AGREEMENT.privacy}${GOOGLE_AGREEMENT.after}`).toBe(
      SENTENCE,
    );
  });

  it("Google set up, asked for (/login): the button and the line, linked to /terms and /privacy", async () => {
    providers.value = { google: { id: "google" } };
    await mount(true);
    expect(text()).toContain("Continue with Google");
    expect(text()).toContain(SENTENCE);
    const links = all(container, (n) => n.nodeName === "A").map((n) => n.attributes.href);
    expect(links).toEqual(["/terms", "/privacy"]);
  }, 5_000);

  it("Google not set up: neither the button nor the line", async () => {
    await mount(true);
    expect(text()).not.toContain("Continue with Google");
    expect(text()).not.toContain("you agree");
  }, 5_000);

  it("Google set up, not asked for (/register, which has its own line): the button only", async () => {
    providers.value = { google: { id: "google" } };
    await mount(false);
    expect(text()).toContain("Continue with Google");
    expect(text()).not.toContain("you agree");
  }, 5_000);
});

describe("which pages ask for it", () => {
  const read = (path: string) => readFileSync(join(__dirname, "..", path), "utf8");

  it("/login turns it on", () => {
    expect(read("app/login/page.tsx")).toContain("<GoogleSignInButton callbackUrl={callbackUrl} agreement />");
  });

  it("/register does not, so its own line shows once", () => {
    const register = read("app/register/register-form.tsx");
    expect(register).toContain("<GoogleSignInButton callbackUrl={callbackUrl} />");
    expect(register.match(/billing\.agreement\.before/g)).toHaveLength(1);
  });
});
