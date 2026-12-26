import { beforeEach, describe, expect, it, vi } from "vitest";

// The window query itself is tested in server/auth/undoWindow.test.ts.
const { windows } = vi.hoisted(() => ({ windows: new Map<string, Date>() }));
vi.mock("@/server/auth/undoWindow", () => ({
  accountUndoWindowUntil: async (_db: unknown, userId: string) => windows.get(userId) ?? null,
}));

import { ownerStaysLock, workspaceDeleteLock } from "./ownerUndoWindow";

const NOW = new Date("2026-12-24T12:00:00.000Z");
const EARLY = new Date("2026-12-25T12:00:00.000Z");
const LATE = new Date("2026-12-27T12:00:00.000Z");

const findMany = vi.fn(async () => [{ userId: "user-1" }, { userId: "user-2" }]);
const db = { workspaceMember: { findMany }, emailChangeRequest: {} } as unknown as Parameters<typeof workspaceDeleteLock>[0];

beforeEach(() => windows.clear());

describe("workspaceDeleteLock", () => {
  const ask = () => workspaceDeleteLock(db, { workspaceId: "ws-1", callerId: "user-1", now: NOW });

  it("null when nobody here is in the window; every member is asked about, whatever their role", async () => {
    windows.set("not-here", LATE);
    expect(await ask()).toBeNull();
    expect(findMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1" }, select: { userId: true } });
  });

  it("the caller's own change is said as deleting the account says it", async () => {
    windows.set("user-1", LATE);
    expect(await ask()).toEqual({
      error:
        "You changed your email recently. You can delete this workspace after December 27, 2026, or undo the change from the link sent to your previous address.",
      undoLock: "delete_own",
      until: LATE.toISOString(),
    });
  });

  it("someone else's change blocks it too, without saying whose, and the date is the last one", async () => {
    windows.set("user-1", EARLY);
    windows.set("user-2", LATE);
    expect(await ask()).toEqual({
      error: "Someone in this workspace changed their email address recently, so it can't be deleted until after December 27, 2026.",
      undoLock: "delete_other",
      until: LATE.toISOString(),
    });
  });
});

describe("ownerStaysLock", () => {
  it("null when that owner is not in the window", async () => {
    windows.set("user-1", LATE);
    expect(await ownerStaysLock(db, { ownerId: "user-2", action: "step_down", now: NOW })).toBeNull();
  });

  it.each([
    ["step_down", "You changed your email recently. You can become a member after December 27, 2026, or undo the change from the link sent to your previous address."],
    ["leave", "You changed your email recently. You can leave this workspace after December 27, 2026, or undo the change from the link sent to your previous address."],
  ] as const)("%s says when it can be done", async (action, error) => {
    windows.set("user-2", LATE);
    expect(await ownerStaysLock(db, { ownerId: "user-2", action, now: NOW })).toEqual({ error, undoLock: action, until: LATE.toISOString() });
  });
});
