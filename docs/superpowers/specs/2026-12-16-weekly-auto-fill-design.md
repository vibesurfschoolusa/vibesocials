# Weekly auto-fill: design

Date: 16 Dec 2026. Status: draft for the owner's approval.

## Why

Vibe Socials has every publishing feature a surf school needs, yet the owner's own
school posts only every 2 to 5 days, because making each post is still work: pick a
file, write a caption, choose a time, press Schedule. Buffer-style schedulers leave the
same work with the business, at a lower price. What makes Vibe Socials worth paying for is
doing that work: staff drop the day's photos and clips into the upload link, and once a
week the app plans the next week by itself. The owner's job shrinks to one look and one
tap, about 2 minutes a week.

It is also the sales story for the done-for-you service: the operator turns it on for a
client, the client's staff send files, and the week fills itself.

## What the owner sees

**Settings, a new "Weekly auto-fill" card (owners only):**

```
Weekly auto-fill                                              [ On ]
Every Thursday, Vibe Socials picks the best new photos and videos,
writes their captions and books them into next week's posting times.
Nothing posts until you approve.

Posting times  Tue 9:00 AM · Thu 9:00 AM · Sat 10:00 AM      Change
Time zone      America/Chicago (yours)
Posts go to    [x] Instagram  [x] Facebook Page  [x] Google Business Profile
               [x] YouTube (videos only)  [ ] X  [ ] LinkedIn  [ ] Pinterest
               TikTok is not offered: TikTok asks you to choose each post's
               settings yourself.
Uses           Photos and videos added in the last 60 days that have not been posted.

[ Plan the next 7 days now ]
```

**Thursday's email to the workspace's owners:**

```
Subject: Next week's 3 posts for Vibe Surf School are ready to approve

Vibe Socials planned next week from the photos and videos your team sent.

  Tue 22 Dec, 9:00 AM   "Sunrise sessions hit different. Who's in?…"
  Thu 24 Dec, 9:00 AM   "Christmas Eve waves are the best present…"
  Sat 26 Dec, 10:00 AM  "First wave, first smile. Book your lesson…"

Nothing posts until you approve.
[ Look and approve ]
```

**The Queue, opened from the email (a panel above the usual list):**

```
Next week's plan · 3 posts waiting · Nothing posts until you approve   [ Approve all ]
┌─────────────────────────────────────────────────────────────────────┐
│ [photo]  Tue 22 Dec, 9:00 AM · Instagram, Facebook Page, Google      │
│          "Sunrise sessions hit different. Who's in?…"                │
│          May show a child: check a parent agreed.                    │
│          [ Edit ]  [ Remove ]  [ Approve ]                           │
└─────────────────────────────────────────────────────────────────────┘
```

**Approve all, when a post carries a warning:**

```
Approve all 3 posts?
1 post may show a child: Tue 22 Dec, 9:00 AM. Check a parent agreed.
[ Approve all ]  [ Back ]
```

## Goals

- Each week, without anyone opening the app, the owner receives a ready plan: one post
  per free posting time, best files first, captions in the brand voice.
- Approving the whole week takes one tap; checking it takes about 2 minutes on a phone.
- Owners can still edit a caption, remove a post or approve one at a time.
- The email nudges the team when too few files came in.

## Non-goals (this version)

