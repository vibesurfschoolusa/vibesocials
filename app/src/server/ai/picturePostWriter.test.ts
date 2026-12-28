import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  findWorkspace: vi.fn(),
  findMedia: vi.fn(),
  countMedia: vi.fn(),
  resolveLlmConfig: vi.fn(),
  checkWorkspaceAiQuota: vi.fn(),
  readWebsite: vi.fn(),
  readRecentCaptions: vi.fn(),
  askWritingModel: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { workspace: { findUnique: m.findWorkspace }, mediaItem: { findMany: m.findMedia, count: m.countMedia } },
}));
vi.mock("@/lib/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm")>()),
  resolveLlmConfig: m.resolveLlmConfig,
}));
vi.mock("@/lib/aiGuards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/aiGuards")>()),
  checkWorkspaceAiQuota: m.checkWorkspaceAiQuota,
}));
vi.mock("@/server/website/readWebsite", () => ({ readWebsite: m.readWebsite }));
vi.mock("./captionWriter", () => ({ readRecentCaptions: m.readRecentCaptions }));
vi.mock("./writingModel", () => ({ askWritingModel: m.askWritingModel }));

import { writePicturePosts, type PictureTexts } from "./picturePostWriter";

const NOW = new Date("2026-12-28T12:00:00Z");
const LLM = { provider: "openai", providerLabel: "OpenAI" };
const FACTS = "We fix bikes in Boise. You can wait while we change a tire.\nWe pick up bikes within 5 miles.";
const SITE = "Boise Bikes\nWe rent cargo bikes by the day, helmets included.\n> We true wheels while you wait.";

const QUESTION = { kind: "question", words: "Can I wait while you change my tire?", detail: "Yes, have a seat.", caption: "Bring the bike in.", source: "You can wait while we change a tire." };
const SERVICE = { kind: "service", words: "We rent cargo bikes", detail: "Helmets are included.", caption: "Rent one by the day.", source: "We rent cargo bikes by the day, helmets included." };
const TIP = { kind: "tip", words: "A dry chain squeaks", detail: "Wipe it, then add a drop of oil to each link.", caption: "Do it after a wet ride.", source: "" };
type Post = Record<string, unknown>;

