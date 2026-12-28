import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COMPOSE_CTA,
  dashboardHeading,
  deriveDashboardCta,
  deriveGettingStarted,
  workspaceSetupFrom,
  type WorkspaceSetup,
} from "./gettingStarted";
import type { ConnectionStatus } from "@/lib/connectionsDto";
import type { PostJobDTO } from "@/lib/postsDto";

// Same factory-with-overrides pattern as usePostJobs.test.ts — only the
// fields deriveGettingStarted actually reads (connection.connected,
// jobs.length) vary per test; everything else is a fixed, valid stand-in.
function connection(partial: Partial<ConnectionStatus> = {}): ConnectionStatus {
  return {
    platform: "youtube",
    connected: false,
    needsReconnect: false,
    ...partial,
  };
}

function job(partial: Partial<PostJobDTO> = {}): PostJobDTO {
  return {
    id: "job",
    status: "completed",
    createdAt: "2026-07-10T00:00:00.000Z",
    updatedAt: "2026-07-10T00:00:00.000Z",
    scheduledFor: null,
    caption: "c",
    results: [],
    media: null,
    mediaCount: 1,
    publish: null,
    createdBy: null,
    approvalState: "none" as const,
    platformCaptions: null,
    ...partial,
  };
}

const owner: WorkspaceSetup = { role: "owner", footerSet: false, websiteSet: false, businessFactsSet: false, hasClientLink: false };
const member: WorkspaceSetup = { ...owner, role: "member" };
const ownerAllSet: WorkspaceSetup = { ...owner, footerSet: true, businessFactsSet: true };
const connected = [connection({ connected: true })];

describe("deriveGettingStarted", () => {
  it("is not ready (and hidden) while any source is still null", () => {
    const cases: Array<[ConnectionStatus[] | null, PostJobDTO[] | null, WorkspaceSetup | null]> = [
      [null, null, owner],
      [[], null, owner],
      [null, [], owner],
      [[], [], null],
    ];
    for (const args of cases) {
      expect(deriveGettingStarted(args[0], args[1], args[2])).toMatchObject({
        ready: false,
        show: false,
        showClients: false,
      });
    }
  });

  it("shows all four steps open for a brand-new owner", () => {
    expect(deriveGettingStarted([connection()], [], owner)).toEqual({
      ready: true,
      steps: ["connect", "footer", "business", "post"],
      connectDone: false,
      footerDone: false,
      businessDone: false,
      postDone: false,
      complete: false,
      show: true,
      showClients: false,
    });
  });

  it("connected only: the other three stay open", () => {
    const state = deriveGettingStarted(
      [connection(), connection({ platform: "x", connected: true })],
      [],
      owner,
    );
    expect(state).toMatchObject({ connectDone: true, footerDone: false, businessDone: false, postDone: false, show: true });
  });

  it("a connections list of all-disconnected rows does NOT count as connected", () => {
    const state = deriveGettingStarted([connection(), connection({ platform: "x" })], [], owner);
    expect(state.connectDone).toBe(false);
  });

  it("connected and a website: the footer step is done", () => {
    const setup = workspaceSetupFrom({ companyWebsite: "https://example.com", defaultHashtags: null, businessFacts: null }, "owner", false);
    const state = deriveGettingStarted(connected, [], setup);
    expect(state).toMatchObject({ connectDone: true, footerDone: true, businessDone: false, show: true });
  });

  it("hashtags alone are enough for the footer step", () => {
    const setup = workspaceSetupFrom({ companyWebsite: null, defaultHashtags: "#surf", businessFacts: null }, "owner", false);
    expect(deriveGettingStarted([], [], setup)).toMatchObject({ footerDone: true, businessDone: false });
  });

  it("a saved About your business is the business step", () => {
    const setup = workspaceSetupFrom({ companyWebsite: null, defaultHashtags: null, businessFacts: "We fix leaks in Boise." }, "owner", false);
    expect(deriveGettingStarted([], [], setup)).toMatchObject({ footerDone: false, businessDone: true });
  });

  // 2026-12-27: how the business sounds is optional; what it offers is what the AI lacks.
  it("a brand voice alone does not tick the business step", () => {
    const withVoice = { companyWebsite: null, defaultHashtags: null, businessFacts: null, brandVoice: "Friendly, short.", brandVoiceExamples: "Waves at 7." };
    expect(deriveGettingStarted([], [], workspaceSetupFrom(withVoice, "owner", false)).businessDone).toBe(false);
  });

  it("marks post done for any job, including a draft that never published", () => {
    const state = deriveGettingStarted([connection()], [job({ status: "draft" })], owner);
    expect(state.postDone).toBe(true);
    expect(state.connectDone).toBe(false);
    expect(state.show).toBe(true);
  });

  // Fix round 1: the block shows only while connect or the first post is open,
  // as before S2, so an established owner never sees it come back.
  // Fix round 2: an established owner gets the clients block whatever the settings say.
  it("connected and posted with no website, hashtags or business facts: no block, the clients block", () => {
    expect(deriveGettingStarted(connected, [job()], owner)).toMatchObject({
      footerDone: false,
      businessDone: false,
      complete: true,
      show: false,
      showClients: true,
    });
  });

  it("an owner with nothing done: Get started, no clients block", () => {
    expect(deriveGettingStarted([], [], ownerAllSet)).toMatchObject({ show: true, showClients: false });
  });

  it("connected only: the block lists all four steps with the settings' real state", () => {
    const state = deriveGettingStarted(connected, [], { ...owner, businessFactsSet: true });
    expect(state).toMatchObject({
      steps: ["connect", "footer", "business", "post"],
      connectDone: true,
      footerDone: false,
      businessDone: true,
      show: true,
    });
  });

  it("posted but nothing connected: the block shows, as before", () => {
    expect(deriveGettingStarted([], [job()], ownerAllSet)).toMatchObject({ postDone: true, connectDone: false, show: true });
  });

  it("hides once all four steps are done, and offers the clients block", () => {
    expect(deriveGettingStarted(connected, [job()], ownerAllSet)).toEqual({
      ready: true,
      steps: ["connect", "footer", "business", "post"],
      connectDone: true,
      footerDone: true,
      businessDone: true,
      postDone: true,
      complete: true,
      show: false,
      showClients: true,
    });
  });

  it("a member with connections and no posts sees only the post step", () => {
    expect(deriveGettingStarted(connected, [], member)).toMatchObject({
      steps: ["post"],
      complete: false,
      show: true,
      showClients: false,
    });
  });

  it("a member sees nothing while the owner has connected nothing", () => {
    expect(deriveGettingStarted([connection()], [], member)).toMatchObject({ show: false, showClients: false });
  });

  it("a member who has posted sees nothing", () => {
    expect(deriveGettingStarted(connected, [job()], member)).toMatchObject({ complete: true, show: false });
  });

  it("the clients block shows an owner with a client link before the steps are done", () => {
    const state = deriveGettingStarted([], [], { ...owner, hasClientLink: true });
    expect(state).toMatchObject({ show: true, showClients: true });
  });

  it("the clients block never shows a member", () => {
    expect(deriveGettingStarted(connected, [job()], { ...ownerAllSet, role: "member", hasClientLink: true }).showClients).toBe(false);
  });
});

