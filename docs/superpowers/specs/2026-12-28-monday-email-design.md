# Monday email: what last week brought

28 December 2026. Approved by the owner as part 4 of the one-page plan (28 Dec).

## Why

An owner rarely opens a dashboard. One short email on Monday says what the posts, the reviews and the calls did
last week, and what waits for an answer. It is the plainest reason to keep the app.

## What the owner gets

Subject: `Vibe Surf School last week: 5 posts, 2 new reviews`

> Last week at **Vibe Surf School**, 21 to 27 December:
>
> - 5 posts published
> - 2 new Google reviews (1 the week before)
> - 9 calls from Google from 17 to 23 December (7 the week before). Google sends these numbers a few days late.
> - 1 Google review to answer
>
> [Answer your reviews]
>
> To stop these emails, turn off "Email me on Mondays what last week brought" in Settings, Posts and emails.

## Rules

- **Who:** owners with the switch on. On by default, like the other emails; every plan. Not a paused workspace, and
  not one whose trial or plan has ended.
- **When:** Mondays 13:30 UTC (8:30 in New York, 14:30 in Madrid), one job, one step.
- **Which week:** Monday to Sunday just ended, in the time zone of the first owner who gets the email and has one,
  else the workspace's auto-fill zone, else UTC. The email gives the dates.
- **Posts:** counted as the monthly report counts them (a Feed and Story pair once).
- **Reviews:** the same locations the dashboard's "Needs you" card counts for an owner (every watched location, at most
  ten, the newest 50 reviews of each), so the two never disagree. One read gives new last week, new the week before, and
  waiting for an answer.
- **Calls:** Google answers for days up to a few days ago. The email takes the last seven days Google has answered and
  the seven before them, and names the days. Without fourteen answered days there is no comparison; without seven, no line.
  Two weeks of zero calls: no line either, because many listings have no phone number.
- **Google didn't answer:** one line says so, with where to fix it when it is the connection. Never a zero for "unknown".
- **Nothing to tell** (no posts, no new reviews in both weeks, no calls, nothing waiting): no email that week.
- **One button:** reviews waiting: "Answer your reviews". Otherwise, with a Google location: "Ask for a review"
  (part 3's page). Otherwise "Open Vibe Socials".
- Nothing of Google's is stored or logged; the log holds counts.

## Approaches

1. **A job of its own that reads, writes and sends, with an idempotency key a week (chosen).** One run a week, so a
   repeat within a day is stopped by the email service's key and no table or marker is needed.
2. The monthly job made general for both. Less repeated code, but it carries month markers, three run days and holds that
   a weekly email doesn't need, and it runs for the first time on new code on 1 January.
3. Adding the lines to the daily problems email. No new job, but good news would come in an email about problems.

## Left out

Numbers per platform, charts, comparisons beyond one week, directions and website clicks, a member's copy. The monthly
report has the detail.

## Cost

One background run a week and one email per owner. About five Google requests a workspace. No AI.
