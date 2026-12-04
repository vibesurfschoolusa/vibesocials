/**
 * The client's marks on a post (client review link): their approval, their
 * change request and its note. Every write that schedules or sends a post
 * spreads this, so a scheduled post is a new post for the client to look over
 * and a change request ends when the post goes out, as the Privacy page says.
 */
export const CLIENT_MARKS_CLEARED = {
  clientApprovedAt: null,
  clientChangeRequestedAt: null,
  clientNote: null,
} as const;
