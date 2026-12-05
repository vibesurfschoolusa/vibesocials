import type { PostJobStatus } from "@prisma/client";

import { deriveApprovalState } from "@/lib/approval";
import { prisma } from "@/lib/db";

/**
 * R105-A fix round 3: never posting twice is the server's rule. A page may
 * send a key with a post (Add many sends each row's own id, which a restored
 * row keeps). The post's feed job stores it, under a unique index on
 * (workspaceId, clientKey), so asking again for the same post, from another
 * tab, a duplicated tab or after an answer that never came, creates nothing
 * and answers with the post that exists.
 */

const CLIENT_KEY = /^[A-Za-z0-9_-]{1,64}$/;

export const CLIENT_KEY_INVALID_MESSAGE = "clientKey must be 1 to 64 letters, digits, - or _.";

export const ALREADY_CREATED_MESSAGE = "This post was already created, so nothing new was made. Open the Queue to see it.";

export function parseClientKey(value: unknown): { ok: true; key: string | null } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, key: null };
  if (typeof value === "string" && CLIENT_KEY.test(value)) return { ok: true, key: value };
  return { ok: false, error: CLIENT_KEY_INVALID_MESSAGE };
}

/**
 * Fix round 4: what the post that exists is now, so the page shows what the
 * Queue shows (its own time, a draft, held for approval, published), never the
 * time or kind of the press that asked again.
 */
export interface ExistingPost {
  status: PostJobStatus;
  /** ISO time it is scheduled for, or null (a draft without one, a post sent now). */
  scheduledFor: string | null;
  awaitingApproval: boolean;
}

export interface PostByClientKey {
  postJobId: string;
  storyPostJobId?: string;
  existing: ExistingPost;
}

/** The post of this workspace holding the key (its feed job, and its Story half when it has one), or null. */
export async function findPostByClientKey(workspaceId: string, clientKey: string): Promise<PostByClientKey | null> {
  const feed = await prisma.postJob.findFirst({
    where: { workspaceId, clientKey },
    select: { id: true, status: true, scheduledFor: true, submittedForApprovalAt: true, approvedAt: true },
  });
  if (!feed) return null;
  const story = await prisma.postJob.findFirst({ where: { storyOfPostJobId: feed.id }, select: { id: true } });
  return {
    postJobId: feed.id,
    ...(story ? { storyPostJobId: story.id } : {}),
    existing: {
      status: feed.status,
      scheduledFor: feed.scheduledFor ? feed.scheduledFor.toISOString() : null,
      awaitingApproval: deriveApprovalState(feed) === "pending",
    },
  };
}

/**
 * A unique refusal from the create transaction (rolled back whole: no file,
 * job, Story half or reserved run is left). Two requests with one key raced;
 * the route confirms it by finding the post that holds the key.
 */
export function isClientKeyConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/** The answer for a post that already exists: nothing was created and no allowance used. */
export function alreadyCreatedBody(found: PostByClientKey) {
  return {
    alreadyCreated: true as const,
    existing: found.existing,
    postJob: { id: found.postJobId },
    postJobId: found.postJobId,
    ...(found.storyPostJobId ? { storyPostJobId: found.storyPostJobId } : {}),
    results: [] as never[],
    message: ALREADY_CREATED_MESSAGE,
  };
}
