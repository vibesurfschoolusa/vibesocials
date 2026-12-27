import type { Platform } from "@prisma/client";
import { describe, expect, it } from "vitest";

import type { PoolFile } from "./pool";
import { SET_MAX_PHOTOS, buildPosts, uploadsOf } from "./sets";

const START = Date.UTC(2026, 11, 20, 9);

function file(id: string, over: Partial<PoolFile> & { minute?: number } = {}): PoolFile {
  const { minute = 0, ...rest } = over;
  return {
    id,
    mimeType: "image/jpeg",
    storageLocation: `https://b/${id}.jpg`,
    sizeBytes: 1,
    kind: "photo",
    durationSec: null,
    createdAt: new Date(START + minute * 60_000),
    sender: "anna",
    ...rest,
  };
}

/** `shoots`: file ids per shoot, as the AI answered. Every photo is upright (4:5) unless `shapeOf` says otherwise. */
function build(
  ranked: PoolFile[],
  times: number,
  shoots: string[][],
  platformsOf: (f: PoolFile) => Platform[] = () => ["instagram"],
  shapeOf: (f: PoolFile) => number | null = () => 0.8,
) {
  return buildPosts({
    ranked,
    shoots: new Map(shoots.flatMap((ids, n) => ids.map((id) => [id, String(n)] as const))),
    uploads: uploadsOf(ranked),
    platformsOf,
    shapeOf,
    times,
  }).map((post) => post.map((f) => f.id));
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const lesson = ids(10).map((id) => file(id));

describe("buildPosts", () => {
  it("10 photos of one lesson and 1 free time: the 5 best, best first", () => {
    expect(build(lesson, 1, [ids(10)])).toEqual([["p1", "p2", "p3", "p4", "p5"]]);
  });

  it("10 photos and 3 free times: 3 posts, each opening with one of the 3 best", () => {
    expect(build(lesson, 3, [ids(10)])).toEqual([
      ["p1", "p4", "p7", "p10"],
      ["p2", "p5", "p8"],
      ["p3", "p6", "p9"],
    ]);
  });

  it("10 photos and 12 free times: 10 single posts, as before photo sets", () => {
    expect(build(lesson, 12, [ids(10)])).toEqual(ids(10).map((id) => [id]));
  });

  it("no shoots answered: one file a post in rank order, up to the free times", () => {
    expect(build(lesson, 3, [])).toEqual([["p1"], ["p2"], ["p3"]]);
  });

  it("a mixed upload: the shop sign stays out of the lesson's set, at its own rank", () => {
    const ranked = [file("p1"), file("sign"), file("p2"), file("p3")];
    expect(build(ranked, 2, [["p1", "p2", "p3"], ["sign"]])).toEqual([["p1", "p2", "p3"], ["sign"]]);
  });

  it("the shoot with the most photos per post is the one split to fill a time", () => {
    const ranked = [...["a1", "a2"], ...["b1", "b2", "b3", "b4"]].map((id) => file(id));
    expect(build(ranked, 3, [["a1", "a2"], ["b1", "b2", "b3", "b4"]])).toEqual([["a1", "a2"], ["b1", "b3"], ["b2", "b4"]]);
  });

  it("two senders at the same time never share a post, whatever the AI says", () => {
    expect(build([file("a"), file("b", { sender: "ben" })], 1, [["a", "b"]])).toEqual([["a"]]);
  });

  it("photos uploaded hours apart never share a post", () => {
    expect(build([file("a"), file("b", { minute: 31 })], 1, [["a", "b"]])).toEqual([["a"]]);
    expect(build([file("a"), file("b", { minute: 30 })], 1, [["a", "b"]])).toEqual([["a", "b"]]);
  });

  it("a video, or a photo type a set can't hold, stays alone", () => {
    const ranked = [file("a"), file("v", { kind: "video", mimeType: "video/mp4" }), file("h", { mimeType: "image/heic" })];
    expect(build(ranked, 3, [["a", "v", "h"]])).toEqual([["a"], ["v"], ["h"]]);
  });

  it("a photo that would cost the post a platform stays out of the set", () => {
    const ranked = [file("a"), file("w", { mimeType: "image/webp" }), file("b")];
    const platformsOf = (f: PoolFile): Platform[] => (f.mimeType === "image/webp" ? ["instagram"] : ["instagram", "facebook_page"]);
    expect(build(ranked, 2, [["a", "w", "b"]], platformsOf)).toEqual([["a", "b"], ["w"]]);
  });

  it("no files or no times: no posts", () => {
    expect(build([], 3, [])).toEqual([]);
    expect(build(lesson, 0, [ids(10)])).toEqual([]);
  });

  it("for any mix: fills every time it can, uses no photo twice and keeps to the most per post", () => {
    for (let photos = 0; photos <= 30; photos += 3) {
      for (let times = 0; times <= 14; times += 1) {
        for (const shootSize of [1, 2, 4, 7, 30]) {
          const all = ids(photos);
          const shoots = Array.from({ length: Math.ceil(photos / shootSize) }, (_, i) => all.slice(i * shootSize, (i + 1) * shootSize));
          const posts = build(all.map((id) => file(id)), times, shoots);
          expect(posts).toHaveLength(Math.min(photos, times));
          expect(new Set(posts.flat()).size).toBe(posts.flat().length);
          for (const post of posts) {
            expect(post.length).toBeGreaterThan(0);
            expect(post.length).toBeLessThanOrEqual(SET_MAX_PHOTOS);
          }
        }
      }
    }
  });
});

describe("uploadsOf", () => {
  it("chains files each within 30 minutes of the one before, per sender, in any input order", () => {
    const uploads = uploadsOf([file("c", { minute: 50 }), file("a"), file("b", { minute: 25 }), file("x", { sender: "ben", minute: 25 }), file("d", { minute: 81 })]);
    expect(uploads.get("a")).toBe(uploads.get("b"));
    expect(uploads.get("b")).toBe(uploads.get("c"));
    expect(uploads.get("d")).not.toBe(uploads.get("c"));
    expect(uploads.get("x")).not.toBe(uploads.get("b"));
  });
});

// Review 27 Dec 2026: five photos went into a post that Google and Pinterest
// show one of, and the other four counted as used without anyone seeing them.
describe("a set holds only what its platforms show", () => {
  it.each<[string, Platform[], number]>([
    ["Google and Pinterest show one photo", ["google_business_profile", "pinterest"], 1],
    ["X shows four", ["x"], 4],
    ["X beside Google still shows four", ["x", "google_business_profile"], 4],
    ["Facebook shows them all, so the set's own limit holds", ["facebook_page", "x"], 5],
  ])("%s", (_name, platforms, most) => {
    expect(build(lesson, 1, [ids(10)], () => platforms)).toEqual([ids(most)]);
  });

  it("with one photo a post, the lesson's other photos fill the other free times", () => {
    expect(build(lesson, 3, [ids(10)], () => ["google_business_profile"])).toEqual([["p1"], ["p2"], ["p3"]]);
  });
});

// Meta: "Carousel images are all cropped based on the first image in the carousel".
describe("photos of different shapes on Instagram", () => {
  const shapes: Record<string, number | null> = { up1: 0.8, up2: 0.8, wide1: 1.5, wide2: 1.5, unread: null };
  const shapeOf = (f: PoolFile) => shapes[f.id];
  const ranked = ["up1", "wide1", "up2", "unread", "wide2"].map((id) => file(id));
  const oneShoot = [ranked.map((f) => f.id)];

  it("upright and wide photos of one shoot never share a post", () => {
    expect(build(ranked, 2, oneShoot, undefined, shapeOf)).toEqual([["up1", "up2"], ["wide1", "wide2"]]);
  });

  it("a photo whose size couldn't be read goes out alone", () => {
    expect(build(ranked, 3, oneShoot, undefined, shapeOf)).toEqual([["up1", "up2"], ["wide1", "wide2"], ["unread"]]);
  });

  it("without Instagram the shape changes nothing: the others show each photo whole", () => {
    expect(build(ranked, 1, oneShoot, () => ["facebook_page"], shapeOf)).toEqual([["up1", "wide1", "up2", "unread", "wide2"]]);
  });
});
