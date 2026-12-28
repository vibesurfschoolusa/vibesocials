import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Platform } from "@prisma/client";

// The dialogs read the address bar and the router; not what these tests are about.
vi.mock("./linkedin-setup-dialog", () => ({ LinkedInSetupDialog: () => null }));
vi.mock("./pending-connection-dialog", () => ({ PendingConnectionDialog: () => null }));
const actionProps = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("./connection-actions", () => ({
  ConnectionActions: (props: Record<string, unknown>) => {
    actionProps.push(props);
    return null;
  },
}));
vi.mock("./linkedin-account-dialog", () => ({ LinkedInConnectButton: () => null }));
// R37: the section refreshes the server data on a return from the back-forward cache.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }));
// A marker, so a test can tell whether the owner's form (location and "Watch reviews at") is drawn.
vi.mock("./google-business-location-form", async () => {
  const { createElement: h } = await import("react");
  return { GoogleBusinessLocationForm: () => h("p", null, "[gbp location form]") };
});

import type { ConnectionSummary } from "@/lib/connectionSummary";
import { PLATFORM_GUIDES } from "@/lib/platformGuides";

import { ConnectionsSection } from "./connections-section";

/** S1 item 1: a platform's open review is said on its card before Connect. */

const ALL: Platform[] = ["youtube", "x", "tiktok", "pinterest", "instagram", "facebook_page", "linkedin", "google_business_profile"];

function connected(platform: Platform): ConnectionSummary {
  return { platform, accountIdentifier: "acct", username: "Some account", locationName: null, needsReconnect: false } as ConnectionSummary;
}

function render(props: { connections?: ConnectionSummary[]; readOnly?: boolean; unavailablePlatforms?: Platform[] }): string {
  return renderToStaticMarkup(createElement(ConnectionsSection, { connections: [], workspaceId: "ws-1", ...props }));
}

function escaped(text: string): string {
  return renderToStaticMarkup(createElement("span", null, text)).slice(6, -7);
}