- TikTok (its rules require the person to choose each post's privacy and settings).
- Stories, carousels with several photos, text-only posts.
- Editing video (trimming, captions burned in, music) or generating images.
- Choosing the best times by itself; it uses the workspace's posting times.
- The client approving the plan through the review link (see "Decided" below).
- Choosing the planning day; it is Thursday for everyone.

## Anti-goals (a failure even if it works)

- Anything posts without a person's Approve.
- The same Media item posts twice, or a removed file comes back. (The same picture
  uploaded twice is two Media items; the app does not detect that, and this version does
  not either.)
- Approving late fires several posts at once.
- A photo the AI thinks may show a child reaches Approve without that warning shown.
- The existing approval, review-link and Queue flows behave differently for posts that
  are not auto-fill posts.
- The background allowance (50,000 runs a month, about 28,000 used) or the AI budget
  is noticeably dented.

## Constraints

- Project rules (CLAUDE.md): additive database changes only (the previous code must
  keep working with the new schema), every query scoped to the workspace, owner-only
  actions check the role, routes rate-limited, a new scheduled job at most daily and in
  few steps, tests first, plain text for people, LF files, no new dependency.
- AI: the caption model is the app's current one (gpt-6-luna, effort "none"). AI calls
  count toward the workspace's 200 a day and the owner's 400 a day.
- Video: the AI sees a video only through still frames the browser captures; the server
  cannot make frames (no ffmpeg, no new dependency).
- Posting times are stored as weekday and clock time, entered in the owner's browser time
  zone. Each person's time zone is already saved (`User.timeZone`, sent by the browser).
- Hosting is Vercel Hobby; one step must finish well inside a function's time limit, and an
  AI call is cut off after 20 seconds (`AI_PROVIDER_TIMEOUT_MS`).

## Approaches considered

1. **The server plans the week on its own (chosen).** A daily background check plans each
   workspace's next week on Thursday, holds the posts for approval and emails one link.
   Fully hands-off; needs video frames saved when a file arrives.
2. **"Plan my week" in the browser.** A weekly email opens Add many already filled in and
   the owner presses Schedule. Smallest build (no frames or server captions needed), but
   the owner must open the app and wait while captions are written: not the 2 minutes.
3. **Plan each file the moment it arrives.** Simple, but it cannot pick the best of the
   week, and 40 files from one session would fill the calendar for weeks.

Chosen: 1, because it is the only one where approving really takes 2 minutes.

## Decided

By the owner (16 Dec 2026):
- Nothing goes out until someone approves (option A). A reminder goes the day before the
  first waiting post.
- The plan email goes to the workspace's owners.

My calls (the owner said "proceed"; each can be changed):
- In a client workspace the operator approves the plan; the approved posts then show on
  the client's review link as scheduled posts do today, where the client can still ask
  for a change. This keeps the review link working as it does now.
- The planner uses the time zone of the owner who turned auto-fill on, since that is the
  time zone the posting times were entered in. The card names it.
- Default platforms when turned on: every connected platform except TikTok, X, LinkedIn
  and Pinterest (the school's own numbers show little reach there, and X costs money per
  post); the owner can tick them.
- Remove means "never auto-use this file"; it stays in Media.
- Auto-fill is a Growth and Pro feature when billing is on, like the client links.
- Approve all stays one tap, but when any post carries a warning ("may show a child", or
  "not checked" when the AI check failed) it first asks once, naming those posts.
- "Plan the next 7 days now" is not tied to a week: it fills only free times, so the
  Thursday run still fills whatever is left in next week.
- Videos already in Media get their frames when an owner opens the Media page, so the
  school's existing clips can be used.

## How it works

### 1. Turning it on

The card saves: on/off, who turned it on (their time zone is used, and they are the
posts' creator), and the platforms. Turning it on needs at least one posting time and one
platform; the card says what is missing. If the person who turned it on stops being an
owner, auto-fill pauses and the card says so (the connect link works the same way).
Turning it off stops new plans; posts already waiting stay in the Queue.

### 2. Which files it can use (the pool)

Files in the workspace's Media that are photos or videos, not deleted, added in the last
60 days, never used in a post, and not removed from auto-fill. Files from the upload link
and files the owner added both count. A file whose auto-fill post was released because its
time passed (see 7) goes back into the pool. A video without saved frames (see 3) is left
out.

### 3. Saving video frames when a file arrives

When a video is added through the upload link, the Media page or Add many, the browser
captures 3 small still frames (the existing `extractVideoFrames`, scaled down to about
512 px) and sends them with the file's registration. They are kept in a separate table
that only the planner reads, so Media lists never load them, and they are deleted with
the file. The video's length is saved with them, so the planner can apply platform
length limits (Google's 30 seconds, for one) that today only the browser checks.

Videos without frames (added before this change, or sent from a browser that could not
play them) are filled in when an owner opens the Media page: the page captures frames for
a few such videos from the last 60 days at a time. A video whose frames still cannot be
captured is marked in Media: "Can't be auto-used: open it in Create to post it." Until it
has frames, a video stays out of the pool.

### 4. When it plans

A new daily background check (one cron, about 14:00 UTC) does two things in few steps:
- For each workspace with auto-fill on, in the owner's time zone it is Thursday or later
  in the week, and next week (Monday to Sunday) has no plan yet: start that workspace's
  planning run. Catching up on Friday to Sunday covers a missed Thursday.
- For each plan with posts still waiting, whose first waiting post is due within about
  30 hours and whose reminder has not gone: send the reminder.

"Plan the next 7 days now" starts the same planning run for the period from 12 hours
from now to 7 days from now (rate-limited, a few a day). It makes its own plan, not tied
to a week, and fills only times no post holds. The weekly run has at most one plan per
workspace per week (running twice for the same week does nothing) and also fills only
free times, so a manual run never blocks it and the two never book the same time.

### 5. The planning run (per workspace)

1. Work out the free posting times in the period: each posting time turned into an exact
   moment in the owner's time zone (correct across daylight-saving changes), leaving out
   any time a post already holds (the existing "within 5 minutes" rule).
2. Load the pool, newest first, at most 30 files.
3. Pick: one AI call shows the model all candidates small (photos as they are, videos as
   their first frame) and asks for them in order of how good a post each would make,
   leaving out blurry, dark or near-duplicate ones, favouring variety, and marking any
   that may show a child. This call runs in the background, so it gets its own time limit
   (about 90 seconds, inside the job's 300) and small, low-detail images, not the 20
   seconds the pages' caption calls have. If it fails twice, take the newest files and
   mark each "not checked".
4. Take as many picks as there are free times, best first to the earliest time.
5. Write each caption with the same prompt Create's AI caption uses (brand voice,
   language, recent openings avoided, including the captions already written in this
   plan); videos are shown through their frames. One step per caption, so a timeout
   retries only that one. The caption code is moved out of the auto-caption route into a
   shared function both use, unchanged in behaviour.
6. Create each post as a draft held for approval at its time, to the chosen platforms that
   are connected, do not need reconnecting and accept that file (the same checks Create
   uses), with the workspace's defaults (hashtags, website line, Google button, YouTube
   visibility). The posts are marked as this plan's and do not send the usual
   "post waiting for approval" email.
7. Send the plan email (below). Record the plan: period, files considered, posts planned.

Nothing to plan (no free times) sends nothing. No files sends the "nothing came in" email.

### 6. Emails

- **Plan ready:** the list of times and first lines, "Nothing posts until you approve",
  and a button to the Queue's plan panel. If fewer files than free times: "Only 2 new
  files came in, so 1 posting time is empty. Send your team the upload link:" and the
  link. Platforms left out because they need reconnecting are named.
- **Nothing came in:** "No new photos or videos came in this week, so nothing was
  planned", with the upload link. At most once a week.
- **Reminder:** "3 posts are still waiting for your approval. The first is due tomorrow at
  9:00 AM." Once per plan.

Times are shown in each owner's own time zone, as the other emails do.

### 7. Approving

The Queue shows a panel per plan with waiting posts, linked from the email.
- **Approve** on one post works as it does for any held post. **Edit** is added to plan
  cards (held posts have no Edit in the Queue today); editing keeps the post waiting.
- Each card shows its warning: "May show a child: check a parent agreed." or "Not checked
  for children: look before approving."
- **Approve all** approves every waiting post of the plan (owners only). When any of them
  carries a warning, it asks once first, naming those posts (sketch above).
- **Remove** cancels the post and marks the file "not for auto-fill"; Media shows that
  mark with a way to undo it.
- A post whose time has passed (or is less than 10 minutes away) when approved is not
  published at once, as other held posts are; it is released: cancelled, its file back in
  the pool, and the answer says so ("1 post's time had passed; its photo goes back into
  next week's choice"). This applies only to auto-fill posts.
- Members see the plan but cannot approve it, as with other held posts.

### 8. Limits and safety

- A paused workspace, or one whose plan lacks the feature, is not planned.
- AI calls count toward the existing workspace and owner limits; a plan uses about one
  call per post plus one.
- The planner respects the workspace's post limits (posts a day, X posts a month, YouTube
  uploads a day) the way Create does, leaving a time empty rather than going over.
- Background runs: about one per workspace per week plus one step per post; the daily
  check is two steps. Well under 1% of the monthly allowance for 10 workspaces.

## Data changes (all additive)

- Workspace: when auto-fill was turned on (null = off), by whom, and its platforms.
- New table for plans: workspace, period start and end, the week it covers (set for the
  weekly run, empty for "Plan now"; unique per workspace and week when set), files
  considered, posts planned, when the ready and reminder emails went.
- PostJob: the plan it belongs to (nullable, indexed) and its warning (none, may show a
  child, not checked).
- New table for video frames: one row per file, the frames and the video's length, or a
  mark that capture failed; deleted with the file.
- The "not for auto-fill" mark on a file (in its metadata or a column; builder's call).

## How we know it works

- Tests first for: free times from posting times across a daylight-saving change; the
  pool rules; the pick parsing and its fallback; one plan per week; captions avoiding
  each other; held posts never sent by the scheduled-post scanner; Approve all with a
  passed time; Approve all asking first when a post carries a warning; Remove keeping
  the file out; Media filling in missing frames; emails' wording; every new route refusing
  other workspaces, members and signed-out callers, and rate-limited.
- Live test on Vibe Surf School: turn it on, "Plan the next 7 days now", check the
  email and the panel, remove one, approve the rest, watch them post at their times.
- Success over 4 weeks: the email arrives every Thursday, approving takes about 2 minutes,
  at least 3 posts a week go out, nothing posts unapproved, no file posts twice.

## Left to the builder

- The exact AI prompt and JSON shape for the pick, and how candidates are sent (small
  sizes, low detail).
- Where the shared caption function lives and how the route calls it.
- How the release of a passed post returns its file to the pool.
- The frame size and storage format, within "small, separate, deleted with the file".
- Email layout, following the existing emails.
