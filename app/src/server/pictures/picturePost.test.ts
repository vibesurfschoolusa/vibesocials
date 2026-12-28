import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canDrawPicture, drawPicture, loadPictureStyle, type PictureStyle } from "./picturePost";

const svg = (body: string, width = 300, height = 300) =>
  sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`)).png().toBuffer();
const LOGO_URL = "https://store1.public.blob.vercel-storage.com/logos/a.png";
const TEXT = { words: "Yes, we fix cracked screens", detail: "Bring it in and wait with a coffee." };
const STYLE: PictureStyle = { name: "FixIt", color: "#0a5c8a", logo: null };

const fetchMock = vi.fn();
const realFetch = globalThis.fetch;
/** The drawing library opens its own layout engine, which it carries as a data: address. */
const stubbedFetch = (input: string | URL, init?: RequestInit) =>
  String(input).startsWith("data:") ? realFetch(input, init) : fetchMock(input, init);
/** The picture's color at a point. */
async function colorAt(picture: Buffer, left: number, top: number): Promise<number[]> {
  const { data } = await sharp(picture).extract({ left, top, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  return [...data];
}
const near = (color: number[], wanted: number[]) => color.every((value, index) => Math.abs(value - wanted[index]) <= 3);
/** Whether anything is drawn in a part of the picture, by how much its pixels differ. */
async function hasInk(picture: Buffer, area: { left: number; top: number; width: number; height: number }): Promise<boolean> {
  const { channels } = await sharp(await sharp(picture).extract(area).toBuffer()).stats();
  return channels.some((channel) => channel.stdev > 3);
}
const FOOT = { left: 0, top: 1110, width: 1080, height: 200 };

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("nothing may be fetched"));
  vi.stubGlobal("fetch", stubbedFetch);
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_store1_x");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("canDrawPicture", () => {
  it.each([
    ["Tut eine Wurzelkanalbehandlung heute noch weh?", "Wir erklären jeden Schritt, bevor wir anfangen."],
    ["Нужна ли запись на стрижку?", "Можно прийти без записи."],
    ["Bao lâu thì nên thay nhớt xe máy?", ""],
    ["A drop\u2011in\u00a0class – “now”…", "Kids\u202fwelcome"],
    // Accents written as marks of their own.
    ["Cafe\u0301 au lait", ""],
  ])("takes %s", (words, detail) => expect(canDrawPicture({ words, detail })).toBe(true));

  it.each([
    ["Γειά σου", ""],
    ["مرحبا", ""],
    ["いらっしゃいませ", ""],
    ["Surf's up 🏄", ""],
    ["Fine words", "but Greek: Γ"],
    ["", "Only a detail"],
    [" ", ""],
    ["Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft", ""],
    ["Short", "Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft"],
    // The drawing library puts these two on one line, which is too wide.
    ["Short", "Ask about „Fahrradreparaturwerkstätten“ (Werkstattgesprächstermine) in town."],
  ])("refuses %s / %s", (words, detail) => expect(canDrawPicture({ words, detail })).toBe(false));

  it("takes the longest texts a post may have", () => {
    expect(canDrawPicture({ words: "Wednesday mornings ".repeat(4).slice(0, 70).trim(), detail: "wide words ".repeat(10).trim() })).toBe(true);
  });
});

describe("drawPicture", () => {
  it("draws a 1080 by 1350 JPEG in the color, and fetches nothing", async () => {
    const picture = await drawPicture({ ...TEXT, look: "solid" }, STYLE);
    expect(await sharp(picture).metadata()).toMatchObject({ format: "jpeg", width: 1080, height: 1350 });
    expect(near(await colorAt(picture, 5, 5), [0x0a, 0x5c, 0x8a])).toBe(true);
    expect(await hasInk(picture, { left: 90, top: 300, width: 900, height: 700 })).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("draws the light look as a pale tint", async () => {
    const [r, g, b] = await colorAt(await drawPicture({ ...TEXT, look: "light" }, STYLE), 5, 5);
    expect(Math.min(r, g, b)).toBeGreaterThan(220);
  });

  it("draws the plain forms of special spaces and hyphens", async () => {
    const plain = await drawPicture({ words: "Drop-in class", detail: "All day", look: "solid" }, STYLE);
    const special = await drawPicture({ words: "Drop\u2011in\u00a0class", detail: "All\u202fday", look: "solid" }, STYLE);
    expect(special.equals(plain)).toBe(true);
  });

  // The drawing library starts no new line at some spaces: such words once ran off the edge.
  it.each([
    'Is your "seasoned" (blackened) pan fine?',
    "Werkstattgespräch : Fahrradreparatur",
    "Fahrradreparaturen ( Werkstattgespräche )",
    "Réparez-vous les smartphones ?",
    "Vos anniversaires !",
    "Fahrradreparaturen / Räder",
  ])("keeps %s inside the picture", async (words) => {
    const picture = await drawPicture({ words, detail: "", look: "solid" }, STYLE);
    expect(await hasInk(picture, { left: 1000, top: 0, width: 80, height: 1350 })).toBe(false);
  });

  it("leaves letters out of the name that the font lacks, and an empty name out altogether", async () => {
    const fixIt = await drawPicture({ ...TEXT, look: "solid" }, STYLE);
    expect((await drawPicture({ ...TEXT, look: "solid" }, { ...STYLE, name: "Fix🔧It 修理" })).equals(fixIt)).toBe(true);
    expect(await hasInk(fixIt, FOOT)).toBe(true);
    for (const name of ["修理屋", "修理 & 販売", ""]) {
      expect(await hasInk(await drawPicture({ ...TEXT, look: "solid" }, { ...STYLE, name }), FOOT)).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("puts a logo that would vanish on a plate, and no other", async () => {
    const white = await svg('<circle cx="150" cy="150" r="140" fill="#fff"/>');
    // The plate's edge, beside the logo: near-black on the yellow.
    const yellow = await drawPicture({ ...TEXT, look: "solid" }, { name: "FixIt", color: "#ffd400", logo: white });
    expect(near(await colorAt(yellow, 101, 1190), [0x16, 0x18, 0x1d])).toBe(true);
    const blue = await drawPicture({ ...TEXT, look: "solid" }, { ...STYLE, logo: white });
    expect(near(await colorAt(blue, 97, 1134), [0x0a, 0x5c, 0x8a])).toBe(true);
  });

  it("leaves the name out only for a wide logo large enough to read", async () => {
    const showsName = async (width: number, height: number) => {
      const logo = await svg(`<rect width="${width}" height="${height}" fill="#fff"/>`, width, height);
      const draw = (name: string) => drawPicture({ ...TEXT, look: "solid" }, { ...STYLE, name, logo });
      return !(await draw("FixIt")).equals(await draw(""));
    };
    for (const [width, height] of [[600, 20], [64, 32], [150, 60], [300, 300]]) {
      expect(await showsName(width, height), `${width}x${height}`).toBe(true);
    }
    for (const [width, height] of [[600, 300], [300, 100]]) expect(await showsName(width, height), `${width}x${height}`).toBe(false);
  });

  it("draws the name when the logo is broken or empty", async () => {
    const alone = await drawPicture({ ...TEXT, look: "solid" }, STYLE);
    const empty = await svg("", 400, 100);
    for (const logo of [Buffer.from("not a picture"), empty]) {
      expect((await drawPicture({ ...TEXT, look: "solid" }, { ...STYLE, logo })).equals(alone)).toBe(true);
    }
  });

  it("refuses what canDrawPicture refuses, before the drawing library sees it", async () => {
    await expect(drawPicture({ words: "Γειά", detail: "", look: "solid" }, STYLE)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("loadPictureStyle", () => {
  const workspace = { name: "FixIt", logoUrl: LOGO_URL as string | null, brandColor: null as string | null };
  const answers = (bytes: Buffer, init?: ResponseInit) => fetchMock.mockImplementation(async () => new Response(new Uint8Array(bytes), init));

  it("takes the logo's main color, or the chosen one", async () => {
    const logo = await svg('<path d="M20 20h200v200h-200z" fill="#111"/><circle cx="260" cy="260" r="38" fill="#d32f2f"/>');
    answers(logo);
    const style = await loadPictureStyle(workspace);
    expect(style.name).toBe("FixIt");
    expect(style.logo?.equals(logo)).toBe(true);
    // The drawing's d32f2f, a little darker for the pixels at the circle's edge.
    expect(style.color).toMatch(/^#[cd][0-9a-f][23][0-9a-f][23][0-9a-f]$/);
    expect((await loadPictureStyle({ ...workspace, brandColor: "#0a5c8a" })).color).toBe("#0a5c8a");
    expect(fetchMock).toHaveBeenCalledWith(LOGO_URL, expect.objectContaining({ redirect: "error" }));
  });

  it("is neutral for a logo without color, a gray file too, and without a logo", async () => {
    answers(await svg('<rect width="300" height="300" fill="#fff"/><path d="M20 20h200v200h-200z" fill="#111"/>'));
    expect((await loadPictureStyle(workspace)).color).toBe("#243042");
    answers(await sharp({ create: { width: 50, height: 50, channels: 3, background: "#777" } }).toColourspace("b-w").png().toBuffer());
    const gray = await loadPictureStyle(workspace);
    expect(gray.color).toBe("#243042");
    expect(gray.logo).not.toBeNull();
    fetchMock.mockClear();
    expect(await loadPictureStyle({ ...workspace, logoUrl: null })).toEqual({ name: "FixIt", color: "#243042", logo: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("opens only our own storage", async () => {
    for (const logoUrl of ["https://evil.example/a.png", "https://other.public.blob.vercel-storage.com/a.png", "not a url"]) {
      expect(await loadPictureStyle({ ...workspace, logoUrl })).toEqual({ name: "FixIt", color: "#243042", logo: null });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("goes on without a logo that fails, is not a picture, or is too large", async () => {
    const none = { name: "FixIt", color: "#243042", logo: null };
    expect(await loadPictureStyle(workspace)).toEqual(none);
    answers(Buffer.from("gone"), { status: 404 });
    expect(await loadPictureStyle(workspace)).toEqual(none);
    answers(Buffer.from("not a picture"));
    expect(await loadPictureStyle({ ...workspace, brandColor: "#0a5c8a" })).toEqual({ ...none, color: "#0a5c8a" });
    answers(Buffer.alloc(2 * 1024 * 1024 + 1));
    expect(await loadPictureStyle(workspace)).toEqual(none);
    answers(await sharp({ create: { width: 5000, height: 5000, channels: 3, background: "#d32f2f" } }).png().toBuffer());
    expect(await loadPictureStyle(workspace)).toEqual(none);
  });

  it("does not sign a picture with the name sign-up gave the workspace", async () => {
    expect((await loadPictureStyle({ ...workspace, name: "Ana's workspace", logoUrl: null })).name).toBe("");
  });

  it("ignores a stored color that is not one", async () => {
    expect((await loadPictureStyle({ ...workspace, logoUrl: null, brandColor: "red" })).color).toBe("#243042");
  });
});
