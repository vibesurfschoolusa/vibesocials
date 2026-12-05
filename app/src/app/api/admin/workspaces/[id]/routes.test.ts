import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  after: vi.fn(),
  setWorkspaceLimits: vi.fn(),
  pauseWorkspace: vi.fn(),
  resumeWorkspace: vi.fn(),
  disconnectWorkspacePlatform: vi.fn(),
  notify: vi.fn(),
  notifyDisconnect: vi.fn(),
  revokeAtPlatform: vi.fn(),
}));

vi.mock("@/lib/operator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/operator")>()),
  requireOperator: h.requireOperator,
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: h.after,
}));
vi.mock("@/server/admin/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/admin/actions")>()),
  setWorkspaceLimits: h.setWorkspaceLimits,
  pauseWorkspace: h.pauseWorkspace,
  resumeWorkspace: h.resumeWorkspace,
  disconnectWorkspacePlatform: h.disconnectWorkspacePlatform,
}));
vi.mock("@/server/admin/pauseEmail", () => ({ notifyOwnersOfPauseChange: h.notify }));
vi.mock("@/server/admin/disconnectEmail", () => ({ notifyOwnersOfOperatorDisconnect: h.notifyDisconnect }));
vi.mock("@/server/connections/revokeAtPlatform", () => ({ revokeAtPlatform: h.revokeAtPlatform }));

import { POST as limits } from "./limits/route";
import { POST as pause } from "./pause/route";
import { POST as resume } from "./resume/route";
import { POST as disconnect } from "./disconnect/route";

const OPS = { userId: "op-1", email: "ops@example.com" };
const ctx = { params: Promise.resolve({ id: "ws-1" }) };

function req(body: unknown) {
  return new Request("http://localhost/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
  h.requireOperator.mockResolvedValue(OPS);
  h.notify.mockResolvedValue(undefined);
});

it("every change route counts against the operator's change budget", async () => {
  h.setWorkspaceLimits.mockResolvedValue({ status: "unchanged" });
  h.pauseWorkspace.mockResolvedValue({ status: "unchanged" });
  h.resumeWorkspace.mockResolvedValue({ status: "unchanged" });
  await limits(req({ limitPostsPerDay: 1 }), ctx);
  await pause(req({ reason: "r" }), ctx);
  await resume(req({}), ctx);
  expect(h.requireOperator.mock.calls).toEqual([["change"], ["change"], ["change"]]);
});

describe("POST limits", () => {
  it("validates the body before writing", async () => {
    const response = await limits(req({ limitPostsPerDay: -1 }), ctx);
    expect(response.status).toBe(400);
    expect(h.setWorkspaceLimits).not.toHaveBeenCalled();
    expect((await limits(req("not json"), ctx)).status).toBe(400);
  });

  it("refuses an empty change", async () => {
    const response = await limits(req({}), ctx);
    expect(response.status).toBe(400);
    expect(h.setWorkspaceLimits).not.toHaveBeenCalled();
  });

  it("passes on only the keys in the body", async () => {
    h.setWorkspaceLimits.mockResolvedValue({ status: "changed" });
    await limits(req({ limitStorageMb: 2048 }), ctx);
    expect(h.setWorkspaceLimits.mock.calls[0][0].limits).toEqual({ limitStorageMb: 2048 });
  });

  it("writes the change as the operator", async () => {
    h.setWorkspaceLimits.mockResolvedValue({ status: "changed" });
    const response = await limits(req({ limitPostsPerDay: 5, limitStorageMb: null }), ctx);
    expect(await response.json()).toEqual({ ok: true, changed: true });
    expect(h.setWorkspaceLimits).toHaveBeenCalledWith({
      operator: OPS,
      workspaceId: "ws-1",
      limits: { limitPostsPerDay: 5, limitStorageMb: null },
    });
  });

  it("answers the plain 404 for a workspace that does not exist", async () => {
    h.setWorkspaceLimits.mockResolvedValue({ status: "not_found" });
    const response = await limits(req({ limitPostsPerDay: 5 }), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  });
});

describe("POST pause", () => {
  it("requires a reason", async () => {
    const response = await pause(req({ reason: "" }), ctx);
    expect(response.status).toBe(400);
    expect(h.pauseWorkspace).not.toHaveBeenCalled();
  });

  it("pauses and emails the owners once, after the response", async () => {
    h.pauseWorkspace.mockResolvedValue({ status: "changed", actionId: "act-1", workspaceName: "Surf Co" });
    const response = await pause(req({ reason: " Unpaid invoice. " }), ctx);
    expect(await response.json()).toEqual({ ok: true, changed: true });
    expect(h.pauseWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ operator: OPS, workspaceId: "ws-1", reason: "Unpaid invoice." }),
    );
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.after).toHaveBeenCalledTimes(1);
    await h.after.mock.calls[0][0]();
    expect(h.notify).toHaveBeenCalledWith({
      actionId: "act-1",
      kind: "pause",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      reason: "Unpaid invoice.",
    });
  });

  it("emails nobody when the workspace was already paused", async () => {
    h.pauseWorkspace.mockResolvedValue({ status: "unchanged" });
    const response = await pause(req({ reason: "Again." }), ctx);
    expect(await response.json()).toEqual({ ok: true, changed: false });
    expect(h.after).not.toHaveBeenCalled();
  });
});

