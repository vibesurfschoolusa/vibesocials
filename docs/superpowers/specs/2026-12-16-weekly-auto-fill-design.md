# Weekly auto-fill: design

Date: 16 Dec 2026. Status: draft for the owner's approval (second version: no approval
step, at the owner's request).

## Why

Vibe Socials has every publishing feature a surf school needs, yet the owner's own
school posts only every 2 to 5 days, because making each post is still work: pick a
file, write a caption, choose a time, press Schedule. Buffer-style schedulers leave the
same work with the business, at a lower price. What makes Vibe Socials worth paying for is
doing that work: staff drop the day's photos and clips into the upload link, and the app
books next week by itself. The owner does nothing; they can look and change things if
they want to.

It is also the sales story for the done-for-you service: the operator turns it on for a
client, the client's staff send files, and the week fills itself.

## What the owner sees

**Settings, a new "Weekly auto-fill" card (owners only):**

```
Weekly auto-fill                                              [ On ]
Every Thursday, Vibe Socials picks the best new photos and videos,
writes their captions and schedules them into next week's posting times.

Posting times  Tue 9:00 AM · Thu 9:00 AM · Sat 10:00 AM      Change
Time zone      America/Chicago (yours)
Posts go to    [x] Instagram  [x] Facebook Page  [x] Google Business Profile
               [x] YouTube (videos only)  [ ] X  [ ] LinkedIn  [ ] Pinterest
               TikTok is not offered: TikTok asks you to choose each post's
               settings yourself.
Children       (•) Leave out photos and videos that may show a child
               ( ) Include them: our booking form covers photo consent
Uses           Photos and videos added in the last 60 days that have not been posted.

[ Fill the next 7 days now ]
```

**Thursday's email to the workspace's owners (nothing to do):**

```
Subject: Next week is booked: 3 posts for Vibe Surf School

Vibe Socials scheduled next week from the photos and videos your team sent.

  Tue 22 Dec, 9:00 AM   "Sunrise sessions hit different. Who's in?…"
  Thu 24 Dec, 9:00 AM   "Christmas Eve waves are the best present…"
  Sat 26 Dec, 10:00 AM  "First wave, first smile. Book your lesson…"

They post by themselves. To change or remove one, open the Queue.
[ Open the Queue ]
```

In the Queue the posts are ordinary scheduled posts with an "Auto-filled" label.

## Goals

- Each week, without anyone opening the app, next week's free posting times are filled:
  one post per time, best files first, captions in the brand voice.
- No step is needed from anyone for the posts to go out.
- Owners can still edit or remove any auto-filled post, as with any scheduled post.
- The email shows what was booked and nudges the team when too few files came in.

## Non-goals (this version)

