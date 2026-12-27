import { afterEach, describe, expect, it, vi } from "vitest";

import { NO_FILE_READABLE, PICK_MAX_CALLS, PICK_TIMEOUT_MS, buildPickMessages, parsePickAnswer, pickBestFiles } from "./pick";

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
    expect(parsePickAnswer(text, 3)).toEqual({ order: [2, 1], mayShowChild: [1], groups: new Map() });
  });

  it("reads JSON in a code fence after a sentence", () => {
    const text = 'Here is my ranking:\n```json\n{ "picks": [{ "image": 3, "mayShowChild": false }] }\n```';
    expect(parsePickAnswer(text, 3)).toEqual({ order: [3], mayShowChild: [], groups: new Map() });
  });

  it("drops a number outside the range", () => {
    const text = '{ "picks": [{ "image": 7, "mayShowChild": false }, { "image": 4, "mayShowChild": false }] }';
    expect(parsePickAnswer(text, 5)).toEqual({ order: [4], mayShowChild: [], groups: new Map() });
  });

  it("keeps a repeated image once", () => {
    const text = '{ "picks": [{ "image": 2, "mayShowChild": false }, { "image": 2, "mayShowChild": true }] }';
    expect(parsePickAnswer(text, 5)).toEqual({ order: [2], mayShowChild: [], groups: new Map() });
  });

  it("returns null without an object", () => {
    expect(parsePickAnswer("no picks", 5)).toBeNull();
  });

  it("reads an empty list as none kept, and returns null for only invalid picks", () => {
    expect(parsePickAnswer('{ "picks": [] }', 5)).toEqual({ order: [], mayShowChild: [], groups: new Map() });
    expect(parsePickAnswer('{ "picks": [{ "image": 9, "mayShowChild": false }] }', 5)).toBeNull();
  });
});

describe("parsePickAnswer: photos that belong together", () => {
  it("reads the group numbers, and a missing or bad one leaves the image alone", () => {
    const picks = [{ image: 1, group: 2 }, { image: 2, group: 2 }, { image: 3 }, { image: 4, group: "2" }, { image: 5, group: 1.5 }];
    expect(parsePickAnswer(JSON.stringify({ picks }), 5)?.groups).toEqual(new Map([[1, 2], [2, 2]]));
  });
});

describe("buildPickMessages", () => {
  it("labels each image in order with a low-detail image", () => {
    const messages = buildPickMessages([
      { id: "a", imageUrls: ["https://b/1.jpg"] },
      { id: "b", imageUrls: ["https://b/2.jpg"] },
      { id: "c", imageUrls: ["https://b/3.jpg"] },
    ]) as Array<{ role: string; content: unknown }>;
    expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
    const parts = messages[1].content as Array<{ type: string; text?: string; image_url?: { url: string; detail: string } }>;
    expect(parts[0].type).toBe("text");
    expect(parts.slice(1).map((p) => (p.type === "text" ? p.text : p.image_url?.url))).toEqual([
      "Image 1", "https://b/1.jpg", "Image 2", "https://b/2.jpg", "Image 3", "https://b/3.jpg",
    ]);
    expect(parts.filter((p) => p.type === "image_url").map((p) => p.image_url?.detail)).toEqual(["low", "low", "low"]);
  });

  // R18: the pick is the only child screen, so a video is shown by every
  // stored still under its one label, not by its first alone.
  it("shows a video by all its stills, in order, under its one label", () => {
    const messages = buildPickMessages([
      { id: "a", imageUrls: ["https://b/1.jpg"] },
      { id: "v", imageUrls: ["data:image/jpeg;base64,F1", "data:image/jpeg;base64,F2", "data:image/jpeg;base64,F3"] },
    ]) as Array<{ role: string; content: unknown }>;
    const parts = messages[1].content as Array<{ type: string; text?: string; image_url?: { url: string; detail: string } }>;
    expect(parts.slice(1).map((p) => (p.type === "text" ? p.text : p.image_url?.url))).toEqual([
      "Image 1",
      "https://b/1.jpg",
      "Image 2: a video, 3 stills from it in order",
      "data:image/jpeg;base64,F1",
      "data:image/jpeg;base64,F2",
      "data:image/jpeg;base64,F3",
    ]);
    expect(parts.filter((p) => p.type === "image_url").every((p) => p.image_url?.detail === "low")).toBe(true);
  });

  it("tells the model a video's stills belong together and any still showing a child flags the video", () => {
    const [system] = buildPickMessages([{ id: "a", imageUrls: ["https://b/1.jpg"] }]) as Array<{ content: string }>;
    expect(system.content).toContain("the stills of one video belong together and count as one image");
    expect(system.content).toContain('set "mayShowChild" to true when a person who may be under 18 is visible in it');
    expect(system.content).toContain("in any of a video's stills");
  });
});

