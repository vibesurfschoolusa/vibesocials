import type { MediaItem, SocialConnection, User } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishErrorMessage } from "@/lib/publishFailureText";
import { youtubeCountHint } from "@/lib/youtubeDescription";

import type { PublishContext } from "./types";
import { buildYouTubeVideoResource, computeYouTubeTitle, youtubeClient } from "./youtubeClient";

vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { update: vi.fn() } } }));
vi.mock("./connectionRefresh", () => ({
  refreshConnectionToken: (snapshot: unknown, refresh: (current: unknown) => Promise<unknown>) => refresh(snapshot),
}));

function ctx(overrides: Partial<PublishContext> = {}): PublishContext {
  return {
    user: { id: "user-1" } as unknown as User,
    socialConnection: {
      id: "conn-yt",
      platform: "youtube",
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresAt: null,
    } as unknown as SocialConnection,
    get mediaItems() {
      return [this.mediaItem];
    },
    mediaItem: {
      mimeType: "video/mp4",
      storageLocation: "https://blob.example.com/v.mp4",
      sizeBytes: 4,
      originalFilename: "v.mp4",
      baseCaption: "title",
      metadata: null,
    } as unknown as MediaItem,
    caption: "hello",
    ...overrides,
  };
}

const graphemes = (text: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((s) => s.segment);

// R88-P item 8: a title of emoji fits every way of counting YouTube may use.
describe("the YouTube title with emoji", () => {
  const title = (baseCaption: string) => computeYouTubeTitle({ baseCaption, caption: baseCaption, mediaItem: { baseCaption: "" } });

  it("a first line of emoji fits 100 UTF-16 units", () => {
    const fitted = title(`${"🏄‍♂️".repeat(40)} surf`);
    expect(fitted.length).toBeLessThanOrEqual(100);
  });

  it("never splits a grapheme while it fits 100 units", () => {
    const fitted = title("🏄‍♂️".repeat(120));
    expect(fitted.length).toBeLessThanOrEqual(100);
    const kept = graphemes(fitted).filter((g) => g !== "…");
    expect(kept.length).toBeGreaterThan(0);
    for (const grapheme of kept) expect(grapheme).toBe("🏄‍♂️");
  });

  it("a title within 100 units is kept whole", () => {
    expect(title("Great waves 🌊 today")).toBe("Great waves 🌊 today");
  });

  it("whole sentences that fit 100 units are kept", () => {
    const first = `${"🌊".repeat(20)} big day.`; // 49 units
    const second = `${"🌊".repeat(40)} More waves.`; // 92 units
    expect(title(`${first} ${second}`)).toBe(first);
  });
});

describe("'<' and '>' never reach YouTube", () => {
  it("neither the title nor the description carries them", () => {
    const { metadata } = buildYouTubeVideoResource(ctx({ baseCaption: "Surf <3 > all", caption: "Surf <3 > all\n\n<b>" }));
    expect(metadata.snippet.title).not.toMatch(/[<>]/);
    expect(metadata.snippet.description).not.toMatch(/[<>]/);
  });
});

describe("the description hint is true", () => {
  it("says Vibe Socials counts so, to stay inside YouTube's limit", () => {
    expect(youtubeCountHint("Café")).toBe(
      "To stay inside YouTube's limit, Vibe Socials counts accented letters, curly quotes and emoji as 2 or more.",
    );
  });
});

describe("a 400 from YouTube names the field and the rule", () => {
  const INSERT = "googleapis.com/upload/youtube/v3/videos";
  const refused = (reason: string) =>
    new Response(JSON.stringify({ error: { code: 400, message: "m", errors: [{ domain: "youtube.video", reason }] } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function failureFor(reason: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input) => {
        const url = String(input);
        if (url.includes("blob.example.com")) return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4])));
        if (url.includes(INSERT)) return Promise.resolve(refused(reason));
        throw new Error(`Unexpected fetch in test: ${url}`);
      }),
    );
    return youtubeClient.publishVideo(ctx()).then(
      () => null,
      (error: unknown) => error as Error & { code?: string; status?: number },
    );
  }

  it("invalidTitle", async () => {
    const error = await failureFor("invalidTitle");
    expect(error).toMatchObject({ code: "YOUTUBE_UPLOAD_FAILED", status: 400 });
    expect(publishErrorMessage("youtube", error!)).toBe(
      "YouTube refused the video's title, so nothing was posted. YouTube takes a title of 1 to 100 characters with no < or >, and Vibe Socials makes it from the start of the caption. Change the caption, then post the video again.",
    );
  });

  it("invalidDescription", async () => {
    const error = await failureFor("invalidDescription");
    expect(publishErrorMessage("youtube", error!)).toBe(
      "YouTube refused the video's description, so nothing was posted. YouTube takes a description of up to 5,000 bytes with no < or >, and Vibe Socials makes it from the caption. Change the caption, then post the video again.",
    );
  });

  it("invalidTags", async () => {
    const error = await failureFor("invalidTags");
    expect(publishErrorMessage("youtube", error!)).toBe(
      "YouTube refused the video's tags, so nothing was posted. YouTube takes up to 500 characters of tags, and Vibe Socials makes them from the caption's hashtags. Use fewer hashtags, then post the video again.",
    );
  });

  it("any other 400 keeps the rules sentence", async () => {
    const error = await failureFor("badRequest");
    expect(publishErrorMessage("youtube", error!)).toBe(
      "YouTube did not accept the post. Try again; if it fails again, check the post meets YouTube's rules.",
    );
  });
});
