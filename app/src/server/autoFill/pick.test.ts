import { afterEach, describe, expect, it, vi } from "vitest";

import { PICK_TIMEOUT_MS, buildPickMessages, parsePickAnswer, pickBestFiles } from "./pick";

const llm = {
  provider: "openai",
  providerLabel: "OpenAI",
  baseUrl: "https://llm.test/v1",
  apiKey: "k",
  textModel: "text-model",
  visionModel: "vision-model",
} as unknown as Parameters<typeof pickBestFiles>[0];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parsePickAnswer", () => {
  it("reads plain JSON", () => {
    const text = JSON.stringify({ picks: [{ image: 2, mayShowChild: false }, { image: 1, mayShowChild: true }] });
    expect(parsePickAnswer(text, 3)).toEqual({ order: [2, 1], mayShowChild: [1] });
  });

  it("reads JSON in a code fence after a sentence", () => {
    const text = 'Here is my ranking:\n```json\n{ "picks": [{ "image": 3, "mayShowChild": false }] }\n```';
    expect(parsePickAnswer(text, 3)).toEqual({ order: [3], mayShowChild: [] });
  });

  it("drops a number outside the range", () => {
    const text = '{ "picks": [{ "image": 7, "mayShowChild": false }, { "image": 4, "mayShowChild": false }] }';
    expect(parsePickAnswer(text, 5)).toEqual({ order: [4], mayShowChild: [] });
  });

  it("keeps a repeated image once", () => {
    const text = '{ "picks": [{ "image": 2, "mayShowChild": false }, { "image": 2, "mayShowChild": true }] }';
    expect(parsePickAnswer(text, 5)).toEqual({ order: [2], mayShowChild: [] });
  });

  it("returns null without an object", () => {
    expect(parsePickAnswer("no picks", 5)).toBeNull();
  });

  it("returns null for an empty list or only invalid picks", () => {
    expect(parsePickAnswer('{ "picks": [] }', 5)).toBeNull();
    expect(parsePickAnswer('{ "picks": [{ "image": 9, "mayShowChild": false }] }', 5)).toBeNull();
  });
});

describe("buildPickMessages", () => {
  it("labels each image in order with a low-detail image", () => {
    const messages = buildPickMessages([
      { id: "a", imageUrl: "https://b/1.jpg" },
      { id: "b", imageUrl: "https://b/2.jpg" },
      { id: "c", imageUrl: "https://b/3.jpg" },
    ]) as Array<{ role: string; content: unknown }>;
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    const parts = messages[1].content as Array<{ type: string; text?: string; image_url?: { url: string; detail: string } }>;
    expect(parts[0].type).toBe("text");
    expect(parts.slice(1).map((p) => (p.type === "text" ? p.text : p.image_url?.url))).toEqual([
      "Image 1", "https://b/1.jpg", "Image 2", "https://b/2.jpg", "Image 3", "https://b/3.jpg",
    ]);
    expect(parts.filter((p) => p.type === "image_url").map((p) => p.image_url?.detail)).toEqual(["low", "low", "low"]);
  });
});

describe("pickBestFiles", () => {
  const candidates = [
    { id: "a", imageUrl: "https://b/1.jpg" },
    { id: "b", imageUrl: "https://b/2.jpg" },
    { id: "c", imageUrl: "https://b/3.jpg" },
  ];

  function reply(content: string, init: { ok?: boolean; status?: number } = {}) {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: init.ok ?? true,
      status: init.status ?? 200,
      json: async () => (init.ok === false ? { error: {} } : { choices: [{ message: { content } }] }),
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("maps numbers back to ids in order and uses a 90 second timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchMock = reply('{ "picks": [{ "image": 3, "mayShowChild": true }, { "image": 1, "mayShowChild": false }] }');
    const result = await pickBestFiles(llm, candidates);
    expect(result).toEqual({ orderedIds: ["c", "a"], mayShowChildIds: ["c"] });
    expect(PICK_TIMEOUT_MS).toBe(90_000);
    expect(timeout).toHaveBeenCalledWith(90_000);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.model).toBe("vision-model");
    expect(fetchMock.mock.calls[0][0]).toBe("https://llm.test/v1/chat/completions");
  });

  it("throws on a provider error", async () => {
    reply("", { ok: false, status: 500 });
    await expect(pickBestFiles(llm, candidates)).rejects.toThrow();
  });

  it("throws when the answer cannot be read", async () => {
    reply("sorry, no");
    await expect(pickBestFiles(llm, candidates)).rejects.toThrow();
  });
});