describe("ConnectionsSection review notes", () => {
  it("shows each platform's review note on its unconnected card, with the setup guide link", () => {
    const html = render({});
    for (const platform of ALL) {
      const status = PLATFORM_GUIDES[platform].status;
      if (status) expect(html, platform).toContain(escaped(status));
      expect(html).toContain(`href="/help#${PLATFORM_GUIDES[platform].anchor}"`);
    }
  });

  it("drops the note once that platform is connected", () => {
    for (const platform of ALL) {
      const status = PLATFORM_GUIDES[platform].status;
      if (!status) continue;
      const html = render({ connections: [connected(platform)] });
      // Facebook and Instagram share Meta's note: the other one still shows it once.
      const shared = ALL.filter((p) => p !== platform && PLATFORM_GUIDES[p].status === status).length;
      expect(html.split(escaped(status)).length - 1, platform).toBe(shared);
    }
  });

  it("adds nothing for a platform with no review open", () => {
    const html = render({});
    const notes = ALL.map((p) => PLATFORM_GUIDES[p].status).filter(Boolean) as string[];
    const count = [...new Set(notes)].reduce((n, note) => n + html.split(escaped(note)).length - 1, 0);
    // One note per card that has a review open, none for YouTube, X and Pinterest.
    expect(count).toBe(notes.length);
    // R90-F: no match is zero notes, the day every platform has approved the app.
    expect(html.match(/text-xs text-muted-foreground">/g)?.length ?? 0).toBe(notes.length);
  });

  it("shows members no note (their cards cannot connect)", () => {
    const html = render({ readOnly: true });
    for (const platform of ALL) {
      const status = PLATFORM_GUIDES[platform].status;
      if (status) expect(html, platform).not.toContain(escaped(status));
    }
  });

  it("still leaves Pinterest out when it is not configured", () => {
    const html = render({ unavailablePlatforms: ["pinterest"] });
    expect(html).not.toContain("Pinterest");
  });
});

// F3 (R1 security H1): a Connect in a tab rendered for one workspace must not
// connect the account to another; the start route checks this id.
describe("ConnectionsSection Connect links", () => {
  it("carry the workspace the page was rendered for", () => {
    const html = render({});
    const starts = [...html.matchAll(/href="(\/api\/auth\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    // LinkedIn's Connect is a button that opens a dialog (mocked here).
    expect(starts).toHaveLength(ALL.length - 1);
    for (const href of starts) expect(href).toMatch(/^\/api\/auth\/[a-z_]+\/start\?workspaceId=ws-1$/);
  });
});

describe("ConnectionsSection connected rows", () => {
  // R7-pages M2: LinkedIn's Reconnect names the account to sign in to.
  it("hands the row's actions the connected account's name", () => {
    actionProps.length = 0;
    render({ connections: [{ ...connected("linkedin"), username: "Surf Co page" }] });
    expect(actionProps[0]).toMatchObject({ platform: "linkedin", accountName: "Surf Co page" });
  });

  // R7-pages L7: the Ended sentence and three buttons must fit at 1024-1300 px.
  it("the actions block may shrink and wrap; it is never shrink-0", () => {
    const html = render({ connections: [connected("linkedin")] });
    const block = html.match(/<div class="([^"]*xl:justify-end[^"]*)">/);
    expect(block).not.toBeNull();
    const classes = block![1].split(" ");
    expect(classes).not.toContain("shrink-0");
    expect(classes).not.toContain("sm:shrink-0");
    expect(classes).not.toContain("md:shrink-0");
    expect(classes).toContain("min-w-0");
  });
});

// R7 review 1: the name column never collapses. Below xl the row stacks (name
// on top, state and buttons below, wrapping); from xl side by side, the name
// column keeping a minimum width and the actions wrapping.
describe("ConnectionsSection row layout per width", () => {
  const BREAKPOINTS: [string, number][] = [["sm", 640], ["md", 768], ["lg", 1024], ["xl", 1280], ["2xl", 1536]];

  /** The classes that apply at `width` px, later breakpoints overriding earlier ones (as Tailwind's order does). */
  function at(classes: string, width: number): Set<string> {
    const active = new Map<string, string>();
    const groupOf = (name: string) =>
      name.startsWith("flex-") && ["flex-row", "flex-col"].includes(name) ? "direction" : name.startsWith("min-w-") ? "min-w" : name;
    const ordered = classes.split(/\s+/).filter(Boolean).map((cls) => {
      const [prefix, rest] = cls.includes(":") ? [cls.slice(0, cls.indexOf(":")), cls.slice(cls.indexOf(":") + 1)] : ["", cls];
      const min = prefix === "" ? 0 : BREAKPOINTS.find(([p]) => p === prefix)?.[1] ?? Infinity;
      return { min, name: rest };
    });
    for (const { min, name } of ordered.sort((a, b) => a.min - b.min)) {
      if (width >= min) active.set(groupOf(name), name);
    }
    return new Set(active.values());
  }

  function rowClasses(): { row: string; name: string; actions: string } {
    const html = render({ connections: [{ ...connected("linkedin"), username: "A rather long company page name" }] });
    // The card's first child is the row.
    const row = /sm:p-5[^"]*"><div class="([^"]*)">/.exec(html)![1];
    const name = /<div class="(flex min-w-0 flex-1 items-start[^"]*)">/.exec(html)![1];
    const actions = /<div class="([^"]*flex-wrap items-center gap-2[^"]*)">/.exec(html)![1];
    return { row, name, actions };
  }

  it.each([360, 768, 1024])("%i px: stacked, the actions wrap below the name", (width) => {
    const { row, actions } = rowClasses();
    expect(at(row, width).has("flex-col")).toBe(true);
    expect(at(row, width).has("flex-row")).toBe(false);
    expect(at(actions, width).has("flex-wrap")).toBe(true);
  });

  it("1280 px: side by side, the name column keeps a minimum width, the actions wrap", () => {
    const { row, name, actions } = rowClasses();
    expect(at(row, 1280).has("flex-row")).toBe(true);
    expect(at(name, 1280).has("min-w-[12rem]")).toBe(true);
    expect(at(actions, 1280).has("flex-wrap")).toBe(true);
    expect(at(actions, 1280).has("shrink-0")).toBe(false);
  });
});

// R11-pages L2: a member's unconnected row says who can connect it.
describe("ConnectionsSection unconnected rows for a member", () => {
  const NOTE = "Not connected. The workspace owner can connect it.";

  it("a member reads that the owner can connect it, on every unconnected row and no connected one", () => {
    const html = render({ readOnly: true, connections: [connected("youtube")] });
    expect(html.split(NOTE).length - 1).toBe(ALL.length - 1);
  });

  it("the owner does not", () => {
    expect(render({})).not.toContain(NOTE);
  });
});

// R12 L2: a Business Profile connected without a location; only an owner has the form.
describe("ConnectionsSection, Google Business Profile without a location", () => {
  const gbp = { ...connected("google_business_profile"), username: null, accountIdentifier: "" } as ConnectionSummary;

  it("the owner: choose it below, as before", () => {
    expect(render({ connections: [gbp] })).toContain("Connected. Choose the Maps location to post to below.");
  });

  it("a member: who chooses it", () => {
    const html = render({ readOnly: true, connections: [gbp] });
    expect(html).toContain("Connected. The workspace owner chooses the Maps location.");
    expect(html).not.toContain("Choose the Maps location");
  });
});

// R13 L2: a location chosen (pasted, or picked before titles were saved) but no title read yet.
describe("ConnectionsSection, Google Business Profile with a chosen location but no title", () => {
  const gbp = {
    ...connected("google_business_profile"),
    username: null,
    accountIdentifier: "",
    locationName: "locations/123",
  } as ConnectionSummary;

  for (const readOnly of [false, true]) {
    it(readOnly ? "a member: posts go to it" : "the owner: posts go to it", () => {
      const html = render({ readOnly, connections: [gbp] });
      expect(html).toContain("Connected. Posts go to the chosen Maps location.");
      expect(html).not.toContain("Choose the Maps location");
      expect(html).not.toContain("chooses the Maps location");
    });
  }
});

// JJ3 lead review: owner "Go to Settings" links for Google failures land on this card.
describe("ConnectionsSection: the Google Business Profile card's anchor", () => {
  it("is id=google-business-profile, on that card only", () => {
    const html = render({});
    expect(html.split('id="google-business-profile"').length - 1).toBe(1);
    const card = html.slice(html.indexOf('id="google-business-profile"'));
    expect(card).toContain("Google Business Profile");
    // The same scroll margin as Settings' other anchors (settings/page.tsx), clear of the header.
    const tag = html.match(/<div[^>]*id="google-business-profile"[^>]*>/)![0];
    expect(tag).toMatch(/class="[^"]*\bscroll-mt-32\b[^"]*\blg:scroll-mt-20\b/);
  });
});

// Lead follow-up (LL1's GBP publish 403): the sentence sends an owner to "Sign
// in to Google again on the Google Business Profile card in Settings", so that
// card has that control for an owner whenever it shows a connected listing,
// unless it already shows Reconnect (then Reconnect is the one step).
describe("ConnectionsSection: the Business Profile card's Google sign-in", () => {
  const gbp = (overrides: Partial<ConnectionSummary> = {}) =>
    ({ ...connected("google_business_profile"), ...overrides }) as ConnectionSummary;
  // Connect on an unconnected card goes to the same start route; this is the sign-in link only.
  const signIn = (html: string) =>
    (html.match(/<a [^>]*href="\/api\/auth\/google_business_profile\/start[^"]*"[^>]*>[\s\S]*?<\/a>/g) ?? []).filter((link) =>
      link.includes("Sign in to Google again"),
    );

  it("an owner with a connected listing: the in-place sign-in for this page's workspace, with the hint", () => {
    const html = renderToStaticMarkup(
      createElement(ConnectionsSection, { connections: [gbp()], workspaceId: "ws-A" }),
    );
    const links = signIn(html);
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('href="/api/auth/google_business_profile/start?workspaceId=ws-A"');
    expect(links[0]).toMatch(/>Sign in to Google again <span[^>]*>\(opens in a new tab\)<\/span><\/a>$/);
  });

  // 2026-12-28: the dashboard and the reports send people here when Google
  // refuses the listing's numbers (lib/listingMetrics.ts, "connection").
  it("says it is for refused posts, reviews or numbers, and that the chosen location stays", () => {
    expect(render({ connections: [gbp()] }).replace(/&#x27;/g, "'")).toContain(
      "If Google refuses this listing's posts, reviews or numbers, sign in again with the Google account that manages it. Your chosen location is kept.",
    );
  });

  it("the publish sentence names this link's label and this card", async () => {
    const { GBP_ACCESS_REFUSED_TEXT } = await import("@/lib/publishFailureText");
    expect(GBP_ACCESS_REFUSED_TEXT).toContain("Sign in to Google again on the Google Business Profile card in Settings");
    expect(render({ connections: [gbp()] })).toContain(">Google Business Profile<");
  });

  it("no link for a member, while the card shows Reconnect, or with no connection", () => {
    expect(signIn(render({ connections: [gbp()], readOnly: true }))).toEqual([]);
    expect(signIn(render({ connections: [gbp({ needsReconnect: true })] }))).toEqual([]);
    expect(
      signIn(
        renderToStaticMarkup(
          createElement(ConnectionsSection, {
            connections: [gbp()],
            workspaceId: "ws-1",
            reconnectSoon: ["google_business_profile"],
          }),
        ),
      ),
    ).toEqual([]);
    expect(signIn(render({}))).toEqual([]);
  });
});

// R57 pages-b L2 (#282's rule): every platform's card repeats Connect and How
// to connect, so each one's name starts with its text and names the platform.
describe("ConnectionsSection names each card's controls by platform", () => {
  it("Connect <platform> and How to connect <platform>", () => {
    const html = render({});
    for (const label of ["YouTube", "Instagram", "Google Business Profile"]) {
      expect(html).toMatch(new RegExp(`aria-label="Connect ${label}"[^>]*>Connect</a>`));
      expect(html).toContain(`aria-label="How to connect ${label} (opens in a new tab)"`);
    }
  });

  it("Coming soon, for a platform with no sign-in yet, names it too", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("./connections-section.tsx", import.meta.url)), "utf8");
    expect(source).toContain("aria-label={`Coming soon: ${label}`}");
  });
});

