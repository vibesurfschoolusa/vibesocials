# Auto-fill photo sets: short design

Date: 26 Dec 2026. Status: approved by the owner on 26 Dec 2026 (approach 1, rules as written) and built.
Extends [weekly auto-fill](2026-12-16-weekly-auto-fill-design.md), which left posts with
several photos out of its first version.

## Why

A client drops in 10 photos from one surf lesson. Auto-fill makes each post from one
file, so the week fills with similar single photos. Grouped, the same photos make one
stronger post that people can swipe through.

## What people see

- **Queue and review link:** an ordinary scheduled post with several photos, labelled
  "Auto-filled" as today.
- **Thursday's email:** the line says how many photos the post has.

```
  Tue 5 Jan, 9:00 AM   5 photos   "Saturday's crew had it all: first waves…"
  Thu 7 Jan, 9:00 AM   video      "Small, clean and all to ourselves…"
```

- **Settings:** no new switch. The card's text says "photos from the same session can go
  out together in one post".

## Rules

1. **Same upload, same subject.** Photos can share a post only if they came from the same
   sender, each within 30 minutes of the one before, and the AI says they show the same
   session. The app knows when a photo was uploaded, not when it was taken.
2. **2 to 5 photos a post, best first.** Five keeps some for later weeks. A set holds no more
   photos than the platform that shows the most: 4 when that is X, one for only Google and
   Pinterest. Before 27 Dec 2026 the photos no platform showed were used up unseen.
3. **An empty time is worse than a smaller set.** Free posting times are filled first. If
   grouping would leave one empty, the largest set is split. 10 good photos from one
   lesson and 3 free times give 3 posts, not 1 post and 2 gaps.
4. **Photos only.** JPG, PNG or WebP. Videos stay one to a post.
5. **Children.** With "leave out", every photo that may show a child is dropped before any
   grouping, as today.
6. **No platform is lost.** A photo that would stop the post going to one of its platforms
   stays out of the set.
7. **Blurry, dark and near-duplicate photos** are left out by the ranking, as today.
8. **One shape per set on Instagram** (added 27 Dec 2026). Instagram crops every photo to the
   first one's shape, so upright and wide photos of one session go out in separate posts. A
   photo whose size can't be read goes out alone.
9. **Every photo can be seen and taken out before it goes out** (added 27 Dec 2026). The Queue
   and the client review link show all of them. Edit in the Queue removes one, keeps at least
   one, withdraws an approval as a caption change does, and keeps the photo out of later weeks.

## Approaches

1. **The AI groups during the ranking it already does (recommended).** The same call also
   returns which photos belong together, and the app enforces the rules above. No extra AI
   call, and a mixed upload (a lesson and the new shop sign) is kept apart. If the grouping
   can't be read, the run books single photos as today.
2. **Group by upload time only.** Simplest and predictable, but a mixed upload becomes one
   muddled post.
3. **A separate AI call for grouping.** Perhaps a little more accurate, but it uses more of
   the day's AI allowance (20 calls for an owner on the small allowance) and can fail on
   its own.

## What changes in the code

- `autoFill/pool.ts`: each file also carries its sender (upload link and name, or the member).
- `autoFill/pick.ts`: the prompt and answer gain a group number per photo; a missing or bad
  number means "on its own".
- New `autoFill/sets.ts`: pure function from ranked files, groups and free times to posts
  (rules 1 to 4 and 6).
- `captionWriter.ts`: accepts several photos, so one caption covers the whole set. Still one
  AI call a post.
- `autoFill/book.ts` and `createPostJobForExistingMedia`: accept further photos, locked in a
  fixed order, all marked as used, saved in the existing `PostJobMedia` table. A photo that
  was deleted or used since the pick is dropped; the rest still go out.
- Cancel: marks every photo in the set "not for auto-fill", not just the first. Undo in
  Media stays per photo.
- Email: the photo count.
- Nightly media cleanup and the Media card's countdown: a cancelled auto-filled post does not
  count as a use of any of its photos. Before, that held only for a post's first file, so the
  cleanup would have deleted the photos of a cancelled set. Found in review.

No database change, no new dependency, no extra background steps. A run already in progress
during the release carries the old single-file result, so the new code must accept both.

## Not in this version

Photos and videos in one post, Stories, sets in Add many, choosing the set size, and
grouping photos uploaded on different days.

## Main risks

- **The AI groups badly.** Limited by rule 1; the owner can take a photo out or cancel the
  post in the Queue.
- **Instagram crops photos outside its shape limits.** Limited by rule 8; Create warns about a
  hand-made set of mixed shapes.
- **Photos run out sooner.** Limited by the 5-photo cap and rule 3.

## How we know it works

- Tests first for: 10 photos with 1, 3 and 12 free times; a mixed upload; two senders at the
  same time; a child photo inside a set; a photo deleted before booking; a retried booking
  making no second post; Cancel marking every photo; a run started before the release; an
  answer with no groups.
- Then a real run on Vibe Surf School with "Fill the next 7 days now": check the Queue and
  the email, and watch one set post to Instagram and Facebook.