describe("workspaceSetupFrom", () => {
  const empty = { companyWebsite: null, defaultHashtags: null, businessFacts: null };

  it("reads nothing set from empty or blank fields", () => {
    expect(workspaceSetupFrom(empty, "owner", false)).toEqual(owner);
    expect(workspaceSetupFrom({ ...empty, companyWebsite: "  ", businessFacts: " " }, "owner", false)).toEqual(owner);
  });

  it("a website is set only by a company website, not by hashtags", () => {
    expect(workspaceSetupFrom({ ...empty, companyWebsite: "www.example.com" }, "owner", false)).toMatchObject({ footerSet: true, websiteSet: true });
    expect(workspaceSetupFrom({ ...empty, defaultHashtags: "#surf" }, "owner", false)).toMatchObject({ footerSet: true, websiteSet: false });
  });

  it("never says a member has a client link", () => {
    expect(workspaceSetupFrom(empty, "member", true).hasClientLink).toBe(false);
  });
});

describe("deriveDashboardCta", () => {
  it("returns null while connections are unresolved", () => {
    // The caller shows a skeleton rather than flashing the wrong label and
    // swapping it once the fetch lands. `null` covers both "in flight" and
    // "failed", so the caller must tell those apart itself — see COMPOSE_CTA.
    expect(deriveDashboardCta(null)).toBeNull();
  });

  // useConnections leaves `connections` null on a failed fetch, so an unwary
  // caller would park a loading skeleton on screen forever. The fallback keeps
  // the header usable: composing is safe to offer blind because the composer
  // shows its own connect CTA when nothing is connected.
  it("exposes a compose fallback for callers whose fetch failed", () => {
    expect(COMPOSE_CTA).toEqual({
      kind: "compose",
      href: "/posts/new",
      label: "Create post",
    });
    expect(deriveDashboardCta([connection({ connected: true })])).toEqual(
      COMPOSE_CTA,
    );
  });

  // Leading with "Create post" when nothing is connected sends the user to a
  // composer that can only tell them to go connect something.
  // 2026-11-09 first-run check: straight to the Connections section, not the
  // top of Settings (caption settings).
  it("leads with connecting when nothing is connected", () => {
    expect(deriveDashboardCta([])).toEqual({
      kind: "connect",
      href: "/settings#connections",
      label: "Connect a platform",
    });
    expect(deriveDashboardCta([connection({ connected: false })])).toMatchObject({
      kind: "connect",
    });
  });

  it("leads with composing once any platform is connected", () => {
    expect(
      deriveDashboardCta([
        connection({ platform: "tiktok", connected: false }),
        connection({ platform: "youtube", connected: true }),
      ]),
    ).toEqual({ kind: "compose", href: "/posts/new", label: "Create post" });
  });

  // A connection that needs reconnecting is still a connection: the composer
  // works, and the ConnectionHealth widget is what flags the problem.
  it("still leads with composing when the only connection needs reconnecting", () => {
    expect(
      deriveDashboardCta([connection({ connected: true, needsReconnect: true })]),
    ).toMatchObject({ kind: "compose" });
  });
});