// R59 new-customer-2 L1: TikTok's accountIdentifier is its opaque open_id, never a name to show.
describe("ConnectionsSection, a TikTok row with no account name", () => {
  it("a first connect with no name says Connected, never the open_id", () => {
    const html = render({ connections: [{ ...connected("tiktok"), accountIdentifier: "-000AbOpenId", username: null }] });
    expect(html).toContain(">Connected</p>");
    expect(html).not.toContain("-000AbOpenId");
  });

  it("with a name, says Connected as the name", () => {
    const html = render({ connections: [{ ...connected("tiktok"), accountIdentifier: "-000AbOpenId", username: "Vibe Surf" }] });
    expect(html).toContain("Connected as Vibe Surf");
  });

  it("other platforms still fall back to their account id, as now", () => {
    const html = render({ connections: [{ ...connected("x"), accountIdentifier: "vibesurf", username: null }] });
    expect(html).toContain("Connected as vibesurf");
  });

  // R60 pages-a L2: one helper decides the name; LinkedIn's and a Page's ids are opaque too.
  it("a nameless LinkedIn page or Facebook Page says Connected, never its id", () => {
    for (const [platform, id] of [["linkedin", "aB3xYz9q"], ["facebook_page", "102938475610"]] as const) {
      const html = render({ connections: [{ ...connected(platform), accountIdentifier: id, username: null }] });
      expect(html).toContain(">Connected</p>");
      expect(html).not.toContain(id);
    }
  });

  it("Instagram still falls back to its account id, as now", () => {
    const html = render({ connections: [{ ...connected("instagram"), accountIdentifier: "ig-1", username: null }] });
    expect(html).toContain("Connected as ig-1");
  });

  it("the row's name comes from the shared helper, not its own rule", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("./connections-section.tsx", import.meta.url)), "utf8");
    expect(source).not.toMatch(/\.accountIdentifier/);
    expect(source).toContain("connectionShownName(");
  });
});

