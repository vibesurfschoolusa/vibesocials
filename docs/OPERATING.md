# Operating Vibe Socials

One person runs the service, on free plans, with no paid monitoring. These emails are how the operator hears that something is wrong. Each is sent by `notifyOperator` (`app/src/server/notifications/operatorNotice.ts`): at most one email of each kind an hour, and at most four of each kind a UTC day, for the whole service, counted in the database. Only a notice that went counts toward the four: one whose send failed gives its place in the day back, so a Resend outage does not use up the day. When the database does not answer within 1.5 seconds (often the very thing that is down), each server instance keeps its own hour and its own four a day in memory instead, so an outage can send that many per instance. It never waits more than 5 seconds, and in a customer's request it sends after the response. The one exception is `server-error`: Next waits for its hook before it answers the failed request, so that notice waits at most 0.3 seconds for the database's claim and 1 second in all, inside the failed request, and it counts its day in each instance's memory only: at most one an hour for the whole service while the database answers, and at most four a day per running instance (several instances can send more than four in a day).

Every email the app sends, these included, first reads the day's email count from the database and then adds itself to it (`app/src/server/notifications/emailAllowance.ts`). Each of the two waits at most 0.2 seconds: when the database fails or does not answer in time, the email goes anyway, uncounted. So with the database down or hanging, the notice still goes, as long as Resend works.

Resend's daily sending quota is shared with every customer email (password resets, sign-in confirmations, post outcomes). One an hour and four a day of each kind keep the notices to a few a day; if Resend's quota email arrives, customers' resets are at risk first. They hold workspace ids, user ids, platform names, error codes, counts and route paths only, never a token, a caption or a customer's address.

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
| `platform-credentials` | Google or LinkedIn answered a token refresh with `invalid_client`: the platform refused Vibe Socials' own app (a wrong or rotated client secret, a deleted or disabled app), not the customer's sign-in. Names the platform and the variables. | Check the app in the platform's developer console and `GOOGLE_GBP_CLIENT_ID`/`GOOGLE_GBP_CLIENT_SECRET` or `LINKEDIN_CLIENT_ID`/`LINKEDIN_CLIENT_SECRET` in Vercel, then redeploy production. Connections are left as they are, so nobody has to reconnect once it is fixed. Customers read "<Platform> refused Vibe Socials' own sign-in, not yours. We've been told and are fixing it; there's nothing for you to do." One kind for both platforms: in one hour only the first platform's notice arrives. |
| `email-cap` | The service-wide daily cap on account emails was reached: sign-up and verification emails, change-email confirmations and password resets are being skipped until 00:00 UTC. | Check Resend for a flood from one address or IP. If the traffic is real, raise `LIMIT_ACCOUNT_EMAILS_PER_DAY` in Vercel (default 80), but keep it below `EMAIL_DAILY_LIMIT` (what the Resend plan sends a day for all email together, 100 on the free plan, which also stops at 3,000 a month), or upgrade Resend first. |
| `ai-new-pool` | Accounts whose email is not confirmed used up their shared daily AI allowance. | Look in /admin for a burst of new workspaces. |
| `security-notice-failed` | Someone confirmed a change of sign-in email, and the notice to the previous address, which carries the only undo link, did not go after three tries. Names the user id. The change itself is made. | Check Resend (the key, the day's quota, the sending domain) and the Vercel logs for `/api/auth/change-email/confirm` at that time. Security notices are never held by `EMAIL_DAILY_LIMIT`, so this is Resend or the network. If someone writes to the support address that their sign-in email was changed without them, that user id is the account to check first. |
| `storage-high` | The service's stored files are at or above 70% of `BLOB_STORAGE_LIMIT_BYTES` (default 1,000,000,000 bytes, Vercel Hobby's 1 GB). Sent by the daily self-check, and by an upload it refuses. Names the total, the ceiling and the share. | See "File storage is filling" below. Uploads to self-serve workspaces are being refused (they read "Vibe Socials' file storage is full for now ... use photos and videos already in Media, or try again later"); your own and Exempt workspaces still upload. |
| `self-check` | The daily self-check found something (below). | See each line. |

## The daily self-check

