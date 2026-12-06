import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R118-P item 1: a person's name was written only at sign-up, and others see
 * it (Team, a post's "by" line, approval emails, the greeting). Settings,
 * Account now changes it, by the sign-up rule.
 */

const { getCurrentUserMock, updateManyMock, checkRateLimitMock } = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn(),
  updateManyMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getCurrentUser: getCurrentUserMock }));
vi.mock("@/lib/db", () => ({ prisma: { user: { updateMany: updateManyMock } } }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));

import { GET, POST } from "./route";
import { PERSON_NAME_MAX_LENGTH, PERSON_NAME_TOO_LONG } from "./personName";

function post(body: unknown): Request {
  return new Request("https://vibesocials.wtf/api/me/name", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  getCurrentUserMock.mockReset();
  updateManyMock.mockReset();
  checkRateLimitMock.mockReset();
  getCurrentUserMock.mockResolvedValue({ id: "user-1", name: "Maria" });
  updateManyMock.mockResolvedValue({ count: 1 });
  checkRateLimitMock.mockResolvedValue({ allowed: true });
});

describe("GET /api/me/name", () => {
  it("answers the signed-in person's own name", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name: "Maria" });
  });

  it("answers null when they never gave one", async () => {
    getCurrentUserMock.mockResolvedValue({ id: "user-1", name: null });
    expect(await (await GET()).json()).toEqual({ name: null });
  });

  it("is 401 when signed out", async () => {
    getCurrentUserMock.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
  });
});

describe("POST /api/me/name", () => {
  it("saves the new name, cleaned as sign-up cleans it, and answers it", async () => {
    const response = await POST(post({ name: "  Maria   José  Sanz " }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, name: "Maria José Sanz" });
    expect(updateManyMock).toHaveBeenCalledWith({ where: { id: "user-1" }, data: { name: "Maria José Sanz" } });
  });

  it("an empty name clears it, as sign-up allows", async () => {
    const response = await POST(post({ name: "   " }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, name: null });
    expect(updateManyMock).toHaveBeenCalledWith({ where: { id: "user-1" }, data: { name: null } });
  });

  it("writes nothing when the name is the stored one", async () => {
    const response = await POST(post({ name: "Maria" }));

    expect(response.status).toBe(200);
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("refuses a name longer than sign-up allows, with sign-up's sentence", async () => {
    const response = await POST(post({ name: "a".repeat(PERSON_NAME_MAX_LENGTH + 1) }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: PERSON_NAME_TOO_LONG });
    expect(PERSON_NAME_TOO_LONG).toBe("Use a name of up to 48 characters, or leave it empty.");
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("takes a name of exactly the longest length", async () => {
    const response = await POST(post({ name: "a".repeat(PERSON_NAME_MAX_LENGTH) }));
    expect(response.status).toBe(200);
  });

  it.each([[42], [null], [["Maria"]], [{ first: "Maria" }]])("refuses %j", async (name) => {
    const response = await POST(post({ name }));

    expect(response.status).toBe(400);
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("refuses a body that is not JSON", async () => {
    expect((await POST(post("not json"))).status).toBe(400);
  });

  it("is rate-limited like the other account changes, and fails closed", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 120 });
    const limited = await POST(post({ name: "Ana" }));
    expect(limited.status).toBe(429);
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", route: "me/name", failClosed: true }),
    );

    checkRateLimitMock.mockResolvedValue({ allowed: false, unavailable: true, retryAfterSeconds: 0 });
    expect((await POST(post({ name: "Ana" }))).status).toBe(503);
    expect(updateManyMock).not.toHaveBeenCalled();
  });

  it("is 401 when signed out", async () => {
    getCurrentUserMock.mockResolvedValue(null);
    expect((await POST(post({ name: "Ana" }))).status).toBe(401);
  });
});
