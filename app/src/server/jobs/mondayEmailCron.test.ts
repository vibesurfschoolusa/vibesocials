import { beforeEach, describe, expect, it, vi } from "vitest";

// The cron's wiring only: the run itself has its own suite
// (mondayEmail.test.ts). No database, Resend or Inngest is reached.
const { runMock } = vi.hoisted(() => ({ runMock: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@vercel/blob", () => ({ del: vi.fn() }));
vi.mock("@/server/jobs/mondayEmail", () => ({ runMondayEmails: runMock }));

import { inngestFunctions, mondayEmail } from "./inngest-functions";

function fakeStep() {
  const order: string[] = [];
  return {
    order,
    run: vi.fn(async (id: string, cb: () => unknown) => {
      order.push(id);
      const out = await cb();
      return out === undefined ? undefined : JSON.parse(JSON.stringify(out));
    }),
  };
}

function registeredTriggers(): unknown {
  const { getConfig } = mondayEmail as unknown as {
    getConfig(opts: { baseUrl: URL; appPrefix: string }): Array<{ id: string; triggers: unknown }>;
  };
  return getConfig
    .call(mondayEmail, { baseUrl: new URL("https://app.example/api/inngest"), appPrefix: "vibe-socials" })
    .find((config) => config.id === "vibe-socials-monday-email")?.triggers;
}

const RESULT = { emailed: 1, nothingToTell: 1, skipped: 0, held: 0, failed: 0, errors: 0, left: 0 };

beforeEach(() => {
  runMock.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("mondayEmail (monday-email)", () => {
  it("is registered with its id, skips a run while one is going, and runs Mondays at 13:30 UTC", () => {
    expect(inngestFunctions).toContain(mondayEmail);
    const opts = (mondayEmail as unknown as { opts: { id: string; singleton?: unknown } }).opts;
    expect(opts.id).toBe("monday-email");
    expect(opts.singleton).toEqual({ mode: "skip" });
    expect(registeredTriggers()).toEqual([{ cron: "30 13 * * 1" }]);
  });

  it("does its work in one step and returns the run's counts", async () => {
    runMock.mockResolvedValue(RESULT);
    const step = fakeStep();
    const handler = (mondayEmail as unknown as { fn: (args: unknown) => Promise<unknown> }).fn;

    const result = await handler({ event: {}, step, runId: "run-1" });

    expect(step.order).toEqual(["send"]);
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual(RESULT);
  });
});