The `operator-self-check` Inngest function runs at 07:35 UTC: one step, about 62 executions a month. It emails only when a line below was crossed, all lines in one email. Thresholds are constants in `app/src/server/jobs/selfCheck.ts`. It also reads the service's stored files and sends the `storage-high` notice (its own email) when they are at or above 70% of the ceiling.

A morning with no email is the normal case, so it does not tell you that the check ran: if Inngest itself is down, paused or out of executions, the check does not run and nothing arrives either. Now and then, and whenever posts seem late, open the Inngest dashboard and look at `operator-self-check`'s runs: one each day at 07:35 UTC, Completed. A missing or failed run means Inngest is not running the app's functions, and the scanner is not running either (see `scanner-overdue` above).

| Line | Crossed when | What it usually means |
| --- | --- | --- |
| Overdue posts | Any post still `scheduled` more than 30 minutes after its time (count and oldest). | The scanner is not running: Inngest is down, paused or out of executions. |
| Failing platforms | A platform with at least 5 failed posts in the last 24 hours AND at least half of its attempts failed, one line per platform with its error codes (biggest first; the rest counted). | Our app was revoked, credits ran out, an endpoint was retired, or our storage cannot be read. |
| Lost connections | 3 or more connections of one platform flagged for reconnect in the last 24 hours. | The platform revoked our app or changed its sign-in. |
| Given-up posts | Any scheduled post given up in the last 24 hours (not sent on time; its owner was emailed and can use Send again). | The scanner was stopped for over 2 hours, or posts could not be handed to publishing. |
| Limit refusals | Any platform post refused by the service's daily limit in the last 24 hours. | Free use is at the limit. See the pool notice above. |
| Emails held or refused | Yesterday (UTC) any routine email (a post that only succeeded, a new Google review alert, a client-upload notice, a monthly report) was held, any important email was held because the day's limit was reached, or Resend refused an email for its quota (its daily 100 or its monthly 3,000 on the free plan). Every email Resend accepts counts once in one day of `EMAIL_DAILY_LIMIT` (default 100, the free plan's day); routine emails stop at 60% of it, so the rest is kept for resets, failures, approvals and these notices, which stop at the limit. Held emails are never sent later, except a monthly report: the `monthly-report-email` run of the next day (it runs on the 1st, 2nd and 3rd) sends it to the owners who did not get it, and never twice to one who did; its run summary counts emailed, held and failed. Customers still see each post in Activity, and each month's report on Reports. Nothing here counts the month: 100 every day of a 31-day month passes 3,000, and then Resend refuses all email, resets included, until the month turns. | Email is outgrowing the Resend plan. Upgrading Resend costs money, so it is the owner's decision; consider it when this line shows up more than once a week or Resend's monthly-quota email arrives. After an upgrade, set `EMAIL_DAILY_LIMIT` in Vercel to the plan's daily allowance. |

## What a scheduled post does when it is late

A post is claimed by the scanner every 10 minutes. A post whose time is more than `SEND_GIVE_UP_MS` (2 hours) ago is never sent late: it fails with `gaveUpAt` set, its owner gets the existing email ("This post was not sent. Open it in Activity and use Send again to try once more."), and Activity's Send again sends it (for 7 days). A post late by less than that is sent as usual.

## The database is down

What customers see: signing in, pages and saving fail; a page that fails shows "Something went wrong on our side" with Try again. The `server-error` notice arrives (it still goes with the database down or hanging, see the top of this page). Nothing is lost while it lasts: a scheduled post stays `scheduled`, because the scanner cannot claim it. When the database is back, the scanner sends every post that is less than 2 hours late as usual; a post more than 2 hours late is given up (see the next section): its owner gets the "This post was not sent" email and can use Send again in Activity.

What to do:

1. Open Neon's status page (linked from the Neon console) to see whether Neon itself has an incident. If it has, wait for it to end.
2. In the Neon console, look at the project's compute hours for this month. On 21-22 Nov the database stopped because the plan's hours were used up; it came back only when more hours were bought. If that is it, buying more hours (or the next plan) is the fix; that costs money, so it is the owner's decision.
3. Do not roll back the deployment: the code is not the cause, and a rollback changes nothing for the database (and has its own steps, below).
4. When it is back, open the dashboard and Activity once, then the next morning read the self-check: its "Given-up posts" line counts the posts that waited too long.

