import { prisma } from "@/lib/db";
import { AI_LIMITS } from "@/lib/aiGuards";
import { UNCONFIRMED_UPLOAD_BYTES_PER_DAY, UPLOAD_BYTES_PER_DAY } from "@/app/api/upload/uploadBudget";

/**
 * R85-S item 3: a person's AI calls and upload bytes today, read (never
 * counted) from the counters lib/aiGuards.ts and api/upload/uploadBudget.ts
 * write. Neither file exports its key, so the keys are built here and
 * personUsage.test.ts runs the real budget code against them: a rename there
 * fails that test instead of leaving this page reading zeros.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const AI_OWNER_DAILY_LIMIT = AI_LIMITS.ownerDailyCalls;
export const UPLOAD_DAILY_BYTES = UPLOAD_BYTES_PER_DAY;

/** The owner's AI budget across their workspaces, per UTC day (checkWorkspaceAiQuota). */
export function aiOwnerDayKey(userId: string, now: Date): string {
  return `ai:owner:${userId}:ai/owner-daily:${Math.floor(now.getTime() / DAY_MS)}`;
}

/** The bytes a signed-in person may upload per UTC day, counted in KiB (consumeUploadDayBytes). */
export function uploadBytesDayKey(userId: string, now: Date): string {
  return `${userId}:upload/bytes-day:${Math.floor(now.getTime() / DAY_MS)}`;
}

export type PersonUsageToday = {
  email: string;
  aiCalls: number;
  uploadBytes: number;
  /** The limit AI calls made in this workspace meet; null where an operator owns it (no per-person counter there). */
  aiLimit: number | null;
  /** The limit uploads made in this workspace meet; the counter itself runs across workspaces. */
  uploadLimitBytes: number;
  /** R85-A: the email is unconfirmed and this workspace counts toward the pools, so the small day applies. */
  smallAllowance: boolean;
};

/**
 * One query for every person's two counters; null when the store can't be read.
 * `smallAllowance` is the caller's reading of the rule checkWorkspaceAiQuota
 * and uploadDayAllowance enforce, so the limits shown are the ones refused at.
 */
export async function readPeopleUsageToday(
  people: { id: string; email: string; smallAllowance: boolean; aiLimited: boolean }[],
  now: Date,
): Promise<PersonUsageToday[] | null> {
  if (people.length === 0) return [];
  const keys = people.flatMap((person) => [aiOwnerDayKey(person.id, now), uploadBytesDayKey(person.id, now)]);
  try {
    const rows = await prisma.rateLimitEntry.findMany({ where: { key: { in: keys } }, select: { key: true, count: true } });
    const counts = new Map(rows.map((row) => [row.key, row.count]));
    return people.map((person) => ({
      email: person.email,
      aiCalls: counts.get(aiOwnerDayKey(person.id, now)) ?? 0,
      uploadBytes: (counts.get(uploadBytesDayKey(person.id, now)) ?? 0) * 1024,
      aiLimit: !person.aiLimited
        ? null
        : person.smallAllowance
          ? AI_LIMITS.unconfirmedOwnerDailyCalls
          : AI_OWNER_DAILY_LIMIT,
      uploadLimitBytes: person.smallAllowance ? UNCONFIRMED_UPLOAD_BYTES_PER_DAY : UPLOAD_DAILY_BYTES,
      smallAllowance: person.smallAllowance,
    }));
  } catch {
    return null;
  }
}
