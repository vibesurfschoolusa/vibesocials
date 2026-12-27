import type { Platform } from "@prisma/client";

import { MULTI_PHOTO_MIME_TYPES } from "@/lib/postMedia";

import type { PoolFile } from "./pool";

/** Most photos auto-fill puts in one post, so one shoot leaves some for later weeks. */
export const SET_MAX_PHOTOS = 5;

/** Longest wait between two files of one upload. */
const SAME_UPLOAD_GAP_MS = 30 * 60 * 1000;

/**
 * Which upload each file came in, by its id: the same sender's files, each
 * within 30 minutes of the one before. When a photo was taken is not stored,
 * so this is as near as the app gets to "the same day at the beach".
 */
export function uploadsOf(files: readonly PoolFile[]): Map<string, number> {
  const uploads = new Map<string, number>();
  const last = new Map<string, { upload: number; at: number }>();
  let count = 0;
  for (const file of [...files].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const at = file.createdAt.getTime();
    const before = last.get(file.sender);
    const upload = before && at - before.at <= SAME_UPLOAD_GAP_MS ? before.upload : (count += 1);
    uploads.set(file.id, upload);
    last.set(file.sender, { upload, at });
  }
  return uploads;
}

/**
 * The posts to book from the ranked files, best first, each with its best photo
 * first. Photos share a post only when the AI put them in one shoot, they came
 * in one upload, and the same platforms take them (so none is lost). A video is
 * always a post of its own.
 *
 * Every posting time is filled before any set grows: each shoot gets one post,
 * then further posts go to the shoot with the most photos per post. A shoot's
 * photos are dealt out in turn, so each of its posts opens with a strong one.
 */
export function buildPosts(args: {
  ranked: readonly PoolFile[];
  /** The AI's shoot for a photo, by file id; absent: the photo stands alone. */
  shoots: ReadonlyMap<string, string>;
  uploads: ReadonlyMap<string, number>;
  platformsOf: (file: PoolFile) => readonly Platform[];
  times: number;
}): PoolFile[][] {
  const groups = new Map<string, PoolFile[]>();
  for (const file of args.ranked) {
    const shoot = MULTI_PHOTO_MIME_TYPES.includes(file.mimeType) ? args.shoots.get(file.id) : undefined;
    const key =
      shoot === undefined
        ? `alone:${file.id}`
        : `shoot:${shoot}|${args.uploads.get(file.id)}|${args.platformsOf(file).join()}`;
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }

  // A Map keeps the order of each group's best file.
  const shares = [...groups.values()].slice(0, args.times).map((files) => ({ files, posts: 1 }));
  for (let free = args.times - shares.length; free > 0; free -= 1) {
    const splittable = shares.filter((share) => share.files.length > share.posts);
    if (splittable.length === 0) break;
    splittable.reduce((most, share) =>
      share.files.length / share.posts > most.files.length / most.posts ? share : most,
    ).posts += 1;
  }

  const place = new Map(args.ranked.map((file, index) => [file.id, index]));
  return shares
    .flatMap(({ files, posts }) => {
      const dealt: PoolFile[][] = Array.from({ length: posts }, () => []);
      files.slice(0, posts * SET_MAX_PHOTOS).forEach((file, index) => dealt[index % posts].push(file));
      return dealt;
    })
    .sort((a, b) => place.get(a[0].id)! - place.get(b[0].id)!);
}
