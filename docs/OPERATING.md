# Operating Vibe Socials

One person runs the service, on free plans, with no paid monitoring. These emails are how the operator hears that something is wrong. Each is sent by `notifyOperator` (`app/src/server/notifications/operatorNotice.ts`): at most one email of each kind an hour for the whole service, claimed in the database; when the database does not answer within 1.5 seconds (often the very thing that is down), each server instance keeps its own hour in memory instead, so an outage can send one email per instance. It never waits more than 5 seconds, and in a customer's request it sends after the response. The one exception is `server-error`: Next waits for its hook before it answers the failed request, so that notice waits at most 0.3 seconds for the database's claim and 1 second in all, inside the failed request.

Resend's daily sending quota is shared with every customer email (password resets, sign-in confirmations, post outcomes). The hourly limit keeps the notices to a few a day; if Resend's quota email arrives, customers' resets are at risk first. They hold workspace ids, platform names, error codes, counts and route paths only, never a token, a caption or a customer's address.

## Who gets them

| Variable | Needed | What it does |
| --- | --- | --- |
| `ADMIN_EMAILS` | yes (set in production) | Comma-separated. Every address gets every notice. Also the people who may open /admin. |
| `RESEND_API_KEY` | yes | Without it no email goes at all; the notice is only a log line. |
| `SUPPORT_EMAIL` | no | Not an env var: `SUPPORT_EMAIL` in `app/src/lib/siteInfo.ts` (hello@vibesocials.wtf). Notices go there when `ADMIN_EMAILS` is empty. |
| `SENTRY_DSN` | no | Optional. With it, server errors also go to Sentry with their stack trace. Nothing depends on it. |

## The notices

