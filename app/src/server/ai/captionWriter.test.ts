import { afterEach, describe, expect, it, vi } from "vitest";

import { writeCaption, type WriteCaptionInput } from "./captionWriter";

const llm = {
  provider: "openai",
  providerLabel: "OpenAI",
  baseUrl: "https://llm.test/v1",
  apiKey: "k",
  textModel: "text-model",
  visionModel: "vision-model",
} as unknown as WriteCaptionInput["llm"];

const workspace = {
  companyWebsite: null,
  plan: "free",
  brandVoice: null,
} as unknown as WriteCaptionInput["workspace"];

function input(over: Partial<WriteCaptionInput> = {}): WriteCaptionInput {
  return {
    llm,
    workspace,
    media: { kind: "photo", imageUrl: "https://blob.test/a.jpg" },
    recentCaptions: [],
    avoidCaptions: [],
    hasOwnCaptions: false,
    ...over,
  };
}

function reply(content: string, init: { ok?: boolean; status?: number } = {}) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => (init.ok === false ? { error: { message: "bad key" } } : { choices: [{ message: { content } }] }),
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>) {
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("writeCaption", () => {
  it("sends a photo as one image_url after the text", async () => {
    const f = reply("Hello");
    const result = await writeCaption(input());
    const body = sentBody(f);
    expect(body.model).toBe("vision-model");
    expect(body.messages[1].content).toEqual([
      { type: "text", text: expect.stringContaining("for a photo") },
      { type: "image_url", image_url: { url: "https://blob.test/a.jpg" } },
    ]);
    expect(result).toMatchObject({ ok: true, caption: "Hello", model: "vision-model", modelKind: "vision" });
  });

  it("sends every photo of a set in order and asks for one caption that fits them all", async () => {
    const f = reply("Hello");
    const result = await writeCaption(input({ media: { kind: "photos", imageUrls: ["https://b/1.jpg", "https://b/2.jpg"] } }));
    const body = sentBody(f);
    expect(body.model).toBe("vision-model");
    const [text, ...images] = body.messages[1].content;
    expect(text.text).toContain("for a post with 2 photos");
    expect(text.text).toContain("one caption that fits them all");
    expect(images.map((part: { image_url: { url: string } }) => part.image_url.url)).toEqual(["https://b/1.jpg", "https://b/2.jpg"]);
    expect(result).toMatchObject({ ok: true, modelKind: "vision" });
  });

  it("sends a video's frames and says they are still frames", async () => {
    const f = reply("Hello");
    await writeCaption(input({ media: { kind: "video", frames: ["https://b/1.jpg", "https://b/2.jpg"] } }));
    const content = sentBody(f).messages[1].content;
    expect(content[0].text).toContain("The images are 2 still frames from the video, in order.");
    expect(content).toHaveLength(3);
    expect(content[1]).toEqual({ type: "image_url", image_url: { url: "https://b/1.jpg" } });
  });

  it("adds the brand voice and the no-website rule when the workspace has a website", async () => {
    const f = reply("Hello");
    await writeCaption(
      input({
        workspace: { ...workspace, companyWebsite: " https://shop.test " } as WriteCaptionInput["workspace"],
      }),
    );
    const system = sentBody(f).messages[0].content as string;
    expect(system).toContain("Brand website: https://shop.test");
    expect(system).toContain("Do NOT write the website address.");
  });

  it("cuts the caption to maxLength at a word end and strips hashtag signs", async () => {
    reply("#Sunny days are here again for everyone");
    const result = await writeCaption(input({ maxLength: 20 }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.caption.length).toBeLessThanOrEqual(20);
      expect(result.caption).not.toContain("#");
      expect(result.caption).toBe("Sunny days are here");
    }
  });

  it("answers provider_refused with the status for a 401", async () => {
    reply("", { ok: false, status: 401 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await writeCaption(input());
    expect(result).toMatchObject({ ok: false, reason: "provider_refused", status: 401, model: "vision-model" });
  });

  it("answers empty for a blank reply", async () => {
    reply("   ");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await writeCaption(input())).toMatchObject({ ok: false, reason: "empty" });
  });

  it("uses timeoutMs when given", async () => {
    reply("Hello");
    const spy = vi.spyOn(AbortSignal, "timeout");
    await writeCaption(input({ timeoutMs: 90_000 }));
    expect(spy).toHaveBeenCalledWith(90_000);
  });
});