## A bad deploy

When a release breaks the live site and a fix will take longer than a rollback:

1. **Roll back in Vercel.** Project `vibesocials`, Deployments: open the last production deployment that worked (the one before the bad release), and choose Instant Rollback from its menu (or Instant Rollback on the project's overview and pick that deployment). The site serves the old deployment within seconds. No build runs, and no database migration is undone: every migration is additive (CLAUDE.md), so the old code works with the new schema.
2. **Resync Inngest right after.** Inngest keeps calling the function list from the last sync, which is the bad release's. The `Inngest sync` GitHub workflow (`.github/workflows/inngest-sync.yml`) syncs only when GitHub reports a new successful Production deployment, and a rollback makes no new deployment, so do it by hand, either way: in the Inngest dashboard open the app and press Resync; or run `curl -X PUT https://vibesocials.wtf/api/inngest`, whose answer must contain "Successfully registered". Then check in the dashboard that the functions list is the old release's (a function the bad release added is gone, a changed schedule is back).
3. **If the bad release changed how posts are published** (the `publish-to-all-platforms` function's retries, or the scanner), read the Rollback steps in `docs/STAGING_SETUP.md` first: they pause `scheduled-post-scanner` before the rollback and resume it after the resync.
4. **Undo the rollback once the fix is out.** By Vercel's documentation, after an Instant Rollback the production domains are no longer moved to new deployments: a push to `main` builds a deployment but does not make it live until the rollback is undone in Vercel (Undo Rollback on the project's overview, or Promote to Production on the fixed deployment). Check Vercel's documentation on Instant Rollback for the current steps when you do it. **Then resync Inngest by hand**, the step-2 way, and check in the Inngest dashboard that the functions list is the fixed release's. Why: the `Inngest sync` workflow runs when GitHub reports a successful Production deployment, and the push to `main` made during the rollback reports one while the domain still serves the rolled-back deployment, so that sync registered the old release's functions again; and Undo Rollback or Promote may report no new deployment, so the workflow may not run at all (check in Vercel what it reports). Do not count on the workflow here.

## File storage is filling

Every workspace's photos and videos share one Vercel Blob store. On Vercel's Hobby plan it holds 1 GB, with 10 GB of transfer and 2,000 uploads a month; past any of these Vercel makes Blob unavailable for every customer for 30 days (every upload and every post with a photo or video fails). Each workspace may hold 5 GB and a confirmed person may upload 20 GB a day, both more than the whole store, so the app keeps its own ceiling (`app/src/server/usage/storageCeiling.ts`):

- The stored total is what the database knows: every media item not deleted, plus today's (UTC) upload tokens not yet registered as media. Covers, report logos and files waiting for deletion have no size in the database and are not counted; nor are files uploaded on an earlier day and never registered (the orphan sweep deletes them after 7 days). So the real store can be somewhat larger: read Vercel's figure too.
- From 70% of `BLOB_STORAGE_LIMIT_BYTES`, an upload to a self-serve workspace is refused (the signed-in upload and the client upload link alike) and logged with `reason: "service-storage-full"`. Your own workspaces and Exempt ones are never refused. If the total cannot be read within 1 second, the upload goes through.
- `/admin` shows the total against the ceiling at the top of the list; each workspace card shows its own storage.

When the `storage-high` notice arrives:

1. Open Vercel, project `vibesocials`, Usage, and read Blob's storage, transfer and uploads this month. Transfer and the 2,000 uploads are not counted here at all.
2. In `/admin`, find the workspaces with the most storage. Abuse (a throwaway account filling the store): pause the workspace. Media nobody posted is never removed by retention, so a real customer can free space by deleting unused media on the Media page.
3. If the use is real, a paid Vercel plan holds more. That costs money, so it is the owner's decision; consider it once the notice comes more than once a month, and before billing is switched on (below). After moving, set `BLOB_STORAGE_LIMIT_BYTES` in Vercel (Production) to the plan's included storage in bytes (for example `5000000000` for 5 GB) and redeploy. An empty or unreadable value means 1,000,000,000.

## A client whose upload link takes no files

A client who reads "This upload link can't take files right now" is using a link of a workspace where no owner has confirmed their email (the limits for unconfirmed accounts apply there). Ask the owner to confirm, using Resend email in the banner at the top of the page if the email is gone, or mark the workspace Exempt in /admin.

## When a platform approves Vibe Socials (or refuses again)

TikTok (Direct Post audit), LinkedIn (Community Management API, Standard tier) and Pinterest (Standard access) are still reviewing the app. One file says so: `app/src/lib/platformApproval.ts`. Every "still reviewing" text reads it, so one line per platform updates them all (with the test pin and the Help snapshot below): the note on /help and on the Settings > Connections card, the note under the client connect link in Settings, the note in the email an owner gets when a client connects, and the dashboard's first step (it names only platforms that connect right away). For TikTok also Create's line "TikTok refused your last post because your TikTok account is public...": it never shows once TikTok has approved, whatever an earlier post was refused for. For Pinterest also the Privacy page's Pinterest paragraph, the "Test mode" line on the Settings card and on the client's /c page, and the photos-only rule.

Releases go through the lead's usual steps (feature branch, CI green, fast-forward `main`, production deployment, check the live site).

### TikTok approves

1. The change, three places in one commit: (a) in `app/src/lib/platformApproval.ts`, remove `"tiktok"` from `STILL_REVIEWING` (it becomes `["linkedin"]`); (b) in `app/src/lib/platformApproval.test.ts`, change the approval-day pin ("TikTok and LinkedIn are reviewing today, as STILL_REVIEWING lists") to the new list and its title to match; (c) refresh the Help snapshot from `app/` with `DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5499/unused" npx vitest run src/app/publicPagesBillingOff.test.ts -u` and check that the only change in `app/src/app/__snapshots__/publicPagesBillingOff.test.ts.snap` is the TikTok note gone from Help. Every other test follows the list. Release it once CI is green. TikTok lifts the private-account rule on its side, and Create already offers the privacy choices TikTok's `creator_info` returns, with none chosen in advance, as TikTok's Content Sharing Guidelines require.
2. Check on the live site: /help's TikTok section has no review note; Settings > Connections shows no review note on an unconnected TikTok card; the client connect link's note no longer names TikTok; post one video to a public TikTok account, choose who can view it, and see it go out; on a connected TikTok card press Switch account and see that the steps no longer ask for a private account (no "Sign in with your private TikTok account", no "must be set to Private"), then press Cancel.
3. Privacy page: it does not mention TikTok's review, so its date stays.
4. Sales kit (`docs/sales-kit-2026-11`, kept outside git in the main folder): `onboarding-checklist.md` ("Not offered yet. TikTok's review and Pinterest's approval are both in progress..."), `outreach-messages.md` ("TikTok is approving our app now..."), `README.md` ("TikTok and Pinterest are promised as 'included when approved'"), and the one-page offer `offer-one-page.html` ("TikTok and Pinterest are in approval with those platforms now..."; make the offer PDF again from it). Offer TikTok to clients who were told it would join.
5. Write the date into `docs/TIKTOK_SETUP.md` under "Getting Production Approval".

TikTok refuses again: change nothing in code (TikTok stays in the list). Record the reasons in `docs/TIKTOK_SETUP.md` and submit again.

### LinkedIn approves (Standard tier)

1. The change, three places in one commit: (a) in `app/src/lib/platformApproval.ts`, remove `"linkedin"` from `STILL_REVIEWING` (it becomes `["tiktok"]`, or `[]` once TikTok has approved too; with none left the connect link shows no note at all); (b) in `app/src/lib/platformApproval.test.ts`, change the approval-day pin ("TikTok and LinkedIn are reviewing today, as STILL_REVIEWING lists") to the new list and its title to match; (c) refresh the Help snapshot from `app/` with `DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5499/unused" npx vitest run src/app/publicPagesBillingOff.test.ts -u` and check that the only change in `app/src/app/__snapshots__/publicPagesBillingOff.test.ts.snap` is the LinkedIn note gone from Help. Every other test follows the list. Release it once CI is green.
2. Check on the live site: /help's LinkedIn section has no note asking people to write to support; the client connect link's note no longer names LinkedIn; the dashboard of a workspace with nothing connected names LinkedIn among the platforms that connect right away; connect a client's company page (not one run by the LinkedIn app's own team) and post one photo to it.
3. Privacy page: it does not mention LinkedIn's review, so its date stays.
4. Sales kit: `onboarding-checklist.md` ("LinkedIn's review of the app is still open...").
5. Write the date into `docs/LINKEDIN_SETUP.md` under "Standard tier".