| Kind | When | What to do |
| --- | --- | --- |
| `server-error` | A page, route or server action threw (`instrumentation.ts` onRequestError). Names the method, the path without its query, and the error's name, Next's digest, a Prisma code (P2002...) and the first line of its message (before "invocation", 120 characters). | Open the Vercel logs for that route at that time. If it repeats, fix and release, or roll back the last deployment. Customers see "Something went wrong on our side" with Try again. |
| `pool-refused` | The first time on a UTC day that the service's daily limit (the main pool, or the ceiling of all free posts) refuses a free post. Names the workspace, the pool's numbers and its /admin page. | Look at the workspace in /admin. Abuse: pause it. Real customers: the limits are in `app/src/lib/usageLimits.ts`, raised only as the Inngest budget allows. The ceiling has its own daily email as well. |
| `scanner-overdue` | Someone opened the dashboard while one of their posts was still `scheduled` more than 30 minutes after its time. | The scheduled-post-scanner (every 10 minutes) is not running. Check Inngest: the app is synced, the scanner is not paused, the monthly execution budget is not used up. A post more than 2 hours late is never sent late; it fails and its owner is told (below). |
| `ai-provider` | The AI provider answered 401 (our key), 403 (our project or region), 402 (our credits), a 429 for the quota or billing, or (xAI) a 400 saying the key is invalid or the credits are used up, on a caption, a photo description, Improve or a review reply. A per-minute rate limit and a 5xx are not this. | Check the key and the credits at the provider (production uses `OPENAI_API_KEY`). Customers read "AI captions aren't available right now. This is on our side." and write their own. |
| `x-access` | X refused the app itself: 402 (credits used up) or 403 `client-not-enrolled`. | Add X API credits, or check the access plan, at console.x.com. No X post goes out until then. |
| `platform-api` | A platform answered 426 (LinkedIn's retired API version) or 410 (a retired endpoint) to a post. Names the platform, the code and the status. | The platform changed its API under us. Read its changelog and update the client in `app/src/server/platforms`. Customers read "<Platform> isn't taking posts from Vibe Socials right now. This is on our side, not your account". |
| `email-cap` | The service-wide daily cap on account emails was reached: sign-up and verification emails, change-email confirmations and password resets are being skipped until 00:00 UTC. | Check Resend for a flood from one address or IP. If the traffic is real, raise `LIMIT_ACCOUNT_EMAILS_PER_DAY` in Vercel (default 80), but keep it below what the Resend plan sends a day for all email together (100 on the free plan), or upgrade Resend first. |
| `ai-new-pool` | Accounts whose email is not confirmed used up their shared daily AI allowance. | Look in /admin for a burst of new workspaces. |
| `self-check` | The daily self-check found something (below). | See each line. |

## The daily self-check

The `operator-self-check` Inngest function runs at 07:35 UTC: one step, about 62 executions a month. It emails only when a line below was crossed, all lines in one email. Thresholds are constants in `app/src/server/jobs/selfCheck.ts`.

| Line | Crossed when | What it usually means |
| --- | --- | --- |
| Overdue posts | Any post still `scheduled` more than 30 minutes after its time (count and oldest). | The scanner is not running: Inngest is down, paused or out of executions. |
| Failing platforms | A platform with at least 5 failed posts in the last 24 hours AND at least half of its attempts failed, one line per platform with its error codes (biggest first; the rest counted). | Our app was revoked, credits ran out, an endpoint was retired, or our storage cannot be read. |
| Lost connections | 3 or more connections of one platform flagged for reconnect in the last 24 hours. | The platform revoked our app or changed its sign-in. |
| Given-up posts | Any scheduled post given up in the last 24 hours (not sent on time; its owner was emailed and can use Send again). | The scanner was stopped for over 2 hours, or posts could not be handed to publishing. |
| Limit refusals | Any platform post refused by the service's daily limit in the last 24 hours. | Free use is at the limit. See the pool notice above. |

## What a scheduled post does when it is late

A post is claimed by the scanner every 10 minutes. A post whose time is more than `SEND_GIVE_UP_MS` (2 hours) ago is never sent late: it fails with `gaveUpAt` set, its owner gets the existing email ("This post was not sent. Open it in Activity and use Send again to try once more."), and Activity's Send again sends it (for 7 days). A post late by less than that is sent as usual.

## A client whose upload link takes no files

A client who reads "This upload link can't take files right now" is using a link of a workspace where no owner has confirmed their email (the limits for unconfirmed accounts apply there). Ask the owner to confirm, using Resend in the banner at the top of the page if the email is gone, or mark the workspace Exempt in /admin.

## A deletion or disconnect request

The data deletion page (`/data-deletion`) and the Privacy Policy send people who cannot help themselves to the support address. Answer within a few days.

1. **Verify the sender.** An account holder writes from the address they registered with: find the workspace in /admin (the search matches a workspace's name or an owner's email) and check the address in its Members list, which shows every member's email and role. A person who connected an account through a business's connect link has no Vibe Socials account: ask them to show the account is theirs (for example a screenshot of that platform's settings, signed in, listing Vibe Socials), and check the business and the platform they name in /admin. Never act on a request you cannot tie to the account.
2. **Someone who cannot sign in but has an account.** Guide them: reset the password with Forgot password? on the sign-in page (or Continue with Google), then Settings, Account, Delete account. If their sign-in email itself is gone, reply with what you can confirm and decide case by case; do not delete by hand in the database.
3. **A connected account to remove.** Open the workspace in /admin. Disconnect a platform lists each connected account by the name Settings shows and when it was connected (whether it came through a connect link is not recorded): match it to the request, then choose the platform and type its name. If the page is out of date (another account connected since, or nothing connected now), nothing is deleted, recorded or emailed and the page asks you to reload. This deletes what the owner's Disconnect deletes (the connection and its tokens, the post numbers read through it, an unfinished account choice, and for Google Business Profile the listing's numbers), records it under Admin actions, and emails the workspace's owners that it was disconnected at the account holder's request. Tell the person it is done, and that they can also remove Vibe Socials' access in the platform's own settings.

## What no code here can report

These services email the account owner directly. Keep those emails on and read them:

1. **Vercel**: usage and billing alerts, failed deployments, function limits.
2. **Neon**: compute hours used (the database stopped on 21-22 Nov when the free hours ran out) and storage.
3. **Resend**: sending quota and bounces. When Resend stops, none of the notices above arrive either.