// WA (30 Nov): "Watch reviews at" lives in the owner's Google form; a member sees neither.
describe("ConnectionsSection, the Google form with Watch reviews at", () => {
  const gbp = { ...connected("google_business_profile"), locationName: "accounts/1/locations/2" } as ConnectionSummary;

  it("the owner gets the form", () => {
    expect(render({ connections: [gbp] })).toContain("[gbp location form]");
  });

  it("a member doesn't", () => {
    expect(render({ readOnly: true, connections: [gbp] })).not.toContain("[gbp location form]");
  });
});

// 2 Dec 2026: Pinterest test mode (PINTEREST_API_ENV=sandbox, read by the page on the server).
describe("ConnectionsSection Pinterest test mode line", () => {
  // R73-T item 4: test mode pins photos only (Pinterest's sandbox has no video Pins).
  const LINE =
    "Test mode: Pins go to Pinterest's test area, where only the connected account sees them, until Pinterest approves Vibe Socials. Only photos are pinned in test mode.";

  function renderMode(pinterestTestMode: boolean, connections: ConnectionSummary[] = []): string {
    return renderToStaticMarkup(
      createElement(ConnectionsSection, { connections, workspaceId: "ws-1", pinterestTestMode }),
    );
  }

  it("is on the Pinterest row, connected or not, when test mode is on", () => {
    expect(renderMode(true)).toContain(escaped(LINE));
    expect(renderMode(true, [connected("pinterest")])).toContain(escaped(LINE));
    expect(renderMode(true).split(escaped(LINE))).toHaveLength(2);
  });

  it("is absent in live mode", () => {
    expect(renderMode(false)).not.toContain("Test mode");
    expect(render({})).not.toContain("Test mode");
  });
});
