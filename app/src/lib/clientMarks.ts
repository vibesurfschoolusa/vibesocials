/**
 * The client's marks on a post (client review link): their approval, their
 * change request and its note. Every write that schedules a post, or sends one
 * from the Queue, spreads this, so a scheduled post is a new post for the
 * client to look over and a change request ends when the post goes out, as the
 * Privacy page says. The scanner's claim of a due post (scheduledScanner.ts)
 * does not, and need not: it takes only scheduled posts, which carry no change
 * request (asking for one turns the post back into a draft, and scheduling it
 * again spreads this), and a client approval it carries is of the very text
 * and time that now go out.
 */
export const CLIENT_MARKS_CLEARED = {
  clientApprovedAt: null,
  clientChangeRequestedAt: null,
  clientNote: null,
} as const;