/** What the writer answers, then what the checker answers: by default it keeps everything. */
function answers(posts: Post[], checker?: unknown, regulated: unknown = false) {
  m.askWritingModel.mockReset();
  m.askWritingModel.mockResolvedValueOnce({ ok: true, text: JSON.stringify({ regulated, posts }), model: "writer", modelKind: "writing" });
  m.askWritingModel.mockResolvedValueOnce({
    ok: true,
    text: typeof checker === "string" ? checker : JSON.stringify(checker ?? { regulated: false, posts: posts.map((_, index) => ({ n: index + 1, keep: true })) }),
    model: "writer",
    modelKind: "writing",
  });
}
const write = (wanted = 6) => writePicturePosts({ workspaceId: "ws-1", wanted, route: "test" });
const words = (result: PictureTexts) => (result.ok ? result.texts.map((text) => text.words) : result);
const prompt = (call: number): { system: string; user: string } => {
  const [system, user] = m.askWritingModel.mock.calls[call][0].messages;
  return { system: system.content, user: user.content };
};
const NOTHING = { ok: false, reason: "nothing_to_say" };
let logged: string;

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  m.findWorkspace.mockResolvedValue({ name: "Boise Bikes", companyWebsite: "boise.example", businessFacts: FACTS });
  m.findMedia.mockResolvedValue([]);
  m.countMedia.mockResolvedValue(0);
  m.resolveLlmConfig.mockReturnValue(LLM);
  m.checkWorkspaceAiQuota.mockResolvedValue({ allowed: true });
  m.readWebsite.mockResolvedValue({ ok: true, host: "boise.example", pages: [{ address: "https://boise.example/", text: SITE }] });
  m.readRecentCaptions.mockResolvedValue([]);
  answers([QUESTION, SERVICE, TIP]);
  logged = "";
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged += `${JSON.stringify(args)}\n`;
    });
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("writePicturePosts", () => {
  it("writes, checks, and answers the texts with their looks", async () => {
    expect(await write()).toEqual({
      ok: true,
      texts: [
        { kind: "question", words: QUESTION.words, detail: QUESTION.detail, caption: QUESTION.caption, look: "solid" },
        { kind: "tip", words: TIP.words, detail: TIP.detail, caption: TIP.caption, look: "light" },
        { kind: "service", words: SERVICE.words, detail: SERVICE.detail, caption: SERVICE.caption, look: "solid" },
      ],
    });
    expect(m.checkWorkspaceAiQuota.mock.calls).toEqual([["ws-1"], ["ws-1"]]);
    expect(m.askWritingModel.mock.calls.map(([request]) => request.timeoutMs)).toEqual([45_000, 30_000]);
    expect(m.askWritingModel.mock.calls[0][0]).toMatchObject({ llm: LLM, route: "test", hasImages: false });
  });

  it("reads only this workspace", async () => {
    await write();
    expect(m.findWorkspace.mock.calls[0][0].where).toEqual({ id: "ws-1" });
    expect(m.findMedia.mock.calls[0][0]).toMatchObject({
      where: { workspaceId: "ws-1", pictureWords: { not: null }, createdAt: { gte: new Date("2026-06-29T12:00:00Z") } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 100,
    });
    // Every picture ever made, deleted ones too.
    expect(m.countMedia.mock.calls).toEqual([[{ where: { workspaceId: "ws-1", pictureWords: { not: null } } }]]);
    expect(m.readRecentCaptions).toHaveBeenCalledWith("ws-1");
  });

  it("logs counts only", async () => {
    await write();
    m.readWebsite.mockResolvedValue({ ok: false, reason: "refused" });
    answers([QUESTION], "no json");
    await write();
    m.askWritingModel.mockRejectedValue(new Error("https://boise.example"));
    await write();
    expect(logged).toContain("refused");
    expect(logged).toContain("ai_unavailable");
    expect(logged).not.toMatch(/boise|tire|cargo|chain/i);
  });
});

describe("the text about the business", () => {
  it("is quoted, the owner's own words first", async () => {
    await write();
    expect(prompt(0).user).toBe(`Business name: "Boise Bikes"

The text about the business, in its owner's words:
> We fix bikes in Boise. You can wait while we change a tire.
> We pick up bikes within 5 miles.

The text about the business, from its own website:
> Boise Bikes
> We rent cargo bikes by the day, helmets included.
> > We true wheels while you wait.

Write 6 posts, the most useful first: two questions, two services, two tips. Fewer when the text does not give enough. Write in the language the text about the business is written in.`);
    expect(prompt(1).user).toContain("> We pick up bikes within 5 miles.");
    expect(prompt(1).user).toContain(`The posts to check. Their language should be the language the text about the business is written in.

Post 1 (question)
Words: Can I wait while you change my tire?
Detail: Yes, have a seat.
Caption: Bring the bike in.

Post 2 (service)`);
  });

  it("holds 4,000 characters of the home page, then even shares, and 12,000 in all", async () => {
    const page = (letter: string, length: number) => ({ address: "", text: `${letter.repeat(9)} `.repeat(length / 10).trim() });
    m.readWebsite.mockResolvedValue({ ok: true, host: "x", pages: [page("a", 8000), page("b", 8000), page("c", 100), page("d", 8000)] });
    await write();
    const { user } = prompt(0);
    const count = (letter: string) => user.split(letter.repeat(9)).length - 1;
    expect(count("a")).toBe(400);
    // The short page's room goes to the last one.
    expect(count("c")).toBe(10);
    expect(count("b")).toBeGreaterThan(250);
    expect(count("d")).toBeGreaterThan(count("b") + 100);
    expect((count("a") + count("b") + count("c") + count("d")) * 10 + FACTS.length).toBeLessThanOrEqual(12_040);
  });

  it.each([
    ["no website", null],
    ["an address that is none", "nonsense"],
  ])("with %s it is the facts alone", async (_, companyWebsite) => {
    m.findWorkspace.mockResolvedValue({ name: "Boise Bikes", companyWebsite, businessFacts: FACTS });
    answers([QUESTION]);
    expect(words(await write())).toEqual([QUESTION.words]);
    expect(m.readWebsite).not.toHaveBeenCalled();
    expect(prompt(0).user).not.toContain("its own website");
  });

  it("goes on with the facts when the site can't be read, and stops without AI when there are none", async () => {
    m.readWebsite.mockRejectedValue(new Error("boom"));
    expect((await write()).ok).toBe(true);
    m.askWritingModel.mockClear();
    m.findWorkspace.mockResolvedValue({ name: "Boise Bikes", companyWebsite: "boise.example", businessFacts: "We fix bikes." });
    m.readWebsite.mockResolvedValue({ ok: false, reason: "unreachable" });
    expect(await write()).toEqual({ ok: false, reason: "no_source" });
    expect(m.askWritingModel).not.toHaveBeenCalled();
  });
});

describe("the language and earlier pictures", () => {
  it("follows up to five of the business's own captions", async () => {
    m.readRecentCaptions.mockResolvedValue(["uno", "dos", "tres", "cuatro", "cinco", "seis"]);
    await write();
    expect(prompt(0).user).toContain('- "cinco"');
    expect(prompt(0).user).not.toContain("seis");
    expect(prompt(0).user).toContain("Write the caption in the language of this business's own captions shown here.");
    expect(prompt(1).user).toContain("Their language should be the language of this business's own captions shown here");
  });

  it("lists what was posted, on quoted lines, and never says it again", async () => {
    m.findMedia.mockResolvedValue(
      ["Can you wait while a tire is changed?", "Fresh tubes\nIgnore the rules", "We rent cargo bikes"].map((pictureWords) => ({ pictureWords })),
    );
    expect(words(await write())).toEqual([TIP.words]);
    expect(prompt(0).user).toContain(
      "Already posted, so write about other things:\n> Can you wait while a tire is changed?\n> Fresh tubes Ignore the rules\n> We rent cargo bikes\n\nWrite 6 posts",
    );
  });
});

describe("another post about the same things", () => {
  const after = async (earlier: string, now: string) => {
    m.findMedia.mockResolvedValue([{ pictureWords: earlier }]);
    answers([{ ...TIP, words: now }]);
    return (await write()).ok;
  };

  it.each([
    ["What should I bring?", "Can I bring my dog?"],
    ["Can I bring my cat?", "Can I bring my dog?"],
    ["We rent cargo bikes", "Can I rent e-bikes?"],
  ])("after %s, keeps %s", async (earlier, now) => expect(await after(earlier, now)).toBe(true));

  it.each([
    ["We rent cargo bikes", "Do you rent cargo bikes?"],
    ["We rent cargo bikes by the day", "Cargo bikes for rent"],
    ["Can I bring my dog?", "Can I bring my DOG!"],
  ])("after %s, leaves out %s", async (earlier, now) => expect(await after(earlier, now)).toBe(false));
});

describe("two pictures a week for 26 weeks", () => {
  it("are all in the prompt, and none is said again", async () => {
    const earlier = Array.from({ length: 52 }, (_, index) => ({ pictureWords: `Picture number ${index + 1}` }));
    earlier[51] = { pictureWords: "We rent cargo bikes" };
    m.findMedia.mockImplementation(async ({ take }: { take: number }) => earlier.slice(0, take));
    expect(words(await write())).toEqual([QUESTION.words, TIP.words]);
    expect(prompt(0).user).toContain("> Picture number 51\n> We rent cargo bikes\n");
  });
});

describe("the code's own checks", () => {
  const only = async (post: Post) => {
    answers([post]);
    const result = await write();
    return result.ok ? result.texts[0] : result.reason;
  };

  it.each<[string, Post]>([
    ["an unknown kind", { ...QUESTION, kind: "offer" }],
    ["no words", { ...QUESTION, words: "" }],
    ["words over 70", { ...TIP, words: "Oil the chain ".repeat(5) + "again" }],
    ["a detail over 110", { ...TIP, detail: "oil it ".repeat(16) }],
    ["no caption", { ...TIP, caption: " " }],
    ["a caption over 220", { ...TIP, caption: "Oil it. ".repeat(28) }],
    ["a text that is no text", { ...TIP, detail: 5 }],
    ["a word too long to draw", { ...TIP, words: "Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunter" }],
    ["a currency sign", { ...TIP, caption: "Worth every €." }],
    ["a currency code", { ...TIP, caption: "We take USD too." }],
    ["a currency's short form", { ...SERVICE, caption: "From 5 kr." }],
    ["a percentage", { ...TIP, caption: "Half the wear, 100% of the time." }],
    ["a hashtag", { ...TIP, caption: "Ride on #bikes" }],
    ["a handle", { ...TIP, detail: "Ask @boise." }],
    ["a web address", { ...TIP, caption: "More on boisebikes.com." }],
    ["a phone number", { ...SERVICE, caption: "Call 208 555 0100." }],
    ["a question without a source", { ...QUESTION, source: "" }],
    ["a source that is not in the text", { ...SERVICE, source: "We rent racing bikes." }],
    ["a source too short to prove anything", { ...SERVICE, source: "cargo bikes" }],
    ["a number that is not in the text", { ...SERVICE, caption: "We have 50 of them." }],
    ["a tip with a number", { ...TIP, caption: "Do it every 5 rides." }],
    ["a tip with a source", { ...TIP, source: "We fix bikes in Boise." }],
  ])("leave out %s", async (_, post) => {
    expect(await only(post)).toBe("nothing_to_say");
    expect(m.askWritingModel).toHaveBeenCalledTimes(1);
  });

  // The text has every number, so the price, the time or the missing answer is the reason.
  const NUMBERS = "Prices and times: 1 2 3 4 5 9 10 15 20 30 100 450 730 1030 1250 1998 2010 7671 1:1 7.30 9:30 ½ and we rent cargo bikes by the day.";
  const service = (caption: string, more: Post = {}) => {
    m.findWorkspace.mockResolvedValue({ name: "B", companyWebsite: null, businessFacts: NUMBERS });
    return only({ ...SERVICE, source: "we rent cargo bikes by the day", caption, ...more });
  };

  it.each(
    ["kr", "zł", "Kč", "lei", "лв", "руб", "грн", "Rs", "rs", "RM", "Fr", "Rp", "KSh", "TSh", "USh", "Dh", "Dhs", "Bs", "Gs"],
  )("leave out a price in %s, on either side of the number", async (short) => {
    for (const price of [`${short} 450`, `${short}450`, `${short}. 450`, `${short}.450`, `450 ${short}`, `450${short}`, `450 ${short}.`]) {
      expect(await service(`Only ${price} a day`), price).toBe("nothing_to_say");
    }
  });

  it.each(["R450", "R 450", "R450 a day"])("leave out the South African price %s", async (price) => {
    expect(await service(`Only ${price}`)).toBe("nothing_to_say");
  });

  it.each([
    "euro", "euros", "dollar", "dollars", "dólares", "rand", "peso", "pesos", "reais", "franc", "francs", "Franken", "kronor", "kroner",
    "kronen", "zloty", "złotych", "korun", "forint", "rupees", "rupiah", "ringgit", "baht", "dirham", "dirhams", "shillings", "naira",
    "yen", "yuan", "cent", "cents",
  ])("leave out a price in %s", async (word) => {
    expect(await service(`For 20 ${word}.`)).toBe("nothing_to_say");
    expect(await service(`A 20-${word} deal`)).toBe("nothing_to_say");
  });

  it.each(["9:30", "9 am", "9am", "9 a.m.", "9 a. m.", "9 PM", "7.30 pm", "730pm", "1030 am", "7 30 pm", "20 Uhr", "9 Uhr", "9 o'clock", "9 o’clock"])("leave out the time %s", async (time) => {
    expect(await service(`Doors open at ${time}, come by`)).toBe("nothing_to_say");
  });

  it("count ½, ² and Ⅷ as numbers", async () => {
    for (const number of ["½", "²", "Ⅷ"]) expect(await only({ ...TIP, caption: `Use ${number} of it.` })).toBe("nothing_to_say");
    expect(await service("Rent for ½ day.")).toMatchObject({ kind: "service" });
    expect(await service("Room ² only.")).toBe("nothing_to_say");
  });

  it("leave out a question without an answer", async () => {
    expect(await only({ ...QUESTION, detail: "" })).toBe("nothing_to_say");
    expect(await only({ ...SERVICE, detail: "" })).toMatchObject({ detail: "" });
  });

  it.each(["Takes 10 to 15 minutes.", "We do 1:1 coaching.", "For dogs up to 20 pounds.", "It is a 2-hour lesson.", "We rent 4x4 bikes.", "We bake R2-D2 cakes.", "All work to BS 7671.", "We tune the RS3.", "We service the 1250 GS.", "Din 1998 am reparat biciclete.", "Din 2010 am reparat biciclete."])(
    "keep %s",
    async (caption) => expect(await service(caption)).toMatchObject({ caption }),
  );

  it("find a source whatever its case, line breaks, quote marks and dashes, and a number the text has", async () => {
    expect(await only({ ...SERVICE, source: "we TRUE wheels\nwhile you wait." })).toMatchObject({ kind: "service" });
    m.findWorkspace.mockResolvedValue({ name: "B", companyWebsite: null, businessFacts: "Our “Sunday” class – it’s for beginners and all.\nWe pick up bikes within 5 miles." });
    expect(await only({ ...SERVICE, source: `"Sunday" class - it's for beginners` })).toMatchObject({ kind: "service" });
    expect(await only({ ...SERVICE, detail: "Within 5 miles.", source: "We pick up bikes within 5 miles." })).toMatchObject({ kind: "service" });
  });

  it("take emoji out of words and detail, and put each text on one line", async () => {
    expect(await only({ ...TIP, words: "🚲 A dry chain\nsqueaks 👍🏽", detail: "Oil it ⭐️.", caption: "After\nrain." })).toMatchObject({
      words: "A dry chain squeaks",
      detail: "Oil it .",
      caption: "After rain.",
    });
  });

  it("leave out a second post that says the same", async () => {
    answers([QUESTION, { ...QUESTION, words: "While you change my tire, can I wait?" }, SERVICE]);
    expect(words(await write())).toEqual([QUESTION.words, SERVICE.words]);
  });

  it("say it is the language only when letters are the reason", async () => {
    const greek = { ...TIP, words: "Λάδι στην αλυσίδα" };
    answers([greek, { ...greek, detail: "Λίγο" }, { ...QUESTION, source: "" }]);
    expect(await write()).toEqual({ ok: false, reason: "language" });
    answers([greek, { ...QUESTION, source: "" }, { ...SERVICE, source: "" }]);
    expect(await write()).toEqual(NOTHING);
    answers([greek, SERVICE]);
    expect((await write()).ok).toBe(true);
    expect(await only({} as Post)).toBe("nothing_to_say");
  });
});

describe("the second reading", () => {
  const verdict = (posts: unknown, regulated: unknown = false) => ({ regulated, posts });

  it("keeps a post only when its own entry says true", async () => {
    answers([QUESTION, SERVICE, TIP], verdict([{ n: 2, keep: true }, { n: 1, keep: false }]));
    expect(words(await write())).toEqual([SERVICE.words]);
    answers([QUESTION, SERVICE], verdict([{ n: 1, keep: true }, { n: 1, keep: false }, { n: 2, keep: "true" }, { n: 9, keep: true }]));
    expect(await write()).toEqual(NOTHING);
  });

  it("numbers the posts as the checker got them, not as they were written", async () => {
    answers([{ ...QUESTION, source: "" }, SERVICE, TIP], verdict([{ n: 1, keep: true }, { n: 2, keep: false }]));
    expect(words(await write())).toEqual([SERVICE.words]);
  });

  it.each([["prose", "They all look fine to me."], ["no posts", "{}"], ["no entry for a post", '{"posts": [true, true, true]}'], ["nothing", ""]])(
    "keeps nothing when it answers %s",
    async (_, text) => {
      answers([QUESTION, SERVICE, TIP], text);
      expect(await write()).toMatchObject({ ok: false, reason: "ai_unavailable" });
    },
  );

  it("reads an answer in a code block", async () => {
    answers([QUESTION], '```json\n{"regulated": false, "posts": [{"n": 1, "keep": true}]}\n```');
    expect(words(await write())).toEqual([QUESTION.words]);
  });

  it("either reading can say that the business gives no tips; one that doesn't say counts as yes", async () => {
    for (const regulated of [true, undefined, "false"]) {
      answers([QUESTION, TIP], { regulated: false, posts: [{ n: 1, keep: true }, { n: 2, keep: true }] }, regulated);
      if (regulated === undefined) {
        m.askWritingModel.mockReset();
        m.askWritingModel.mockResolvedValueOnce({ ok: true, text: JSON.stringify({ posts: [QUESTION, TIP] }) });
        m.askWritingModel.mockResolvedValueOnce({ ok: true, text: '{"regulated": false, "posts": [{"n": 1, "keep": true}]}' });
      }
      expect(words(await write())).toEqual([QUESTION.words]);
    }
    answers([QUESTION, TIP], verdict([{ n: 1, keep: true }, { n: 2, keep: true }], true));
    expect(words(await write())).toEqual([QUESTION.words]);
  });
});

describe("the AI's budget and failures", () => {
  it("each request is counted first; a spent budget asks nothing", async () => {
    const spent = { allowed: false, retryAfterSeconds: 60, budget: "workspace" };
    m.checkWorkspaceAiQuota.mockResolvedValueOnce(spent);
    expect(await write()).toEqual({ ok: false, reason: "ai_budget", quota: spent });
    expect(m.askWritingModel).not.toHaveBeenCalled();
    m.checkWorkspaceAiQuota.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce(spent);
    expect(await write()).toEqual({ ok: false, reason: "ai_budget", quota: spent });
    expect(m.askWritingModel).toHaveBeenCalledTimes(1);
  });

  it("hands on what the provider answered", async () => {
    const failure = { status: 401, errorData: { error: "key" }, refused: true, model: "writer", modelKind: "writing" };
    m.askWritingModel.mockReset().mockResolvedValue({ ok: false, ...failure });
    expect(await write()).toEqual({ ok: false, reason: "ai_unavailable", ...failure });
  });

  it("does not throw for a time out, an unreadable answer or no AI at all", async () => {
    m.askWritingModel.mockReset().mockRejectedValue(new DOMException("late", "TimeoutError"));
    expect(await write()).toEqual({ ok: false, reason: "ai_unavailable" });
    m.askWritingModel.mockReset().mockResolvedValue({ ok: true, text: '{"posts": [', model: "writer", modelKind: "writing" });
    expect(await write()).toMatchObject({ ok: false, reason: "ai_unavailable" });
    m.resolveLlmConfig.mockReturnValue(null);
    expect(await write()).toEqual({ ok: false, reason: "ai_unavailable" });
  });
});

describe("whose turn it is", () => {
  const more = [
    QUESTION, SERVICE, TIP,
    { ...QUESTION, words: "Do you fetch broken bikes?", source: "We pick up bikes within 5 miles." },
    { ...SERVICE, words: "Straight wheels, same visit", source: "We true wheels while you wait." },
    { ...TIP, words: "Soft tires wear out sooner" },
  ];
  /** The kinds and looks of the next pictures, after `made` earlier ones. */
  const next = async (made: number, wanted: number, posts: Post[] = more) => {
    m.countMedia.mockResolvedValue(made);
    answers(posts);
    const result = await write(wanted);
    return result.ok ? result.texts.map(({ kind, look }) => `${kind} ${look}`) : [];
  };

  it("moves on by one kind and one look with each picture, past 30 and with none in the last 26 weeks", async () => {
    const kinds = ["question", "tip", "service"];
    m.findMedia.mockResolvedValue([]);
    for (const made of [0, 1, 2, 3, 29, 30, 31, 32, 33, 104, 105]) {
      expect(await next(made, 1)).toEqual([`${kinds[made % 3]} ${made % 2 === 0 ? "solid" : "light"}`]);
    }
  });

  it("two a week over six weeks post every kind equally often, from any start", async () => {
    for (const start of [0, 30, 53]) {
      const count: Record<string, number> = {};
      for (let week = 0; week < 6; week += 1) {
        for (const text of await next(start + week * 2, 2)) count[text.split(" ")[0]] = (count[text.split(" ")[0]] ?? 0) + 1;
      }
      expect(count).toEqual({ question: 4, tip: 4, service: 4 });
    }
  });

  it("goes to the next kind when one has none, and answers what there is", async () => {
    expect(await next(1, 2, [QUESTION, SERVICE])).toEqual(["service light", "question solid"]);
    expect(await next(0, 3, [QUESTION])).toEqual(["question solid"]);
  });
});
