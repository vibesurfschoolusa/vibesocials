import { beforeEach, describe, expect, it, vi } from "vitest";

// The cron's wiring only; the checks have their own suite (selfCheck.test.ts).
const { runSelfCheckMock } = vi.hoisted(() => ({ runSelfCheckMock: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@vercel/blob", () => ({ del: vi.fn() }));
vi.mock("@/server/jobs/selfCheck", () => ({ runSelfCheck: runSelfCheckMock }));

import { inngestFunctions, operatorSelfCheck } from "./inngest-functions";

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
  const { getConfig } = operatorSelfCheck as unknown as {
    getConfig(opts: { baseUrl: URL; appPrefix: string }): Array<{ id: string; triggers: unknown }>;
  };
  return getConfig
    .call(operatorSelfCheck, { baseUrl: new URL("https://app.example/api/inngest"), appPrefix: "vibe-socials" })
    .find((config) => config.id === "vibe-socials-operator-self-check")?.triggers;
}

beforeEach(() => {
  runSelfCheckMock.mockReset();
  runSelfCheckMock.mockResolvedValue({ lines: 0, sent: false });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

// R82-OP: one function, one daily cron at a slot no other job uses (07:35 UTC:
// the hourly jobs run at :00, :15, :30 and :45 and the scanner every 10
// minutes), ONE step: about 62 executions a month.
describe("operatorSelfCheck (operator-self-check)", () => {
  it("is registered with its id and runs daily at 07:35 UTC", () => {
    expect(inngestFunctions).toContain(operatorSelfCheck);
    expect((operatorSelfCheck as unknown as { opts: { id: string } }).opts.id).toBe("operator-self-check");
    expect(registeredTriggers()).toEqual([{ cron: "35 7 * * *" }]);
  });

  it("runs exactly one step", async () => {
    const step = fakeStep();
    const handler = (operatorSelfCheck as unknown as { fn: (args: unknown) => Promise<unknown> }).fn;

    await expect(handler({ event: {}, step, runId: "run-1" })).resolves.toEqual({ lines: 0, sent: false });

    expect(step.order).toEqual(["check"]);
    expect(runSelfCheckMock).toHaveBeenCalledTimes(1);
  });
});