- An approval step.
- TikTok (its rules require the person to choose each post's privacy and settings).
- Stories, carousels with several photos, text-only posts.
- Editing video (trimming, captions burned in, music) or generating images.
- Choosing the best times by itself; it uses the workspace's posting times.
- Choosing the planning day; it is Thursday for everyone.
- Catching the same picture uploaded twice (two Media items to the app).

## Anti-goals (a failure even if it works)

- The same Media item posts twice, or a removed file comes back.
- A file the AI thinks may show a child is posted while the workspace says leave them out.
- Posts go to a platform the owner did not tick.
- Scheduled posts that are not auto-filled behave differently.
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
- Hosting is Vercel Hobby; a background job may run 300 seconds (`app/vercel.json`), and
  the pages' AI calls are cut off after 20 seconds (`AI_PROVIDER_TIMEOUT_MS`).

## Approaches considered

1. **The server fills the week on its own (chosen).** A daily background check fills
   each workspace's next week on Thursday and emails what it booked. Fully hands-off;
   needs video frames saved when a file arrives.
2. **"Plan my week" in the browser.** A weekly email opens Add many already filled in and
   the owner presses Schedule. Smallest build, but the owner must open the app and wait
   while captions are written.
3. **Plan each file the moment it arrives.** Simple, but it cannot pick the best of the
   week, and 40 files from one session would fill the calendar for weeks.

Chosen: 1, because it is the only one that needs nothing from the owner.

## Decided

By the owner (16 Dec 2026):
- No approval step: auto-filled posts are scheduled and go out by themselves. (The first
  version of this design held them for approval; the owner found that too many steps.)
- The weekly email goes to the workspace's owners.

My calls (each can be changed):
- In a client workspace the posts show on the client's review link as scheduled posts do
  today, where the client can still ask for a change. Nothing new for the client.
- The time zone is that of the owner who turned auto-fill on, since that is the time
  zone the posting times were entered in. The card names it.
- Default platforms when turned on: every connected platform except TikTok, X, LinkedIn
  and Pinterest (the school's own numbers show little reach there, and X costs money per
  post); the owner can tick them.
- Children: one setting on the card, "leave out" by default. With no approval step there
  is no other moment where a person sees the photo first, and many surf school photos
  show children. A school whose booking form covers photo consent switches it to
  "include" once.
- Removing an auto-filled post (Cancel in the Queue) means "never auto-use this file"; it
  stays in Media, with a way to undo the mark there.
- Auto-fill is a Growth and Pro feature when billing is on, like the client links.
- "Fill the next 7 days now" is not tied to a week: it fills only free times, so the
  Thursday run still fills whatever is left in next week.
- Videos already in Media get their frames when an owner opens the Media page, so the
  school's existing clips can be used.

## How it works

### 1. Turning it on

The card saves: on/off, who turned it on (their time zone is used, and they are the
posts' creator), the platforms and the children setting. Turning it on needs at least one
posting time and one platform; the card says what is missing. If the person who turned it
on stops being an owner, auto-fill stops and the card says so (the connect link works the
same way). Turning it off stops new plans; posts already scheduled stay, as any scheduled
post does.

### 2. Which files it can use (the pool)

Files in the workspace's Media that are photos or videos, not deleted, added in the last
60 days, never used in a post, and not marked "not for auto-fill". Files from the upload
link and files the owner added both count. A video without frames (see 3) is left out.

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

### 4. When it runs

A new daily background check (one cron, about 14:00 UTC) starts a filling run for each
workspace with auto-fill on where, in the owner's time zone, it is Thursday or later in
the week and next week (Monday to Sunday) has not been filled yet. Catching up on Friday
to Sunday covers a missed Thursday. One run per workspace per week; running twice for the
same week does nothing.

"Fill the next 7 days now" starts the same run for the period from 12 hours from now to
7 days from now (rate-limited, a few a day). It is not tied to a week and fills only
times no post holds, so it never blocks the Thursday run and the two never book the same
time.

### 5. The filling run (per workspace)

1. Work out the free posting times in the period: each posting time turned into an exact
   moment in the owner's time zone (correct across daylight-saving changes), leaving out
   any time a post already holds (the existing "within 5 minutes" rule).
2. Load the pool, newest first, at most 30 files.
3. Pick: one AI call shows the model all candidates small (photos as they are, videos as
   all their stored stills, up to 3, in order, under one label) and asks for them in order
   of how good a post each would make, leaving out blurry, dark or near-duplicate ones,
   favouring variety, and marking any that may show a child (a video is marked when any of
   its stills may show one). It runs in the background, so it gets its own time limit (about
   90 seconds, inside the job's 300) and small, low-detail images. With "leave out", the
   marked files are dropped. If the call fails twice, nothing is booked that day and the
   next day's check tries again; after Sunday the email says the week could not be filled.
4. Take as many picks as there are free times, best first to the earliest time.
5. Write each caption with the same prompt Create's AI caption uses (brand voice,
   language, recent openings avoided, including the captions already written in this
   run); videos are shown through their frames. One step per caption, so a timeout
   retries only that one. The caption code is moved out of the auto-caption route into a
   shared function both use, unchanged in behaviour. A file whose caption fails twice is
   skipped and its time stays empty.
6. Create each post as a scheduled post at its time, to the ticked platforms that are
   connected, do not need reconnecting and accept that file (the same checks Create
   uses), with the workspace's defaults (hashtags, website line, Google button, YouTube
   visibility). It is marked as auto-filled by this run. From then on it is an ordinary
   scheduled post: the scanner publishes it, the Queue and the review link show it.
7. Send the email (below). Record the run: period, files considered, posts booked.

No free times sends nothing. No usable files sends the "nothing came in" email.

### 6. Emails

- **Week booked:** the list of times and first lines, "They post by themselves. To change
  or remove one, open the Queue", and a button. If fewer files than free times: "Only 2
  new files came in, so 1 posting time is empty. Send your team the upload link:" and the
  link. Files left out because they may show a child are counted ("2 were left out
  because they may show a child; change this in Settings"). Platforms left out because
  they need reconnecting are named.
- **Nothing came in:** "No new photos or videos came in this week, so nothing was
  booked", with the upload link. At most once a week.
- **Could not fill:** when the pick failed every day up to Sunday: "Next week could not be
  filled automatically. Try Fill the next 7 days now in Settings."

Times are shown in each owner's own time zone, as the other emails do.

### 7. Changing or removing a post

- Auto-filled posts are ordinary scheduled posts: Edit, Cancel and Publish now work as
  they do today. The Queue shows an "Auto-filled" label on them.
- Cancelling one marks its file "not for auto-fill", so the same file is not picked again
  next week. Media shows the mark with a way to undo it.

### 8. Limits and safety

- A paused workspace, or one whose plan lacks the feature, is not filled.
- AI calls count toward the existing workspace and owner limits; a run uses about one call
  per post plus one.
- The run respects the workspace's post limits (posts a day, X posts a month, YouTube
  uploads a day) the way Create does, leaving a time empty rather than going over.
- Background runs: about one per workspace per week plus one step per post; the daily
  check is one or two steps. Well under 1% of the monthly allowance for 10 workspaces.

## Data changes (all additive)

- Workspace: when auto-fill was turned on (null = off), by whom, its platforms, and the
  children setting.
- New table for runs: workspace, period start and end, the week it covers (set for the
  weekly run, empty for "Fill now"; unique per workspace and week when set), files
  considered, posts booked, files left out for children, when the email went.
- PostJob: the run it belongs to (nullable, indexed); its presence is the "Auto-filled"
  label.
- New table for video frames: one row per file, the frames and the video's length, or a
  mark that capture failed; deleted with the file.
- The "not for auto-fill" mark on a file (in its metadata or a column; builder's call).

## How we know it works

- Tests first for: free times from posting times across a daylight-saving change; the
  pool rules; the pick parsing; "leave out" dropping marked files; a failed pick booking
  nothing; one run per week and "Fill now" not blocking it; captions avoiding each other;
  created posts being ordinary scheduled posts to ticked platforms only; Cancel keeping
  the file out; Media filling in missing frames; the emails' wording; every new route
  refusing other workspaces, members and signed-out callers, and rate-limited.
- Live test on Vibe Surf School: turn it on, "Fill the next 7 days now", check the email
  and the Queue, cancel one, watch the rest post at their times.
- Success over 4 weeks: the email arrives every Thursday, at least 3 posts a week go out
  with nobody touching the app, no file posts twice, nothing that may show a child posts
  while "leave out" is set.

## Left to the builder

- The exact AI prompt and JSON shape for the pick, and how candidates are sent (small
  sizes, low detail).
- Where the shared caption function lives and how the route calls it.
- The frame size and storage format, within "small, separate, deleted with the file".
- Email layout, following the existing emails.