// P1: the clients block learns whether the plan pauses client links; nothing is added otherwise.
describe("workspaceSetupFrom and the plan", () => {
  const empty = { companyWebsite: null, defaultHashtags: null, businessFacts: null };
  const LATER = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
  const STARTER = { plan: "starter", planStatus: "active", currentPeriodEnd: LATER };

  afterEach(() => vi.unstubAllEnvs());

  it("marks client links paused on Starter with billing on", () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    expect(workspaceSetupFrom({ ...empty, ...STARTER }, "owner", true).clientLinksPaused).toBe(true);
  });

  it("adds nothing on Growth, in a trial, for an exempt workspace or with billing off", () => {
    for (const [billing, on] of [
      [{ ...STARTER, plan: "growth" }, true],
      [{ trialEndsAt: LATER }, true],
      [{ ...STARTER, billingExempt: true }, true],
      [STARTER, false],
    ] as const) {
      vi.stubEnv("BILLING_ENABLED", on ? "true" : "");
      expect(workspaceSetupFrom({ ...empty, ...billing }, "owner", true)).not.toHaveProperty("clientLinksPaused");
    }
  });
});

// 2026-12-27: every plan's AI draws on the business facts, so every owner gets the step.
describe("Get started and the plan", () => {
  const empty = { companyWebsite: null, defaultHashtags: null, businessFacts: null };
  const LATER = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
  const STARTER = { plan: "starter", planStatus: "active", currentPeriodEnd: LATER };
  const stepsFor = (billing: Record<string, unknown>) =>
    deriveGettingStarted([], [], workspaceSetupFrom({ ...empty, ...billing }, "owner", false)).steps;

  afterEach(() => vi.unstubAllEnvs());

  it("four steps in a trial, on Starter, for an exempt workspace and with billing off", () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    for (const billing of [{ trialEndsAt: LATER }, STARTER, { ...STARTER, billingExempt: true }]) {
      expect(stepsFor(billing)).toEqual(["connect", "footer", "business", "post"]);
    }
    vi.stubEnv("BILLING_ENABLED", "");
    expect(stepsFor(STARTER)).toEqual(["connect", "footer", "business", "post"]);
  });
});

// 2026-11-14: greet by first name once there is something to come back to.
describe("dashboardHeading", () => {
  const state = (ready: boolean, connectDone: boolean, postDone: boolean) => ({ ready, connectDone, postDone });
  it("welcomes a returning person by first name", () => {
    expect(dashboardHeading(state(true, true, false), "Klaus")).toBe("Welcome back, Klaus");
    expect(dashboardHeading(state(true, false, true), "Klaus")).toBe("Welcome back, Klaus");
  });
  it("says Welcome back without a name", () => {
    expect(dashboardHeading(state(true, true, true), null)).toBe("Welcome back");
  });
  it("is unchanged for a first visit and when the fetches failed", () => {
    expect(dashboardHeading(state(true, false, false), "Klaus")).toBe("Welcome to Vibe Socials");
    expect(dashboardHeading(state(false, false, false), "Klaus")).toBe("Dashboard");
  });
});

// R11-client-journey L2: only the owner can connect, so a member is never led to Settings.
describe("deriveDashboardCta for a member", () => {
  it("nothing connected: a member gets Create post (Create says the owner connects), the owner Connect a platform", () => {
    expect(deriveDashboardCta([], "member")).toEqual(COMPOSE_CTA);
    expect(deriveDashboardCta([connection({ connected: false })], "member")).toEqual(COMPOSE_CTA);
    expect(deriveDashboardCta([], "owner")).toMatchObject({ kind: "connect", label: "Connect a platform" });
  });

  it("connected: both get Create post", () => {
    expect(deriveDashboardCta([connection({ connected: true })], "member")).toEqual(COMPOSE_CTA);
    expect(deriveDashboardCta([connection({ connected: true })], "owner")).toEqual(COMPOSE_CTA);
  });

  it("still null while connections are unresolved", () => {
    expect(deriveDashboardCta(null, "member")).toBeNull();
  });
});