describe("pickBestFiles", () => {
  const candidates = [
    { id: "a", imageUrls: ["https://b/1.jpg"] },
    { id: "b", imageUrls: ["https://b/2.jpg"] },
    { id: "c", imageUrls: ["https://b/3.jpg"] },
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
    expect(result).toEqual({ orderedIds: ["c", "a"], mayShowChildIds: ["c"], shoots: new Map(), unreadableIds: [] });
    expect(PICK_TIMEOUT_MS).toBe(90_000);
    expect(timeout).toHaveBeenCalledWith(90_000);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.model).toBe("vision-model");
    expect(fetchMock.mock.calls[0][0]).toBe("https://llm.test/v1/chat/completions");
  });

  it("flags a video whose third still is the one that may show a child", async () => {
    const CHILD = "data:image/jpeg;base64,CHILD";
    // A fake model: it flags the label whose stills include the child still.
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      const parts = JSON.parse(init.body).messages[1].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
      let label = 0;
      const flagged = new Set<number>();
      for (const part of parts.slice(1)) {
        if (part.type === "text") label = Number(/^Image (\d+)/.exec(part.text ?? "")?.[1]);
        else if (part.image_url?.url === CHILD) flagged.add(label);
      }
      const picks = [1, 2].map((image) => ({ image, mayShowChild: flagged.has(image) }));
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ picks }) } }] }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await pickBestFiles(llm, [
      { id: "a", imageUrls: ["https://b/1.jpg"] },
      { id: "v", imageUrls: ["data:image/jpeg;base64,BEACH", "data:image/jpeg;base64,WAVE", CHILD] },
    ]);

    expect(result).toEqual({ orderedIds: ["a", "v"], mayShowChildIds: ["v"], shoots: new Map(), unreadableIds: [] });
  });

  it("says which files are one shoot, and leaves room for 30 picks in the answer", async () => {
    const fetchMock = reply('{ "picks": [{ "image": 3, "group": 1 }, { "image": 1, "group": 1 }, { "image": 2, "group": 7 }] }');
    const { shoots } = await pickBestFiles(llm, candidates);
    expect(shoots.get("a")).toBe(shoots.get("c"));
    expect(shoots.get("b")).not.toBe(shoots.get("a"));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.messages[0].content).toContain('"group"');
    expect(body.max_tokens ?? body.max_completion_tokens).toBeGreaterThanOrEqual(1_000);
  });

  it("files ranked in two calls are never one shoot: each call numbers its own", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 400, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{ "picks": [{ "image": 1, "group": 1 }] }' } }] }) };
    }));
    const { shoots } = await pickBestFiles(llm, candidates.slice(0, 2));
    expect([...shoots.keys()].sort()).toEqual(["a", "b"]);
    expect(shoots.get("a")).not.toBe(shoots.get("b"));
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