describe("POST resume", () => {
  it("resumes and emails the owners once, after the response", async () => {
    h.resumeWorkspace.mockResolvedValue({ status: "changed", actionId: "act-2", workspaceName: "Surf Co" });
    const response = await resume(req({}), ctx);
    expect(await response.json()).toEqual({ ok: true, changed: true });
    expect(h.after).toHaveBeenCalledTimes(1);
    await h.after.mock.calls[0][0]();
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "resume", actionId: "act-2" }));
  });

  it("emails nobody when the workspace was not paused", async () => {
    h.resumeWorkspace.mockResolvedValue({ status: "unchanged" });
    expect(await (await resume(req({}), ctx)).json()).toEqual({ ok: true, changed: false });
    expect(h.after).not.toHaveBeenCalled();
  });

  it("answers the plain 404 for a workspace that does not exist", async () => {
    h.resumeWorkspace.mockResolvedValue({ status: "not_found" });
    expect((await resume(req({}), ctx)).status).toBe(404);
  });
});

// R85-S item 4.
describe("POST disconnect", () => {
  it("counts against the operator's change budget", async () => {
    h.disconnectWorkspacePlatform.mockResolvedValue({ status: "unchanged" });
    await disconnect(req({ platform: "x", connectionId: "conn-1" }), ctx);
    expect(h.requireOperator.mock.calls).toEqual([["change"]]);
  });

  it("refuses anyone who is not an operator, touching nothing", async () => {
    h.requireOperator.mockResolvedValue(NextResponse.json({ error: "Not found" }, { status: 404 }));
    const response = await disconnect(req({ platform: "x", connectionId: "conn-1" }), ctx);
    expect(response.status).toBe(404);
    expect(h.disconnectWorkspacePlatform).not.toHaveBeenCalled();
    expect(h.after).not.toHaveBeenCalled();
  });

  it("validates the platform before deleting anything", async () => {
    expect((await disconnect(req({ platform: "myspace" }), ctx)).status).toBe(400);
    expect((await disconnect(req("not json"), ctx)).status).toBe(400);
    expect(h.disconnectWorkspacePlatform).not.toHaveBeenCalled();
  });

  it("disconnects as the operator and tells the owners after the response", async () => {
    h.disconnectWorkspacePlatform.mockResolvedValue({ status: "changed", actionId: "act-9", workspaceName: "Surf Co" });
    const response = await disconnect(req({ platform: "instagram", connectionId: "conn-1" }), ctx);
    expect(await response.json()).toEqual({ ok: true, changed: true });
    expect(h.disconnectWorkspacePlatform).toHaveBeenCalledWith({
      operator: OPS,
      workspaceId: "ws-1",
      platform: "instagram",
      connectionId: "conn-1",
    });
    expect(h.notifyDisconnect).not.toHaveBeenCalled();
    expect(h.after).toHaveBeenCalledTimes(1);
    await h.after.mock.calls[0][0]();
    expect(h.notifyDisconnect).toHaveBeenCalledWith({
      actionId: "act-9",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      platform: "instagram",
    });
  });

  // R100-V: the operator's Disconnect revokes at the platform too, after the response.
  it("revokes the removed account at the platform after the response", async () => {
    const revokes = [{ connectionId: "conn-1", workspaceId: "ws-1", platform: "youtube", token: "old-refresh" }];
    h.disconnectWorkspacePlatform.mockResolvedValue({ status: "changed", actionId: "act-9", workspaceName: "Surf Co", revokes });
    const response = await disconnect(req({ platform: "youtube", connectionId: "conn-1" }), ctx);
    expect(response.status).toBe(200);
    expect(h.revokeAtPlatform).not.toHaveBeenCalled();
    for (const [callback] of h.after.mock.calls) await callback();
    expect(h.revokeAtPlatform).toHaveBeenCalledTimes(1);
    expect(h.revokeAtPlatform).toHaveBeenCalledWith(revokes);
  });

  it("with nothing connected now, says so and tells nobody", async () => {
    h.disconnectWorkspacePlatform.mockResolvedValue({ status: "unchanged" });
    const response = await disconnect(req({ platform: "x", connectionId: "conn-1" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Nothing is connected for that platform now. Reload the page.",
      code: "NOT_CONNECTED",
    });
    expect(h.after).not.toHaveBeenCalled();
  });

  it("an id that is not the platform's connection says so and tells nobody", async () => {
    h.disconnectWorkspacePlatform.mockResolvedValue({ status: "wrong_platform" });
    const response = await disconnect(req({ platform: "instagram", connectionId: "conn-1" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "This account is not the one connected for Instagram now. Reload the page.",
      code: "CONNECTION_REPLACED",
    });
    expect(h.after).not.toHaveBeenCalled();
  });

  it("refuses an account replaced since the page loaded, telling the operator to reload", async () => {
    h.disconnectWorkspacePlatform.mockResolvedValue({ status: "replaced" });
    const response = await disconnect(req({ platform: "x", connectionId: "conn-1" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "This account was replaced since the page loaded. Reload to see the one connected now.",
      code: "CONNECTION_REPLACED",
    });
    expect(h.after).not.toHaveBeenCalled();
  });

  it("answers the plain 404 for a workspace that does not exist", async () => {
    h.disconnectWorkspacePlatform.mockResolvedValue({ status: "not_found" });
    const response = await disconnect(req({ platform: "x", connectionId: "conn-1" }), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  });
});