LinkedIn refuses again: change nothing in code. Record the reasons in `docs/LINKEDIN_SETUP.md` and request Standard tier again.

### Pinterest approves (Standard access)

1. The change: in Vercel (project `vibesocials`, Production) remove `PINTEREST_API_ENV`. Pinterest counts as reviewing exactly while that variable is `sandbox`.
2. The Privacy page's Pinterest paragraph changes with it (no test area; the Pins' views, saves and clicks are read), so move the date to that day in exactly three places: `PRIVACY_LAST_UPDATED` in `app/src/lib/legalLastUpdated.ts`, the day it pins on purpose in `app/src/lib/legalLastUpdated.test.ts` ("is the date of the policy's last change"), and the Privacy snapshot, refreshed from `app/` with `DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5499/unused" npx vitest run src/app/publicPagesBillingOff.test.ts -u` (check that the only change in `app/src/app/__snapshots__/publicPagesBillingOff.test.ts.snap` is the date). `app/src/app/privacy/page.test.ts` reads the constant, so it needs no change. Remove the variable first, then release that commit: its production deployment is the redeploy the variable needs. If there is nothing to release, redeploy production by hand, and still release the date the same day.
3. In the Inngest dashboard run the Connection Health Sweep (`connection-health-sweep`) once, or wait for 04:45 UTC. It marks every Pinterest connection made in test mode for reconnecting, without calling Pinterest, so customers see Reconnect and owners get the reconnect email.
4. Reconnect Pinterest in Settings and choose the board.
5. If Reconnect is refused as a different account: it is not yet known whether Pinterest gives an account the same id in its sandbox as live. In Settings, use Switch account on the Pinterest card instead (it disconnects the test-mode connection and connects the account you sign in with). A client who connected through a connect link cannot switch on /c: the owner disconnects Pinterest in Settings, then sends the client a new connect link (Settings, Client connect link, Replace link). Write down in `docs/PINTEREST_SETUP.md` which of the two happened.
6. Check on the live site: /help's Pinterest section has no note; the Settings card and /c show no "Test mode" line; the Privacy page shows the new paragraph and the new date; publish one photo Pin and one short video Pin and open both on pinterest.com signed out; after the next daily numbers run, the photo Pin's numbers show on its post.
7. Check the dashboard of a workspace with nothing connected: its first step now names Pinterest among the platforms that connect right away.
8. Sales kit: `onboarding-checklist.md`, `README.md` and `offer-one-page.html` (the same lines as TikTok's; make the offer PDF again).
9. Write the date into `docs/PINTEREST_SETUP.md` under "Status".

Pinterest refuses again: keep `PINTEREST_API_ENV=sandbox`, change nothing in code. Record the reasons in `docs/PINTEREST_SETUP.md` and request the upgrade again (one request can be open at a time).

## Switching billing on (and off)

Today billing is off: `BILLING_ENABLED` is `"false"` in production and the Stripe variables hold the sandbox's keys and prices. With billing off nobody is offered a plan and no trial is written; only an owner whose workspace already has a plan or a Stripe customer sees Manage plan.

### The variables (Vercel, project `vibesocials`, Production)

| Variable | What it does |
| --- | --- |
| `BILLING_ENABLED` | Billing is on exactly when this is `"true"`. The Terms, Privacy and Register pages are built at deploy time, so a change takes effect with the next deployment. |
| `BILLING_TRIAL_DAYS` | Days of free trial for a person's first workspace made with billing on. Whole number, 1 to 90; unset or invalid means 14. |
| `STRIPE_SECRET_KEY` | Stripe's secret key (`sk_live_...` for live). While it is set, deleting a workspace or an account cancels its plans first and Manage plan opens the customer portal, whatever `BILLING_ENABLED` says. |
| `STRIPE_WEBHOOK_SECRET` | The signing secret (`whsec_...`) of the webhook endpoint below. With it and the secret key set, the webhook handles events, billing on or off; without either, the endpoint answers 404. |
| `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO` | Each plan's monthly Stripe price id. One id, or several separated by commas: the first is the one a new checkout uses and Settings shows, the others are older prices whose subscribers are still recognised. A plan without a price is not offered. |
| `STRIPE_PRICE_STARTER_YEARLY`, `STRIPE_PRICE_GROWTH_YEARLY`, `STRIPE_PRICE_PRO_YEARLY` | The same for the yearly prices. Optional: a plan without one is offered monthly only. An id listed under two variables is a mistake, is logged as an error and maps to no plan. |
| `NEXTAUTH_URL` | Already set. The address the trial and failed-payment emails link to. |
| `ADMIN_EMAILS` | Already set. A workspace with an operator (a confirmed address on this list) among its owners is billed by hand while the operator stays an owner, flagged Exempt or not: it is offered no plan, checkout refuses it, its trial or plan never counts as ended (posting, the client links and the monthly report email carry on after the trial date) and it gets no trial emails. The moment the last operator stops being an owner, its own trial date or plan counts again. Any owner can make a member an owner without asking, so once billing is on, never stay a member of a self-serve (paying) customer's workspace: if they promote you, their workspace stops being billed. Help them from your own account in their workspace only while needed, then leave it in Settings, Team. |

The plan buttons and the trial emails need all of these at once: `BILLING_ENABLED` `"true"`, both Stripe secrets, and at least one monthly price.

### The webhook endpoint

In Stripe (live mode), Developers, Webhooks, add an endpoint:

- URL: `https://vibesocials.wtf/api/webhooks/stripe`
- API version `2026-10-28.endive` (the version the app pins in `app/src/server/billing/stripeApi.ts`), with **Snapshot** payloads, not Thin. A thin event is logged as an error and ignored.
- Events, exactly the ones `app/src/server/billing/stripeWebhook.ts` acts on:
  - `checkout.session.completed`: the plan bought at checkout.
  - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`: every change of plan, card trial, renewal and cancel. The handler syncs on any `customer.subscription.` event, so `customer.subscription.paused`, `customer.subscription.resumed` and `customer.subscription.trial_will_end` may be added and do no harm.
  - `invoice.paid`: the only event that records the payment (`planPaidAt`). Without it no workspace ever counts as paid: paying customers stay inside the free pools and the 15 posts a day per person, and their Plan section says "Until the first payment..." for good.
  - `invoice.payment_failed`: emails the owners that the card failed.

Copy the endpoint's signing secret into `STRIPE_WEBHOOK_SECRET`.

### Switching on, in this order

0. **Leave Vercel's Hobby plan first.** Hobby is for non-commercial use, and its Blob store holds 1 GB for every workspace together, while the plans promise 2, 5 and 15 GB each. Moving to a paid Vercel plan costs money and is the owner's decision; it comes before charging anyone. Then raise `BLOB_STORAGE_LIMIT_BYTES` (see "File storage is filling").
1. **Prices.** In live mode create the three plans' prices ($19, $39 and $79 a month; yearly ones if offered). In Settings, Billing, Customer portal, save the portal settings once in live mode, allowing customers to cancel and to switch between the plans' prices (Settings tells owners to switch plans there).
2. **Keys and prices in Vercel.** Set `STRIPE_SECRET_KEY` to the live secret key and the six price variables to the live price ids.
3. **Webhook.** Add the endpoint above and set `STRIPE_WEBHOOK_SECRET`.
4. **Sandbox links.** Before setting `BILLING_ENABLED` to `"true"`: in the /admin list, find every workspace marked "Stripe linked" (a Stripe customer or subscription is stored, from the sandbox tests); open it, check on its page ("Has a Stripe customer", "Has a Stripe subscription") that it is a test, and press Clear the Stripe link (type `clear`; the old ids are kept in Admin actions). It clears the Stripe ids and the plan Stripe wrote, and keeps the trial date. The app never clears a link on its own: when Stripe cannot find a stored customer or subscription, checkout, Manage plan and deleting the workspace refuse, and the owner is asked to write to the support address.
5. **Free workspaces.** A workspace is billed by hand (offered no plan, refused at checkout, never stopped for an ended trial or plan, sent no trial emails, left out of the free pools) only while it is marked Exempt in /admin or an operator is among its owners. Mark Exempt every done-for-you client's workspace that is to stay free, including the ones an operator owns today: once the client takes it over and no operator is an owner, an unmarked workspace is offered the plans, and if its trial date has passed it stops posting at once.
6. **Billing on.** Set `BILLING_ENABLED` to `"true"` (and `BILLING_TRIAL_DAYS` if not 14), then redeploy production.

### Check it live

Stripe's test clocks need a customer created on the clock, and the app makes its own customers, so test through the app instead. Do it in the sandbox first if the keys there are still at hand (card 4242 4242 4242 4242), then once in live mode with a real card:

1. Sign in as an account that is not on `ADMIN_EMAILS` (the operator's own workspaces are never offered a plan), in a workspace with no trial running (made while billing was off, or whose trial has ended). A plan bought during a trial is not charged until the trial ends, so no `invoice.paid` would arrive.
2. Settings, Plan shows the plans. Choose Starter, pay, and come back to "Thanks. Your plan appears here within a minute."
3. In Stripe, the endpoint's deliveries for `checkout.session.completed`, `customer.subscription.created` and `invoice.paid` all answered 200. Settings, Plan reads "Starter plan, renews ..." and no longer says "Until the first payment...".
4. Manage plan opens the portal. Cancel the plan there, then refund the payment in Stripe (Payments, the payment, Refund). A refund alone does not cancel the plan.

### Switching off again

Set `BILLING_ENABLED` to `"false"` and redeploy. The plan buttons, the trial emails and the trial for new workspaces stop. Keep both Stripe secrets set while any subscription is live: Stripe goes on charging until each plan is cancelled, the webhook keeps the plan columns true, Manage plan stays, and deleting a workspace still cancels its plan first. With billing off every workspace that is not exempt counts toward the free pools again, paying or not, so tell paying customers, or cancel their plans in Stripe.

Never put another Stripe account's keys in while real customers have plans. Under the other account their stored ids name nothing: checkout, Manage plan and deleting refuse those workspaces, the webhook no longer hears about their plans, and the old account goes on charging them. Moving to a new Stripe account (for example the LLC's) is a migration to plan first, not a key swap.

## A deletion or disconnect request

The data deletion page (`/data-deletion`) and the Privacy Policy send people who cannot help themselves to the support address. Answer within a few days.

1. **Verify the sender.** An account holder writes from the address they registered with: find the workspace in /admin (the search matches a workspace's name or an owner's email) and check the address in its Members list, which shows every member's email and role. A person who connected an account through a business's connect link has no Vibe Socials account: ask them to show the account is theirs (for example a screenshot of that platform's settings, signed in, listing Vibe Socials), and check the business and the platform they name in /admin. Never act on a request you cannot tie to the account.
2. **Someone who cannot sign in but has an account.** Guide them: reset the password with Forgot password? on the sign-in page (or Continue with Google), then Settings, Account, Delete account. If their sign-in email itself is gone, reply with what you can confirm and decide case by case; do not delete by hand in the database.
3. **A connected account to remove.** Open the workspace in /admin. Disconnect a platform lists each connected account by the name Settings shows and when it was connected (whether it came through a connect link is not recorded): match it to the request, then choose the platform and type its name. If the page is out of date (another account connected since, or nothing connected now), nothing is deleted, recorded or emailed and the page asks you to reload. This deletes what the owner's Disconnect deletes (the connection and its tokens, the post numbers read through it, an unfinished account choice, and for Google Business Profile the listing's numbers), records it under Admin actions, and emails the workspace's owners that it was disconnected at the account holder's request. Tell the person it is done, and that they can also remove Vibe Socials' access in the platform's own settings.

**Access withdrawn at the platform.** Every removal (the owner's Disconnect, Switch account, the /admin Disconnect, deleting a workspace, deleting an account) also asks Google (for YouTube and Google Business Profile) and TikTok to withdraw the app's access, right after the delete, with a 5-second limit and no retry; Meta, LinkedIn, Pinterest and X get no such call. A Google withdrawal ends every Google token of the app for that Google account, and a TikTok one ends the app's access to that TikTok account, so it is skipped while another live connection may use the same account: for Google, any YouTube or Business Profile connection in the same workspace, connected by the same person, or of the same channel or Business Profile account; for TikTok, the same TikTok account in any workspace. A connection made through a client's connect link is saved in the link creator's name but is the client's Google account, so it carries `viaConnectLink: true` in its metadata (set by every save from how that sign-in came; an owner's Reconnect or Switch account drops it), and the "same person" rule holds only between connections without it: a client's link-made YouTube or Business Profile is revoked on removal even though the agency owner has Google connections in other workspaces, and a link-made connection in another workspace does not keep the owner's own grant. The workspace and same-account rules still hold for link-made connections, so one in the same workspace, or of the same channel or Business Profile account, still keeps the grant. Connections made through a link before R101 (December 2026) have no mark and count as the creator's, so their revoke is still skipped while the creator has another Google connection; the client can remove the access themselves (below). The same check runs again right before each call, so a Switch account back to the same account that saved in the meantime is not revoked either. Deleting an account decides before its connections pass to the heirs, so a connection that passes counts as the same person's. The check cannot see one Google account used by two Vibe Socials people (for example a client who connected through an agency's link and also has their own account): if a person connected the same Google account in two places, disconnecting one may require reconnecting the other. A stored token that cannot be opened is not revoked; the removal goes ahead. A skip logs `revoke skipped: grant may be shared` and a failure logs `[revokeAtPlatform]` (ids only, never a token); neither changes the removal. Removing a YouTube connection also removes the YouTube video ids and links from the workspace's post history in the same transaction; the results stay, shown as published without a link. The daily Connection Health Sweep (step `clear-removed-youtube-links`) clears, up to 2,000 a day, any YouTube result whose connection is gone and still holds an id or link, such as those removed before this rule; its count is `clearedYouTubeLinks` in the sweep's summary. When a withdrawal was skipped or failed, or for the other platforms, the person can always remove Vibe Socials themselves: Google at myaccount.google.com/permissions (Google Account, Security, Your connections to third-party apps and services), TikTok in the TikTok app's Settings and privacy, Security and permissions, where its connected apps are listed.

## What no code here can report

These services email the account owner directly. Keep those emails on and read them. The service runs on their free plans, and each has a wall; what an upgrade costs, and whether to pay it, is the owner's decision, not the code's.

1. **Vercel** (Hobby): usage and billing alerts, failed deployments, function limits. Blob holds 1 GB, with 10 GB of transfer and 2,000 uploads a month; past any of them Blob is unavailable for every customer for 30 days. Functions have a monthly CPU allowance too. Watch: Vercel, project `vibesocials`, Usage. The app counts only Blob storage (`storage-high`, above). Consider a paid plan before billing is switched on (Hobby is for non-commercial use), or when Usage nears any Blob figure.
2. **Neon**: compute hours used (the database stopped on 21-22 Nov when the free hours ran out) and storage.
3. **Inngest** (Free): 50,000 executions a month (each run and each step); at the quota Inngest pauses every function: scheduled posts stop going out, retries and the daily jobs stop, this self-check included. Nothing here reports the month's use. Watch: the Inngest dashboard's usage page, weekly. When the month looks short, consider the paid plan before the quota is reached; if it was reached, posts more than 2 hours late are given up when it resumes (see "What a scheduled post does when it is late").
4. **Resend** (free): 100 emails a day AND 3,000 a month, for all email together, and bounces. The app counts the day (`EMAIL_DAILY_LIMIT`) but not the month. When Resend stops, none of the notices above arrive either. Watch: Resend's dashboard, Usage; consider a paid plan when the "Emails held or refused" line repeats or the monthly quota email arrives.