// Red team 2026-12-24: the provider refuses the whole call for one picture it
// can't read, so one damaged file stopped a workspace's auto-fill for weeks.
describe("pickBestFiles: a picture the provider refuses", () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `f${i}`, imageUrls: [`https://b/${i}.jpg`] }));

  /** Answers 400 when a shown picture is in `bad`, else ranks the pictures as shown. */
  function provider(bad: string[], status = 400) {
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      const urls = [...init.body.matchAll(/https:\/\/b\/(\d+)\.jpg/g)].map((match) => `f${match[1]}`);
      if (urls.some((id) => bad.includes(id))) return new Response("{}", { status });
      const picks = urls.map((id, i) => ({ image: i + 1, mayShowChild: id === "f1" }));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ picks }) } }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("ranks the others, keeps their child marks, and leaves the refused one out", async () => {
    provider(["f5"]);
    const picked = await pickBestFiles(llm, files(8));
    expect([...picked.orderedIds].sort()).toEqual(["f0", "f1", "f2", "f3", "f4", "f6", "f7"]);
    expect(picked.mayShowChildIds).toEqual(["f1"]);
  });

  it("finds one among 30 files within the call limit", async () => {
    const fetchMock = provider(["f29"]);
    expect((await pickBestFiles(llm, files(30))).orderedIds).toHaveLength(29);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(PICK_MAX_CALLS);
  });

  it("stops at the call limit when many are refused, and still ranks what it could read", async () => {
    const fetchMock = provider(files(30).map((f) => f.id).filter((_, i) => i >= 8 && i % 2 === 0));
    const picked = await pickBestFiles(llm, files(30));
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(PICK_MAX_CALLS);
    expect(picked.orderedIds.length).toBeGreaterThan(0);
  });

  // The AI is told to leave out blurry files, so a small group may keep none.
  it("goes on when one group keeps no file, and throws when no group keeps any", async () => {
    const answer = (keep: (id: string) => boolean) =>
      vi.fn(async (_url: string, init: { body: string }) => {
        const ids = [...init.body.matchAll(/https:\/\/b\/(\d+)\.jpg/g)].map((match) => `f${match[1]}`);
        if (ids.includes("f3")) return new Response("{}", { status: 400 });
        const picks = ids.flatMap((id, i) => (keep(id) ? [{ image: i + 1, mayShowChild: false }] : []));
        return Response.json({ choices: [{ message: { content: JSON.stringify({ picks }) } }] });
      });
    vi.stubGlobal("fetch", answer((id) => id !== "f2"));
    expect((await pickBestFiles(llm, files(4))).orderedIds).toEqual(["f0", "f1"]);
    vi.stubGlobal("fetch", answer(() => false));
    await expect(pickBestFiles(llm, files(4))).rejects.toThrow("kept none");
  });

  it("keeps what it ranked when a later group fails another way", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response("{}", { status: 400 });
      if (calls === 2) return Response.json({ choices: [{ message: { content: '{"picks":[{"image":1,"mayShowChild":true}]}' } }] });
      throw new Error("timeout");
    }));
    await expect(pickBestFiles(llm, files(4))).resolves.toEqual({ orderedIds: ["f0"], mayShowChildIds: ["f0"], shoots: new Map(), unreadableIds: [] });
  });

  it("throws when every file is refused, and calls once for any other status", async () => {
    provider(["f0", "f1"]);
    await expect(pickBestFiles(llm, files(2))).rejects.toThrow("status 400");
    // Review 2026-12-25: said in the message, which is all that reaches the run's failure handler.
    await expect(pickBestFiles(llm, files(2))).rejects.toThrow(NO_FILE_READABLE);
    // Also when the calls ran out before each file was tried on its own.
    provider(files(30).map((f) => f.id));
    await expect(pickBestFiles(llm, files(30))).rejects.toThrow(NO_FILE_READABLE);
    await expect(pickBestFiles(llm, files(8), async () => false)).rejects.toThrow(NO_FILE_READABLE);
    const down = provider(["f0"], 500);
    await expect(pickBestFiles(llm, files(8))).rejects.toThrow("status 500");
    expect(down).toHaveBeenCalledTimes(1);
  });

  // Red team follow-up 2026-12-24: the refused file came back on every run.
  it("names a file refused twice on its own while others were ranked", async () => {
    const fetchMock = provider(["f5"]);
    expect((await pickBestFiles(llm, files(8))).unreadableIds).toEqual(["f5"]);
    const alone = fetchMock.mock.calls.filter(([, init]) => {
      const shown = [...init.body.matchAll(/https:\/\/b\/(\d+)\.jpg/g)].map((match) => match[1]);
      return shown.length === 1 && shown[0] === "5";
    });
    expect(alone).toHaveLength(2);
  });

  // A 400 also comes when the provider couldn't download a good file just then.
  it("ranks a file whose second try alone works, and does not name it", async () => {
    let refusals = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      const ids = [...init.body.matchAll(/https:\/\/b\/(\d+)\.jpg/g)].map((match) => `f${match[1]}`);
      if (ids.includes("f1") && (refusals += 1) <= 2) return new Response("{}", { status: 400 });
      const picks = ids.map((_, i) => ({ image: i + 1, mayShowChild: false }));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ picks }) } }] });
    }));
    const picked = await pickBestFiles(llm, files(2));
    expect([...picked.orderedIds].sort()).toEqual(["f0", "f1"]);
    expect(picked.unreadableIds).toEqual([]);
  });

  it("asks before every call after the first, and keeps what is ranked once the answer is no", async () => {
    const fetchMock = provider(["f3"]);
    const all = vi.fn(async () => true);
    await pickBestFiles(llm, files(4), all);
    expect(all).toHaveBeenCalledTimes(fetchMock.mock.calls.length - 1);

    const limited = provider(["f3"]);
    let left = 1;
    const picked = await pickBestFiles(llm, files(4), async () => (left -= 1) >= 0);
    expect(limited).toHaveBeenCalledTimes(2);
    expect(picked).toEqual({ orderedIds: ["f0", "f1"], mayShowChildIds: ["f1"], shoots: new Map(), unreadableIds: [] });
  });

  // The search used every call before the second tries, so nothing was marked
  // and each run searched again.
  it.each([[[4, 14, 24]], [[9, 19, 29]], [[0, 15, 29]]])("30 files, bad ones %j: names those it found within the limit and ranks the rest it reached", async (bad) => {
    const names = bad.map((n) => `f${n}`);
    const fetchMock = provider(names);
    const picked = await pickBestFiles(llm, files(30));
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(PICK_MAX_CALLS);
    expect(picked.unreadableIds.length).toBeGreaterThanOrEqual(2);
    expect(names).toEqual(expect.arrayContaining(picked.unreadableIds));
    expect(picked.orderedIds.length).toBeGreaterThanOrEqual(20);
    for (const name of names) expect(picked.orderedIds).not.toContain(name);
  });

  it("stops searching while there is time left for the second tries", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    try {
      const fetchMock = provider(["f0", "f2"]);
      const real = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) => {
        vi.setSystemTime(Date.now() + 12_000);
        return real(url, init);
      });
      const picked = await pickBestFiles(llm, files(8));
      expect(picked.unreadableIds).toEqual(["f0"]);
      expect(Date.now()).toBeLessThanOrEqual(PICK_TIMEOUT_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  // Calls kept for second tries are no use while nothing is ranked.
  it("with a low limit and the newest files bad, still searches on until something is ranked", async () => {
    const fetchMock = provider(["f0", "f1", "f2"]);
    const picked = await pickBestFiles(llm, files(30), undefined, 13);
    expect(picked.orderedIds.length).toBeGreaterThan(0);
    expect(picked.unreadableIds.length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(13);
  });

  // Unreadable files often come together, as one phone's newest uploads. Going
  // into the newest half first then ranked none, and the run failed.
  it.each([
    [11, 24],
    [5, 13],
    [1, 5],
  ])("the %i newest of 30 files bad, %i calls: ranks a week of posts and names one", async (count, limit) => {
    const bad = files(count).map((file) => file.id);
    const fetchMock = provider(bad);
    const picked = await pickBestFiles(llm, files(30), undefined, limit);
    expect(picked.orderedIds.length).toBeGreaterThanOrEqual(15);
    expect(bad).toEqual(expect.arrayContaining(picked.unreadableIds));
    if (limit > 5) expect(picked.unreadableIds.length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(limit);
  });

  // The calls past `maxCalls` are the captions', and with nothing ranked there is nothing to caption.
  it("goes past maxCalls, up to maxCallsToRank, only while nothing is ranked", async () => {
    const quarters = provider(["f0", "f8", "f15"]);
    expect((await pickBestFiles(llm, files(30), undefined, 5, 8)).orderedIds.length).toBeGreaterThan(0);
    expect(quarters.mock.calls.length).toBe(7);
    const held = provider(["f0", "f8", "f15"]);
    await expect(pickBestFiles(llm, files(30), undefined, 5, 5)).rejects.toThrow("status 400");
    expect(held).toHaveBeenCalledTimes(5);
  });
});
