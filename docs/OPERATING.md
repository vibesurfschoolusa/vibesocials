# Operating Vibe Socials

One person runs the service, on free plans, with no paid monitoring. These emails are how the operator hears that something is wrong. Each is sent by `notifyOperator` (`app/src/server/notifications/operatorNotice.ts`): at most one email of each kind an hour, and at most four of each kind a UTC day, for the whole service, counted in the database. Only a notice that went counts toward the four: one whose send failed gives its place in the day back, so a Resend outage does not use up the day. When the database does not answer within 1.5 seconds (often the very thing that is down), each server instance keeps its own hour and its own four a day in memory instead, so an outage can send that many per instance. It never waits more than 5 seconds, and in a customer's request it sends after the response. The one exception is `server-error`: Next waits for its hook before it answers the failed request, so that notice waits at most 0.3 seconds for the database's claim and 1 second in all, inside the failed request, and it counts its day in each instance's memory only: at most one an hour for the whole service while the database answers, and at most four a day per running instance (several instances can send more than four in a day).

Every email the app sends, these included, first reads the day's email count from the database and then adds itself to it (`app/src/server/notifications/emailAllowance.ts`). Each of the two waits at most 0.2 seconds: when the database fails or does not answer in time, the email goes anyway, uncounted. So with the database down or hanging, the notice still goes, as long as Resend works.

Resend's daily sending quota is shared with every customer email (password resets, sign-in confirmations, post outcomes). One an hour and four a day of each kind keep the notices to a few a day; if Resend's quota email arrives, customers' resets are at risk first. They hold workspace ids, user ids, platform names, error codes, counts and route paths only, never a token, a caption or a customer's address. One operator email is the exception: the free-post ceiling's own daily email (`app/src/server/notifications/freeRunCeilingEmail.ts`, see `pool-refused` below) lists the owners with the most free posts that day by their email address, so Resend keeps those addresses for its 30 days.

## Who gets them

| Variable | Needed | What it does |
| --- | --- | --- |
| `ADMIN_EMAILS` | yes (set in production) | Separated by commas, semicolons or spaces. Every address gets every notice. Also the people who may open /admin. An operator who changes their sign-in email to an address not listed here stops being an operator once they open the confirmation link: no /admin, and the workspaces they own fall under the free limits, until the new address is added here and production is redeployed. Settings, Account warns them when they ask for the link, and the `operator-email-changed` notice goes to these addresses when the change is made. Before adding an address, ask its owner to set a new password with Forgot password: if someone else signed up with that address first, this replaces the password they chose and signs them out. If no email arrives, they may have no account yet: add the address, then have them sign up and use Forgot password. |
| `RESEND_API_KEY` | yes | Without it no email goes at all; the notice is only a log line. |
| `SUPPORT_EMAIL` | no | Not an env var: `SUPPORT_EMAIL` in `app/src/lib/siteInfo.ts` (hello@vibesocials.wtf). Notices go there when `ADMIN_EMAILS` is empty. |
| `SENTRY_DSN` | no | Optional. With it, server errors also go to Sentry with their stack trace. Nothing depends on it. |

Workspace limits: an operator (an `ADMIN_EMAILS` address, verified) can own and create any number of workspaces; everyone else can own at most 25 (`MAX_OWNED_WORKSPACES` in `app/src/app/api/workspaces/route.ts`) and create at most 30 in 30 days, deleted ones included, and no setting, column or /admin control raises either: the first refusal tells them to delete a workspace they no longer use, the second when they can create again.

## The notices

| Kind | When | What to do |
| --- | --- | --- |
| `server-error` | A page, route or server action threw (`instrumentation.ts` onRequestError). Names the method, the path without its query, and the error's name, Next's digest, a Prisma code (P2002...) and the first line of its message (before "invocation", 120 characters). | Open the Vercel logs for that route at that time. If it repeats, fix and release, or roll back the last deployment. Customers see "Something went wrong on our side" with Try again. |
| `pool-refused` | The first time on a UTC day that the service's daily limit (the main pool, or the ceiling of all free posts) refuses a free post. Names the workspace, the pool's numbers and its /admin page. | Look at the workspace in /admin. Abuse: pause it. Real customers: the limits are in `app/src/lib/usageLimits.ts`, raised only as the Inngest budget allows. The ceiling has its own daily email as well. |
| `scanner-overdue` | Someone opened the dashboard while one of their posts was still `scheduled` more than 30 minutes after its time. | The scheduled-post-scanner (every 10 minutes) is not running. Check Inngest: the app is synced, the scanner is not paused, the monthly execution budget is not used up. A post more than 2 hours late is never sent late; it fails and its owner is told (below). |
| `ai-provider` | The AI provider answered 401 (our key), 403 (our project or region), 402 (our credits), a 429 for the quota or billing, (xAI) a 400 saying the key is invalid or the credits are used up, or a 404 or 400 saying the model does not exist (a mistyped or retired `XAI_TEXT_MODEL`, `XAI_VISION_MODEL`, `OPENAI_TEXT_MODEL` or `OPENAI_VISION_MODEL`), or a 400 saying the model does not take a setting the app sends it (OpenAI's `unsupported_parameter` or `unsupported_value`, such as `max_tokens` or a temperature on a reasoning model); for a model the notice names the model and the setting, on a caption, a photo description, Improve or a review reply. A per-minute rate limit and a 5xx are not this. | Check the key and the credits at the provider (production uses `OPENAI_API_KEY`), or for a model, set the named setting to a model the provider offers or remove it to use the default (see Settings below), then redeploy. If the model is the right one and refuses a setting, the provider's words are in the Vercel log for that route: `app/src/lib/llm.ts` (`chatCompletionSettings`) needs updating for it. Customers read "AI captions aren't available right now. This is on our side." and write their own. |
| `ai-writing-model` | OpenAI refused the model that writes captions, Improve and Adapt texts and review replies (`OPENAI_WRITING_MODEL`): it does not know it, our key may not use it, or it does not take a setting the app sends. The text or vision model wrote the text instead, so customers still get one, less well. | Set `OPENAI_WRITING_MODEL` to a model our key can use, or remove it to use the default, then redeploy. If the model is the right one and refuses a setting, `app/src/lib/llm.ts` (`chatCompletionSettings`) needs updating for it. |
| `x-access` | X refused the app itself: 402 (credits used up) or 403 `client-not-enrolled`. | Add X API credits, or check the access plan, at console.x.com. No X post goes out until then. |
| `platform-api` | A platform answered 426 (LinkedIn's retired API version) or 410 (a retired endpoint) to a post. Names the platform, the code and the status. | The platform changed its API under us. Read its changelog and update the client in `app/src/server/platforms`. Customers read "<Platform> isn't taking posts from Vibe Socials right now. This is on our side, not your account". |
| `platform-credentials` | Google or LinkedIn answered a token refresh with `invalid_client`: the platform refused Vibe Socials' own app (a wrong or rotated client secret, a deleted or disabled app), not the customer's sign-in. Names the platform and the variables. | Check the app in the platform's developer console and `GOOGLE_GBP_CLIENT_ID`/`GOOGLE_GBP_CLIENT_SECRET` or `LINKEDIN_CLIENT_ID`/`LINKEDIN_CLIENT_SECRET` in Vercel, then redeploy production. Connections are left as they are, so nobody has to reconnect once it is fixed. Customers read "<Platform> refused Vibe Socials' own sign-in, not yours. We've been told and are fixing it; there's nothing for you to do." One kind for both platforms: in one hour only the first platform's notice arrives. |
| `email-cap` | The service-wide daily cap on account emails was reached: sign-up and verification emails, change-email confirmations and password resets are being skipped until 00:00 UTC. | Check Resend for a flood from one address or IP. If the traffic is real, raise `LIMIT_ACCOUNT_EMAILS_PER_DAY` in Vercel (default 60; password resets stop at half of it), but keep it well below 80% of `EMAIL_DAILY_LIMIT` (what the Resend plan sends a day for all email together, 100 on the free plan, which also stops at 3,000 a month), because failure and approval emails stop at that 80%, or upgrade Resend first. |
| `ai-new-pool` | Accounts whose email is not confirmed used up their shared daily AI allowance. | Look in /admin for a burst of new workspaces. |
| `security-notice-failed` | Someone confirmed a change of sign-in email, and the notice to the previous address, which carries the only undo link, did not go after three tries. Names the user id. The change itself is made. | Check Resend (the key, the day's quota, the sending domain) and the Vercel logs for `/api/auth/change-email/confirm` at that time. Security notices are never held by `EMAIL_DAILY_LIMIT`, so this is Resend or the network. If someone writes to the support address that their sign-in email was changed without them, that user id is the account to check first. |
| `operator-email-changed` | An operator (a confirmed `ADMIN_EMAILS` address) confirmed a change of sign-in email to an address that is not in `ADMIN_EMAILS`. Names the user id. Settings warned them when they asked for the link. | That account is no longer an operator: no /admin, and the workspaces it owns that aren't marked Exempt fall under the free limits. If the change was meant, add the new sign-in address (find it with the by-id account query under "Requests about a person's information", step 2, using the user id the notice names) to `ADMIN_EMAILS` in Vercel and redeploy production. If it was not, the previous address has the undo link (72 hours). |
| `storage-high` | The service's stored files are at or above 70% of `BLOB_STORAGE_LIMIT_BYTES` (default 1,000,000,000 bytes, Vercel Hobby's 1 GB). Sent by the daily self-check, by an upload it refuses, and by an upload to your own or an Exempt workspace (never refused) that takes the total to 70% or more. Names the total, the ceiling and the share. | See "File storage is filling" below. Uploads to self-serve workspaces are being refused (they read "Vibe Socials' file storage is full for now ... use photos and videos already in Media, or try again later"); your own and Exempt workspaces still upload. |
| `storage-unmeasured` | The daily self-check (07:35 UTC) found no finished measurement in 48 hours of the file store, or none at all. Names when it was last measured. | Uploads are not held back by the storage ceiling until the store is measured again. Open Inngest and look at `orphan-blob-sweep`'s runs (daily, 00:01 UTC): it measures only when it finishes listing every file, so check whether it ran, ran out of time or could not list storage (its log says which). |
| `youtube-uploads-high` | The upload that reaches 80% of the day's YouTube uploads (`YOUTUBE_DAILY_UPLOAD_LIMIT`, default 100, for every client together) since midnight Pacific. Once a day. Names the count and the limit. | See "YouTube's daily allowances" below. |
| `youtube-upload-waiting` | A YouTube post has to wait for midnight Pacific: the day's uploads are used up, or Google refused an upload for its quota. Names the limit and when the uploads come back. | See "YouTube's daily allowances" below. Customers' YouTube posts wait; one that has to wait three times fails with "YouTube's daily limit is still reached. Retry this platform later." |
| `youtube-units-high` | The YouTube units the app counted since midnight Pacific passed 8,000 of the 10,000. Once a day. | See "YouTube's daily allowances" below. |
| `self-check` | The daily self-check found something (below). | See each line. |

## The daily self-check

The `operator-self-check` Inngest function runs at 07:35 UTC: one step, about 62 executions a month. It emails only when a line below was crossed, all lines in one email. Thresholds are constants in `app/src/server/jobs/selfCheck.ts`. It also reads the service's stored files and sends the `storage-high` notice (its own email) when they are at or above 70% of the ceiling, or the `storage-unmeasured` notice (its own email) when the store has no measurement under 48 hours old.

A morning with no email is the normal case, so it does not tell you that the check ran: if Inngest itself is down, paused or out of executions, the check does not run and nothing arrives either. Now and then, and whenever posts seem late, open the Inngest dashboard and look at `operator-self-check`'s runs: one each day at 07:35 UTC, Completed. A missing or failed run means Inngest is not running the app's functions, and the scanner is not running either (see `scanner-overdue` above).

| Line | Crossed when | What it usually means |
| --- | --- | --- |
| Overdue posts | Any post still `scheduled` more than 30 minutes after its time (count and oldest). | The scanner is not running: Inngest is down, paused or out of executions. |
| Failing platforms | A platform with at least 5 failed posts in the last 24 hours AND at least half of its attempts failed, one line per platform with its error codes (biggest first; the rest counted). | Our app was revoked, credits ran out, an endpoint was retired, or our storage cannot be read. |
| Lost connections | 3 or more connections of one platform flagged for reconnect in the last 24 hours. | The platform revoked our app or changed its sign-in. |
| Given-up posts | Any scheduled post given up in the last 24 hours (not sent on time; its owner was emailed and can use Send again). | The scanner was stopped for over 2 hours, or posts could not be handed to publishing. |
| Limit refusals | Any platform post refused by the service's daily limit in the last 24 hours. | Free use is at the limit. See the pool notice above. |
| Emails held or refused | Yesterday (UTC) any routine email (a post that only succeeded, a new Google review alert, a client-upload notice, a new-member notice, a monthly report, a Monday email) was held, any important email was held because its share of the day was used, or Resend refused an email for its quota (its daily 100 or its monthly 3,000 on the free plan). Every email Resend accepts counts once in one day of `EMAIL_DAILY_LIMIT` (default 100, the free plan's day); routine emails stop at 60% of it, other important ones (failures, approvals, reconnects, digests) at 80%, and the last 20% is kept for account emails, payment emails and these notices, which stop at the limit. Security notices are never held. Held emails are never sent later, except a monthly report: the `monthly-report-email` run of the next day (it runs on the 1st, 2nd and 3rd) sends it to the owners who did not get it, and never twice to one who did (one Resend refused for good, such as an address it will not deliver to, counts as failed and is not tried again); its run summary counts emailed, held and failed. Customers still see each post in Activity, and each month's report on Reports. Nothing here counts the month: 100 every day of a 31-day month passes 3,000, and then Resend refuses all email, resets included, until the month turns. | Email is outgrowing the Resend plan. Upgrading Resend costs money, so it is the owner's decision; consider it when this line shows up more than once a week or Resend's monthly-quota email arrives. After an upgrade, set `EMAIL_DAILY_LIMIT` in Vercel to the plan's daily allowance. The line ends with the limit in force ("now 100"), so a change that did not take effect shows. |
| Settings | `NEXTAUTH_URL` is missing or not an `https://` address, or `PINTEREST_API_ENV` is not a mode (it names the value). | A setting in Vercel is wrong: see Settings below for what to set. |
| Pinned versions | An entry of "Pinned versions" below ends within 60 days, or has ended (the OpenAI one only while a retiring model is in use). One line per entry: what, the date, the days left and what to change. | An API version or AI model is about to stop working: change it before the date (see "Pinned versions"). |
| Token key | Any saved sign-in that `TOKEN_ENCRYPTION_KEY` can't open (the count, per platform). Every morning until each is reconnected or removed. | The key was changed, removed or mistyped: put the old key back, or each of these connections needs a Reconnect (see "The token key changed or was lost"). With the key unchanged, a count of 1 is one damaged value: that connection needs a Reconnect. |

## What a scheduled post does when it is late

A post is claimed by the scanner every 10 minutes. A post whose time is more than `SEND_GIVE_UP_MS` (2 hours) ago is never sent late: it fails with `gaveUpAt` set, its owner gets the existing email ("This post was not sent. Open it in Activity and use Send again to try once more."), and Activity's Send again sends it (for 7 days). A post late by less than that is sent as usual.

## The database is down

What customers see: signing in, pages and saving fail; a page that fails shows "Something went wrong on our side" with Try again. The `server-error` notice arrives (it still goes with the database down or hanging, see the top of this page). Nothing is lost while it lasts: a scheduled post stays `scheduled`, because the scanner cannot claim it. When the database is back, the scanner sends every post that is less than 2 hours late as usual; a post more than 2 hours late is given up (see "What a scheduled post does when it is late" above): its owner gets the "This post was not sent" email and can use Send again in Activity.

What to do:

1. Open Neon's status page (linked from the Neon console) to see whether Neon itself has an incident. If it has, wait for it to end.
2. In the Neon console, look at the project's compute hours for this month. On 21-22 Nov the database stopped because the plan's hours were used up; it came back only when more hours were bought. If that is it, buying more hours (or the next plan) is the fix; that costs money, so it is the owner's decision.
3. Do not roll back the deployment: the code is not the cause, and a rollback changes nothing for the database (and has its own steps, below).
4. When it is back, open the dashboard and Activity once, then the next morning read the self-check: its "Given-up posts" line counts the posts that waited too long.

## A bad deploy

When a release breaks the live site and a fix will take longer than a rollback:

1. **Roll back in Vercel.** Project `vibesocials`, Deployments: open the last production deployment that worked (the one before the bad release), and choose Instant Rollback from its menu (or Instant Rollback on the project's overview and pick that deployment). The site serves the old deployment within seconds. No build runs, and no database migration is undone: every migration is additive (CLAUDE.md), so the old code works with the new schema. One exception: go back no further than `85771c48` (28 December 2026). Older code still uses the table `LocationMetricDaily`, which is gone: disconnecting Google fails there.
2. **Resync Inngest right after.** Inngest keeps calling the function list from the last sync, which is the bad release's. The `Inngest sync` GitHub workflow (`.github/workflows/inngest-sync.yml`) syncs only when GitHub reports a new successful Production deployment, and a rollback makes no new deployment, so do it by hand, either way: in the Inngest dashboard open the app and press Resync; or run `curl -X PUT https://vibesocials.wtf/api/inngest`, whose answer must contain "Successfully registered". Then check in the dashboard that the functions list is the old release's (a function the bad release added is gone, a changed schedule is back).
3. **If the bad release changed how posts are published** (the `publish-to-all-platforms` function's retries, or the scanner), read the Rollback steps in `docs/STAGING_SETUP.md` first: they pause `scheduled-post-scanner` before the rollback and resume it after the resync.
4. **Undo the rollback once the fix is out.** By Vercel's documentation, after an Instant Rollback the production domains are no longer moved to new deployments: a push to `main` builds a deployment but does not make it live until the rollback is undone in Vercel (Undo Rollback on the project's overview, or Promote to Production on the fixed deployment). Check Vercel's documentation on Instant Rollback for the current steps when you do it. **Then resync Inngest by hand**, the step-2 way, and check in the Inngest dashboard that the functions list is the fixed release's. Why: the `Inngest sync` workflow runs when GitHub reports a successful Production deployment, and the push to `main` made during the rollback reports one while the domain still serves the rolled-back deployment, so that sync registered the old release's functions again; and Undo Rollback or Promote may report no new deployment, so the workflow may not run at all (check in Vercel what it reports). Do not count on the workflow here.

## When something is lost or leaked

### Rows deleted by mistake, or a bad migration

Never roll the production branch back to an earlier time (Neon's Restore on the production branch). It puts every table, for every workspace, back as it was, so:

- Posts that already went out are scheduled again, and the scanner sends them a second time to clients' public accounts.
- Access that was taken away comes back: removed members, revoked links and invites, disconnected platforms, passwords that were reset.
- Accounts and workspaces that people asked to delete come back.
- Sign-ups, connections, uploads and edits made since are lost.
- A bad migration that is still in the repo runs again at the next release.

Neon keeps history only within the project's history window (https://neon.com/docs/postgres/backup-restore/history-window). This project is on Neon's Build plan, where the window is at most 6 hours: Settings, Postgres, History window offers 0, 1, 2 or 6 hours, it is set to 6, and a longer window needs a higher plan, which costs money (checked in the Neon console on 15 Dec 2026). Look at that setting now and then, not on the day you need it. Past the window nothing can be recovered from history, so act the same day.

One snapshot outlives the window. The Build plan allows one snapshot made by hand, kept until someone deletes it; scheduled snapshots need a higher plan. It is under Backup & Restore, and one was taken on 15 Dec 2026 at 04:11 UTC. Before a risky release, such as a migration that changes or removes data, replace it the same day: delete the old snapshot, then Create snapshot. To use it, press the snapshot's Restore and choose **Multi-step restore**, which makes a new branch from the snapshot; use that branch as the recovery branch below. Never choose **One-step restore**: it puts the production branch itself back to the snapshot, with everything listed above. Branch protection, which would stop the production branch from being reset or deleted by mistake, also needs a higher plan, so it is off: take care on the Branches and Backup & Restore pages.

#### Recover what was lost

Copy the lost rows back from a recovery branch; production keeps everything else. In the SQL Editor (the production project, as in "Requests about a person's information") the branch is chosen in the editor: check it before every statement.

1. **Make a recovery branch.** In the Neon console: Branches, Create branch, parent branch `production`, "Branch data and schema from a past point in time", and a date and time just before the mistake, then Create (https://neon.com/docs/manage/branches). The picker prints its time zone under the field (America/Chicago, GMT-06:00 on 15 Dec 2026): give the time of the mistake in that zone. The time must fall inside the history window; for an older mistake, make the branch from the snapshot instead (Multi-step restore, above), if the snapshot was taken before the mistake. Auto-delete starts at "After 1 day": choose "After 7 days" when the recovery may take longer.
2. **Find the lost rows.** Run the same read-only query on the recovery branch and on production and compare; ids on the recovery branch that production lacks are the lost rows. For example, a workspace's posts:

```sql
SELECT "id", "status", "scheduledFor", "createdAt" FROM "PostJob" WHERE "workspaceId" = 'WORKSPACE_ID' ORDER BY "id";
```

3. **Make the INSERT statements, on the recovery branch.** This query writes one INSERT per lost row, holding the whole row. Put the table's name in both places and the lost ids in the list:

```sql
SELECT format('INSERT INTO %I SELECT * FROM json_populate_record(NULL::%I, %L) ON CONFLICT DO NOTHING;', 'Workspace', 'Workspace', to_jsonb(t))
FROM "Workspace" t WHERE t."id" IN ('ID_1', 'ID_2');
```

   Tested on Postgres 16 with this schema's kinds of columns: enums, the `platforms` list of a connect link, `timestamp(3)` times (milliseconds kept), Json columns, and captions with quotes, line breaks and emoji all come back unchanged. One difference: a Json column that held a JSON `null` comes back empty (SQL NULL). For posts, use the version in step 5 instead.
4. **Run them on production**, in one go between `BEGIN;` and `COMMIT;`, so an error leaves nothing half done. **This writes to the live database: check the branch first.** Parents before children: `User`, then `Workspace`, then `AdminAction`, `WorkspaceMember`, the links and invites (`WorkspaceUploadLink`, `WorkspaceReviewLink`, `WorkspaceConnectLink`, `WorkspaceInvite`), `SocialConnection` and `MediaItem`, then `PostJob`, then `PostJobMedia` and `PostJobResult`, then `PostMetric`. A row whose id (or another unique value, such as an email already signed up again, or a platform the workspace has connected since) is already there is skipped. An error naming a foreign key means a parent row was skipped or not copied: find out why before going on. A post result whose connection is not there can be copied with `jsonb_set(to_jsonb(t), '{socialConnectionId}', 'null')` in place of `to_jsonb(t)`; it then shows as published through a connection that was removed. Do not copy sign-in tokens, email-change requests or pending connections: they are short-lived. A deleted workspace that had a paid plan: deleting it cancelled the plan at Stripe, so copy it with `to_jsonb(t) - 'plan' - 'planStatus' - 'stripeSubscriptionId' - 'planPaidAt' - 'planEndsAt' - 'currentPeriodEnd'` in place of `to_jsonb(t)`, which leaves those empty, and tell the owner to choose a plan again.
5. **Posts that cannot go out as they are come back as drafts.** A copied post that is `scheduled` with its time passed, or `pending` or `in_progress`, would be sent late or failed by the scanner. When a whole workspace was deleted, its files went with it, so its later posts with a photo, a video or a cover would fail at their time too. Make them drafts as they are copied (keep the last condition for a deleted workspace; remove it when the files are still there):

```sql
SELECT format('INSERT INTO %I SELECT * FROM json_populate_record(NULL::%I, %L) ON CONFLICT DO NOTHING;', 'PostJob', 'PostJob',
  CASE WHEN t."status" IN ('pending', 'in_progress')
         OR (t."status" = 'scheduled' AND t."scheduledFor" <= now() AT TIME ZONE 'UTC')
         OR (t."status" = 'scheduled' AND (t."mediaItemId" IS NOT NULL OR t."coverImageUrl" IS NOT NULL))
       THEN jsonb_set(to_jsonb(t), '{status}', to_jsonb('draft'::text)) ELSE to_jsonb(t) END)
FROM "PostJob" t WHERE t."id" IN ('ID_1', 'ID_2');
```

   A copied post still `scheduled` for a later time goes out at that time. Tell the owner which posts came back as drafts, so they schedule them again.
6. **Files.** A copied media row whose file was deleted from storage has no file: stored files have no copy (below). Deleting a workspace deletes all its files at once: its media, its posts' video covers and its report logo; deleting a draft deletes its cover unless another post shares it. A copied media row shows in Media without its file: the owner deletes it there and uploads the file again, and sets the cover or the report logo again.
7. **Connections.** Removing a connection, a workspace or an account asks Google and TikTok to withdraw the app's access (see "Access withdrawn at the platform" under "A deletion or disconnect request"), so a copied YouTube, Business Profile or TikTok connection may not work: its owner reconnects it. The others keep working.
8. **Clean up.** Delete the recovery branch (Branches, the branch, the ⋮ menu, Delete) and any file you exported from it.

**A bad migration.** Leave its folder in `app/prisma/migrations` as it is: production records it as applied, and `prisma migrate deploy` (run by `app/scripts/migrate-on-vercel-prod.mjs`) never runs an applied migration again, so an edited folder would only make CI's fresh test database (`.github/workflows/ci.yml`) differ from production. Fix it forward with a new migration (additive, as CLAUDE.md says) that works whether or not the bad change is there, for example `ADD COLUMN IF NOT EXISTS`. The lost values are in rows that still exist, so INSERTs would copy nothing back. Once the new migration is live, make UPDATEs on a recovery branch from before the bad migration, one column at a time (here `baseCaption`; put in the column that lost its values, in all four places). Each UPDATE fills the column only where it is still empty, so a value someone typed after the new migration went live is kept:

```sql
SELECT format('UPDATE %I SET %I = %L WHERE "id" = %L AND %I IS NULL;', 'PostJob', 'baseCaption', t."baseCaption", t."id", 'baseCaption')
FROM "PostJob" t WHERE t."baseCaption" IS NOT NULL;
```

   That guard fits a column that was emptied or dropped. It does not fit one the bad migration filled with wrong values, which this does not touch: there, compare the values on both branches first and decide row by row.

   Run them on production between `BEGIN;` and `COMMIT;`. **This writes to the live database: check the branch first.**

#### When copying back is not practical

If the damage is too wide to copy back row by row: this guide doesn't cover rolling the whole branch back; everything listed above would come back. Pause every Inngest function first, then plan it with help.

### A secret leaked

Every secret is in the Settings table below (Secret: yes). The general way, from Vercel's page on rotating secrets (https://vercel.com/docs/environment-variables/rotating-secrets): make a new one at the provider and keep the old one working; put the new one in Vercel (project `vibesocials`, Settings, Environment Variables, the variable, Edit, Production); redeploy production; check the site; only then revoke the old one at the provider. Revoking first breaks whatever uses it until the redeploy is live. Where a provider ends the old one the moment you make a new one, do the Vercel change and the redeploy straight away.

- `NEXTAUTH_SECRET`: there is no old and new at once. Changing it signs everyone out, makes every platform sign-in under way at that moment fail (its signed state no longer checks, `app/src/lib/oauthState.ts`), and makes an Instagram photo being published at that moment fail, because the signed address Instagram is fetching stops checking (`app/src/server/platforms/instagramPhoto.ts`; its Retry works). It also resets the email limit rows' keys. So change it when no post is due in the next half hour (the Queue shows them), then redeploy.
- `DATABASE_URL`: reset the role's password in Neon (the project, Connect, Reset password). The old one stops at once, so every page and job fails until `DATABASE_URL` in Vercel holds the new connection string and production is redeployed: do both straight away.
- The platform apps' secrets (`FACEBOOK_APP_SECRET`, `GOOGLE_GBP_CLIENT_SECRET`, `GOOGLE_SSO_CLIENT_SECRET`, `LINKEDIN_CLIENT_SECRET`, `PINTEREST_APP_SECRET`, `TIKTOK_CLIENT_SECRET`, `X_CONSUMER_SECRET`), `META_WEBHOOK_VERIFY_TOKEN` (change it at Meta's webhook settings too), `RESEND_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `BLOB_READ_WRITE_TOKEN` and the Stripe ones: the general way. Between the revoke and a live redeploy, Google and LinkedIn refreshes bring the `platform-credentials` notice; connections are kept, so nobody reconnects.
- `INNGEST_EVENT_KEY`: make a new event key in Inngest (Manage, Event keys), the general way, then resync. `INNGEST_SIGNING_KEY`: follow Inngest's Rotate key steps on the Signing Key tab (https://www.inngest.com/docs/platform/signing-keys; during the change the library also reads `INNGEST_SIGNING_KEY_FALLBACK`), then redeploy and resync ("A bad deploy", step 2).
- `TOKEN_ENCRYPTION_KEY`: see "The token key changed or was lost".

### Other losses

- **Stored files have no copy.** Photos and videos live only in the one Vercel Blob store; the app keeps no second copy. A file deleted there, or an emptied store, is gone for good, and a database restore does not bring it back. The Terms, section 10, disclaim lost data.
- **The operator's own Google or Meta login.** Connecting many clients with your own Google or Facebook login puts all of them on that one account, and Google tokens are shared per Google account (see "One Google sign-in per Google account" below). If that account is suspended or locked, every client's YouTube and Business Profile (Google) or Facebook and Instagram (Meta) connection it made stops at once. The way back is each client connecting their own account: send them a connect link (Settings, Client connect link).
- **Inngest deleted, or its keys rotated.** Scheduled posts live in the database, not in Inngest, so none is lost. Put the app's keys in Vercel, redeploy and resync; posts more than 2 hours late by then are given up as usual (see "What a scheduled post does when it is late").

## File storage is filling

Every workspace's photos and videos share one Vercel Blob store. On Vercel's Hobby plan it holds 1 GB, with 10 GB of transfer and 2,000 uploads a month; past any of these Vercel makes Blob unavailable for every customer for 30 days (every upload and every post with a photo or video fails). Each workspace may hold 5 GB and a confirmed person may upload 20 GB a day, both more than the whole store, so the app keeps its own ceiling (`app/src/server/usage/storageCeiling.ts`):

- The stored total is measured once a day by the orphan sweep (the `orphan-blob-sweep` Inngest function, 00:01 UTC): it lists every file in the store's four places (signed-in uploads at the root, `ul/` for client upload links, `covers/`, `logos/`), adds up their sizes, less the files it deletes, and records that total and when its listing started, but only when it listed every place (a run that ran out of time or could not list storage records nothing, and the previous measurement stays). Files in any other folder are not listed: media stored elsewhere (Media uploads before 2026-07-11 sit at `<userId>/<ts>-<name>`) is added from its rows instead, by the size each live media row records, when the measurement is recorded. Covers and logos outside the listed places have no recorded size and are not counted. To that measurement the ceiling adds every upload counted since the measurement's UTC day, signed in or through a client upload link, by the size the page declared (registered or not, and that day whole: the uploads between 00:00 UTC and the sweep's listing are counted twice until the next sweep, a cautious over-count of about a minute). An upload's declared size counts only until the next measurement, which sees what is really stored, so a token that never uploaded stops counting the next morning.
- The same sweep also deletes what has run out: customers' first names on "Ask for a review" (with the dates and the location they were asked for) 90 days after the ask (the privacy page promises this), and unfinished account choices when their 15 minutes have passed. It does this before it lists any file.
- A measurement is used for 48 hours. With no finished measurement in 48 hours (the sweep failed two days running), or none at all, uploads are not held back by the ceiling, and the daily self-check (07:35 UTC) sends `storage-unmeasured` (its row is in the notices table above): check `orphan-blob-sweep` in Inngest.
- From 70% of `BLOB_STORAGE_LIMIT_BYTES`, an upload to a self-serve workspace is refused (the signed-in upload and the client upload link alike) and logged with `reason: "service-storage-full"`. Your own workspaces and Exempt ones are never refused (every client workspace is yours, and one client upload link takes up to 20 GB a day); their uploads read the total too, and one that takes it to 70% or more goes through and sends `storage-high` (at most once an hour and four times a day, as every notice). If the total cannot be read within 1 second, the upload goes through.
- `/admin` shows the total against the ceiling at the top of the list, with the time it was measured (or since when it hasn't been); each workspace card shows its own registered storage.

When the `storage-high` notice arrives:

1. Open Vercel, project `vibesocials`, Usage, and read Blob's storage, transfer and uploads this month. Transfer and the 2,000 uploads are not counted here at all.
2. Find who filled it. Registered files: in `/admin`, each workspace card shows its storage. Files never registered (uploaded and never added to Media or a post) are on no card: open the Blob browser in Vercel (Storage, the store, Browser) and look by folder. `ul/<linkId>/` holds a client upload link's files: each workspace's /admin page lists its upload links' ids under Client upload links, so a big `ul/<id>/` folder matches one workspace. Signed-in uploads sit at the root, named `<ms>-<random>-<name>`: the name carries no user. Vercel keeps runtime logs only about an hour on the Hobby plan; within that hour, `[Upload] Generating token` lines name the `userId` that asked for a root file's token (and `[upload-link] Generating token` lines the `linkId`); after it, a root file nobody registered can't be traced to a person. The orphan sweep deletes it 7 days after its upload.
3. If it is abuse, Pause it in /admin. That stops its uploads, its client upload link included; it frees nothing: its files stay in the store.
4. Write to its owner (their address is on the workspace's /admin page) and ask them to delete on the Media page what they don't need, citing the Terms, section 5 (Acceptable use: nothing that interferes with the Service); section 9 lets us suspend an account that breaks them. Removing a customer's files yourself is not possible today: it would need a change to the Terms and a tool for it, an owner decision not yet made. Deleting files in Vercel's dashboard leaves their rows, so the app would still show them, broken; don't.
5. Otherwise room comes only from customers deleting files, from retention (a posted file's media is removed 30 days after its last use; media never posted is never removed), or from more storage: a paid Vercel plan and a higher `BLOB_STORAGE_LIMIT_BYTES`. That costs money, so it is the owner's decision; consider it once the notice comes more than once a month, and before billing is switched on (below). After moving, set `BLOB_STORAGE_LIMIT_BYTES` in Vercel (Production) to the plan's included storage in bytes (for example `5000000000` for 5 GB) and redeploy. An empty or unreadable value means 1,000,000,000.

## Pictures weekly auto-fill makes

With "When photos run out" on (Settings, Weekly auto-fill; off for every workspace until an owner turns it on), a weekly run has one more Inngest step, `picture-posts`, between `book` and `email`. It reads the business's website and About your business, has the AI write and check a few short posts, draws up to two pictures in the app and books them in posting times the photos left empty, at most two in any seven days. Without new files the run goes from `prepare` straight to it.

- **Cost:** one Inngest step and two AI calls a run, about one cent in all. The calls count in the workspace's daily AI budget. Each picture is one more file in Blob. Retention removes it 30 days after it was posted, like any posted file. A picture whose post was cancelled stays in Media, counts as storage and is never used again by itself: delete it there.
- **When it fails:** if the run already booked a post, the log says `[auto-fill] The picture posts failed` and the owner's email goes out as usual. If it booked none, the step is retried and the daily check tries the week again the next day, up to Sunday. A business with nothing to go on is not a failure: the weekly email says why.
- **To switch it off for one workspace:** an owner presses Turn off under When photos run out. A run already under way reads the switch again right before each picture, so nothing more is booked. Pictures already booked stay in the Queue, where Cancel stops them.
- **To switch it off for every workspace:** there is no single setting. Set `Workspace.autoFillPicturePosts` to false in the database, which leaves the photos' weekly auto-fill running. Pausing the `auto-fill-run` function in Inngest stops the photos too.

## A client whose upload link takes no files

A client who reads "This upload link can't take files right now" is using a link of a workspace where no owner has confirmed their email (the limits for unconfirmed accounts apply there). Ask the owner to confirm, using Resend email in the banner at the top of the page if the email is gone, or mark the workspace Exempt in /admin.

## When a platform approves Vibe Socials (or refuses again)

LinkedIn (Community Management API, Standard tier) is still reviewing the app; TikTok and Pinterest approved in December 2026 (their steps stay below for a withdrawn approval). One file says so: `app/src/lib/platformApproval.ts`. Every "still reviewing" text reads it, so one line per platform updates them all (with the test pin and the Help snapshot below): the note on /help and on the Settings > Connections card, the note under the client connect link in Settings, the note in the email an owner gets when a client connects, and the dashboard's first step (it names only platforms that connect right away). For TikTok also Create's line "TikTok refused your last post because your TikTok account is public...": it never shows once TikTok has approved, whatever an earlier post was refused for. For Pinterest also the Privacy page's Pinterest paragraph, the "Test mode" line on the Settings card and on the client's /c page, and the photos-only rule.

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
4. Sales kit (`docs/sales-kit-2026-11`, kept outside git in the main folder): `onboarding-checklist.md` ("LinkedIn's review of the app is still open..."), `outreach-messages.md` (drop "(after LinkedIn's approval)" from the first message), and the one-page offer `offer-one-page.html` (drop "LinkedIn's approval is still open too, so LinkedIn may start a little later."; make the offer PDF again from it).
5. Write the date into `docs/LINKEDIN_SETUP.md` under "Standard tier".

LinkedIn refuses again: change nothing in code. Record the reasons in `docs/LINKEDIN_SETUP.md` and request Standard tier again.

### Pinterest approves (Standard access)

1. The change: in Vercel (project `vibesocials`, Production) remove `PINTEREST_API_ENV` (or set it to `live`). Pinterest counts as reviewing while that variable is `sandbox`, and also while it holds a value that is not a mode (a typo runs test mode; the daily self-check names it).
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

1. **Verify the sender.** An account holder writes from the address they registered with: find the workspace in /admin (the search matches a workspace's name or an owner's email) and check the address in its Members list, which shows every member's email and role. A member who owns no workspace is not found by that search: find their account and workspaces with the account and workspace queries (steps 2 and 3) under "Requests about a person's information" below, then open those workspaces in /admin. A person who connected an account through a business's connect link has no Vibe Socials account: ask them to show the account is theirs (for example a screenshot of that platform's settings, signed in, listing Vibe Socials), and check the business and the platform they name in /admin. Never act on a request you cannot tie to the account.
2. **Someone who cannot sign in but has an account.** Guide them: reset the password with Forgot password? on the sign-in page (or Continue with Google), then Settings, Account, Delete account. If their sign-in email itself is gone, reply with what you can confirm and decide case by case; do not delete by hand in the database.
3. **A connected account to remove.** Open the workspace in /admin. Disconnect a platform lists each connected account by the name Settings shows and when it was connected (whether it came through a connect link is not recorded): match it to the request, then choose the platform and type its name. If the page is out of date (another account connected since, or nothing connected now), nothing is deleted, recorded or emailed and the page asks you to reload. This deletes what the owner's Disconnect deletes (the connection and its tokens, the post numbers read through it, an unfinished account choice, and for Google Business Profile the copies of the listing's numbers that the app stored until 28 December 2026), records it under Admin actions, and emails the workspace's owners that it was disconnected at the account holder's request. Tell the person it is done, and that they can also remove Vibe Socials' access in the platform's own settings.
4. **What stays after a deletion, and for how long.** Deleting in the app removes the rows at once, but copies at the providers last their own periods, as the Privacy Policy (section 6) and the data deletion page say: Resend keeps sent emails 30 days (addresses, captions, client names and notes in notifications); Inngest keeps each run's history 24 hours on the Free plan (event payloads carry captions, step outputs can carry media rows with a client's name and note); Neon's restore history keeps earlier states of the database up to 30 days, depending on the plan (the Privacy Policy says the same). Tell a person who asks exactly this; nothing here can shorten those periods. Every limit row keyed by an email address (the sign-in limits, the forgot-password limit, the reset gap, each account email's day and a held email's daily mark) holds a keyed hash of it made with `NEXTAUTH_SECRET` (`app/src/lib/emailLimitKey.ts`), never the address, so a person's address cannot be looked up there. A deleted workspace's admin action records (its name, a pause reason, old Stripe ids) are deleted with it (`deleteWorkspaceRows`), so its /admin history goes too.

**Access withdrawn at the platform.** Every removal (the owner's Disconnect, Switch account, the /admin Disconnect, deleting a workspace, deleting an account) also asks Google (for YouTube and Google Business Profile) and TikTok to withdraw the app's access, right after the delete, with a 5-second limit and no retry; Meta, LinkedIn, Pinterest and X get no such call. A Google withdrawal ends every Google token of the app for that Google account, and a TikTok one ends the app's access to that TikTok account, so it is skipped while another live connection may use the same account: for Google, any YouTube or Business Profile connection in the same workspace, of the same Google account (its `googleAccountId`, below), connected by the same person, or of the same channel or Business Profile account; for TikTok, the same TikTok account in any workspace. A connection made through a client's connect link is saved in the link creator's name but is the client's Google account, so it carries `viaConnectLink: true` in its metadata (set by every save from how that sign-in came; an owner's Reconnect or Switch account drops it), and the "same person" rule holds only between connections without it: a client's link-made YouTube or Business Profile is revoked on removal even though the agency owner has Google connections in other workspaces, and a link-made connection in another workspace does not keep the owner's own grant. The workspace and same-account rules still hold for link-made connections, so one in the same workspace, or of the same channel or Business Profile account, still keeps the grant. Connections made through a link before R101 (December 2026) have no mark and count as the creator's, so their revoke is still skipped while the creator has another Google connection; the client can remove the access themselves (below). The same check runs again right before each call, so a Switch account back to the same account that saved in the meantime is not revoked either. Deleting an account decides before its connections pass to the heirs, so a connection that passes counts as the same person's. One Google account used by two Vibe Socials people (for example a client who connected through an agency's link and also has their own account) is seen by its `googleAccountId`. A connection whose Google account id is not known or not current can be missed by that same-account rule: one never read (Google did not say at its last sign-in, and it has not refreshed since), or one whose id is no longer trusted because a metadata write put back the id from before a Reconnect to another Google account (it is read again at its next refresh). Such a connection is still covered by the cautious rules (same workspace, same person, same channel or Business Profile account); outside them, disconnecting one may require reconnecting the other. A stored token that cannot be opened is not revoked; the removal goes ahead. A skip logs `revoke skipped: grant may be shared` and a failure logs `[revokeAtPlatform]` (ids only, never a token); neither changes the removal. Removing a YouTube connection also removes the YouTube video ids and links from the workspace's post history in the same transaction; the results stay, shown as published without a link. The daily Connection Health Sweep (step `clear-removed-youtube-links`) clears, up to 2,000 a day, any YouTube result whose connection is gone and still holds an id or link, such as those removed before this rule; its count is `clearedYouTubeLinks` in the sweep's summary. When a withdrawal was skipped or failed, or for the other platforms, the person can always remove Vibe Socials themselves: Google at myaccount.google.com/permissions (Google Account, Security, Your connections to third-party apps and services), TikTok in the TikTok app's Settings and privacy, Security and permissions, where its connected apps are listed.

**One Google sign-in per Google account (Google's 100-token limit).** Google keeps at most 100 refresh tokens per Google account for one app (client ID) and, past that, silently ends the oldest. YouTube and Business Profile both sign in through the one Google app (`GOOGLE_GBP_CLIENT_ID`), and every Connect, Reconnect or Switch account makes a new refresh token, so one Google login connected to many client workspaces would pass 100 and Google would end a live client's connection, then the next one at its Reconnect. To prevent this, every YouTube and Business Profile connection records which Google account it is (`googleAccountId` in its metadata: the account's id from Google's tokeninfo endpoint). Google gives that id only for a sign-in that includes the basic `openid` permission, so every YouTube and Business Profile sign-in asks for it (`GOOGLE_ACCOUNT_ID_SCOPE` in `app/src/lib/oauthScopes.ts`, since 6 December 2026; before that Google answered without an id and nothing was ever shared). A connection signed in before then gets its id only after a Reconnect or Switch account: until then each refresh asks once and logs the line below. The id is read at each sign-in (owner's or through a connect link, waiting at most 5 seconds) and, for a connection without one, the first time its token refreshes (inside a publish only when the publish keeps time for its next request). Next to it, `googleAccountTokenTag` is a short one-way fingerprint of the refresh token the id was read for: some pages and jobs write a connection's metadata back whole, and one that read it before a Reconnect to another Google account can put the old id back, so the id counts only while the connection still holds that token; otherwise it is treated as unknown and read again at the next refresh. When a sign-in saves a new refresh token, every other connection of the same Google account, in any workspace, gets the same token in the same database transaction, so each Google account has one live refresh token in the database and Google's limit only ever ends tokens the app has already let go. A connection that gets the token and was flagged for reconnect only because its token stopped working (`GOOGLE_TOKEN_REFRESH_FAILED`, `GOOGLE_NO_REFRESH_TOKEN`, `YOUTUBE_RECONNECT_REQUIRED`, `GBP_RECONNECT_REQUIRED`, `GOOGLE_API_TOKEN_REJECTED`) is cleared and works again; any other flag stays. A connection keeps its own token when the new one does not cover what it needs: Google's answer listed no permissions, or the new sign-in lacks the other product's permission (a Business Profile sign-in covers YouTube only when that Google account granted YouTube to Vibe Socials before and has not taken it away at Google). If a refresh is refused with `invalid_grant` while another connection of the same Google account holds a different token that covers it, that token is tried once; it is saved on the connection, which is not flagged, only when Google's tokeninfo confirms it is the same Google account and the connection did not change meanwhile. If Google refuses that token too, or tokeninfo names another account or definitely none (it refuses the token, or answers without an account), the connection is flagged for reconnect as before; if Google (the token endpoint or tokeninfo) does not answer in time or is busy, or the step runs out of time, nothing is flagged and a later run tries again. Every token write that shares or relabels is one database statement that checks the row is still that Google account's, with the token it was read with, so a connection reconnected to another Google account at the same moment is left alone. If Google does not say which account a token is for, the connect still succeeds, nothing is shared, and the log has one `[GoogleAccount] Google did not say which account the token is for` line; a later refresh tries again. The self-check's Lost connections line still means what it says; a run of Google reconnects with this in place points to a real revoke or a change at Google, not to the token limit.

## Requests about a person's information

The Privacy Policy says a request for a copy of a person's information, or to correct it, goes to hello@vibesocials.wtf and is answered within 30 days, and the data deletion page (step 6) sends a client who sent files or notes through a business's upload or review link there too. Nothing in the app exports a person's information, so the owner answers by hand with the queries below.

**Where to run them.** In the Neon console, open the production project's SQL Editor. The SELECTs only read. Run an UPDATE only for the case it names, one at a time, with the id from a SELECT (step 4 of a client's deletion request runs its UPDATE and one DELETE together, as written); never run anything else there. Replace `person@example.com`, `USER_ID`, `WORKSPACE_ID`, `MEDIA_ID` and `POST_ID` with the real values.

1. **Verify the sender** as in "A deletion or disconnect request" step 1. An account holder writes from their sign-in address. A client of a link has no account: they name the business and roughly when, and show it was them (the file names they sent, or the words of their note).
2. **The account**, an owner's or a member's (addresses are stored lower-case):

```sql
SELECT "id", "email", "name", "emailVerifiedAt", "googleLinkedAt", "timeZone", "createdAt"
FROM "User" WHERE "email" = lower(trim('person@example.com'));
```

The same account by its id (an operator notice names only the user id):

```sql
SELECT "id", "email", "name", "emailVerifiedAt", "googleLinkedAt", "timeZone", "createdAt"
FROM "User" WHERE "id" = 'USER_ID';
```

3. **Their workspaces and roles:**

```sql
SELECT w."id", w."name", m."role", m."createdAt"
FROM "WorkspaceMember" m JOIN "Workspace" w ON w."id" = m."workspaceId"
WHERE m."userId" = 'USER_ID';
```

4. **Posts they wrote:**

```sql
SELECT "id", "workspaceId", "status", "scheduledFor", "baseCaption", "createdAt"
FROM "PostJob" WHERE "userId" = 'USER_ID' ORDER BY "createdAt";
```

5. **Photos and videos they uploaded** (a client's files sent through a link are saved in an owner's name, so they are left out here):

```sql
SELECT "id", "workspaceId", "originalFilename", "mimeType", "sizeBytes", "altText", "createdAt", "deletedAt"
FROM "MediaItem"
WHERE "userId" = 'USER_ID' AND ("metadata"->>'source') IS DISTINCT FROM 'upload_link';
```

6. **Accounts they connected** (never select the token columns):

```sql
SELECT "id", "workspaceId", "platform", "accountIdentifier", "createdAt"
FROM "SocialConnection" WHERE "userId" = 'USER_ID';
```

6a. **Sign-in email changes they made** (the new and the previous address), and **posts they approved** as an owner:

```sql
SELECT "newEmail", "previousEmail", "createdAt", "usedAt"
FROM "EmailChangeRequest" WHERE "userId" = 'USER_ID' ORDER BY "createdAt";

SELECT "id", "workspaceId", "status", "scheduledFor", "approvedAt"
FROM "PostJob" WHERE "approvedByUserId" = 'USER_ID' ORDER BY "approvedAt";
```

7. **What a client sent through an upload link**, by the name they typed, in the business's workspace (its id is in /admin):

```sql
SELECT "id", "originalFilename", "storageLocation", "metadata"->>'senderName' AS "sender", "metadata"->>'note' AS "clientNote", "createdAt", "deletedAt"
FROM "MediaItem"
WHERE "workspaceId" = 'WORKSPACE_ID' AND "metadata"->>'source' = 'upload_link'
  AND "metadata"->>'senderName' ILIKE '%Name%'
ORDER BY "createdAt";
```

7a. **A file that shows a person who did not send it.** The sender's name doesn't help here, so list what came in through the business's upload link in the days the person names (widen the range if nothing matches), then open each `storageLocation` and compare it with what the person describes:

```sql
SELECT "id", "originalFilename", "storageLocation", "createdAt", "deletedAt"
FROM "MediaItem"
WHERE "workspaceId" = 'WORKSPACE_ID' AND "metadata"->>'source' = 'upload_link'
  AND "createdAt" >= '2026-12-01' AND "createdAt" < '2026-12-08'
ORDER BY "createdAt";
```

8. **A client's decisions on a review link.** The link takes no name, so match by the business, the dates and the words of the note:

```sql
SELECT "id", "status", "scheduledFor", "baseCaption", "clientApprovedAt", "clientChangeRequestedAt", "clientNote"
FROM "PostJob"
WHERE "workspaceId" = 'WORKSPACE_ID' AND ("clientApprovedAt" IS NOT NULL OR "clientChangeRequestedAt" IS NOT NULL)
ORDER BY "createdAt" DESC;
```

**What to send.** From the support address, a plain summary in the email, or the rows as a CSV file (the SQL Editor exports one). Only that person's own rows: no other member's posts, no tokens, no password hash, nobody else's address. Note the date of the request and of the answer.

**A correction.** The person changes their own name and sign-in email in Settings, Account (a Google-only account sets a password first to change its email). A post's caption: the workspace's owners edit or delete it. A client's typed name or note: ask the business's owners to delete the file in Media, which also clears the name and note, or to edit the post. If the client asks for it and the business does not act, clear it with one of these:

```sql
UPDATE "MediaItem" SET "metadata" = "metadata" - 'senderName' - 'note'
WHERE "id" = 'MEDIA_ID' AND "metadata"->>'source' = 'upload_link';
```

```sql
UPDATE "PostJob" SET "clientNote" = NULL WHERE "id" = 'POST_ID';
```

**A client's deletion request** (data deletion page step 6). Email the business's owners (their addresses are in the workspace's Members in /admin) and ask them to delete the files in Media and, for a review note, the post or its note; deleting a file in Media removes it from storage and clears the name and note. If they have not done it within 14 days, do it yourself and tell the client what was removed. The same applies to a person shown in a file who did not send it (Privacy Policy sections 7 and 9): ask the business, wait the same 14 days, and only a file that came in through the upload link can be removed this way; a post the business already published is theirs to take down:

1. Find the files with query 7 (query 7a for a person shown in a file) and the notes with query 8.
2. Clear each review note with the `PostJob` UPDATE above.
3. For each file, check that no post still waiting uses it and that no other live row shares its stored file; both lists must be empty (a scheduled post would fail without its file: ask the business first):

```sql
SELECT "id", "status", "scheduledFor" FROM "PostJob"
WHERE "status" IN ('draft', 'pending', 'in_progress', 'scheduled')
  AND ("mediaItemId" = 'MEDIA_ID' OR "id" IN (SELECT "postJobId" FROM "PostJobMedia" WHERE "mediaItemId" = 'MEDIA_ID'));
```

```sql
SELECT "id" FROM "MediaItem"
WHERE "deletedAt" IS NULL AND "id" <> 'MEDIA_ID'
  AND "storageLocation" = (SELECT "storageLocation" FROM "MediaItem" WHERE "id" = 'MEDIA_ID');
```

4. Mark the file deleted the way Media's delete does (its name, note and file name go), and delete its stills in the same transaction. A video's stills are stored in a table of their own, not with the file, so they must be deleted with it (for a photo the DELETE removes nothing):

```sql
BEGIN;
UPDATE "MediaItem" SET "deletedAt" = now(), "metadata" = "metadata" - 'senderName' - 'note', "originalFilename" = 'deleted-file'
WHERE "id" = 'MEDIA_ID' AND "metadata"->>'source' = 'upload_link';
DELETE FROM "MediaVideoFrames" WHERE "mediaItemId" = 'MEDIA_ID';
COMMIT;
```

5. Delete the stored file in Vercel (project `vibesocials`, Storage, the Blob store, Browser): find it by the path after the host in its `storageLocation` (`ul/<link id>/...`) and delete it. Nothing deletes a file whose row is marked deleted by hand, so this step is what removes it.

## YouTube's daily allowances

Google gives the app two YouTube allowances a day, for every client together, both reset at midnight Pacific (07:00 or 08:00 UTC; https://developers.google.com/youtube/v3/determine_quota_cost):

- **Uploads:** `videos.insert` has its own bucket of 100 a day. The app counts its uploads (`app/src/server/platforms/youtubeQuota.ts`) up to `YOUTUBE_DAILY_UPLOAD_LIMIT` (Vercel; default 100; `0` stops YouTube uploads). An upload that a Retry restarts takes a slot again. Past the limit a YouTube post waits for midnight Pacific instead of being sent, and one that has to wait three times fails. Each workspace may also take at most 10 a day (`app/src/lib/usageLimits.ts`), but nothing reserves a share for each client: the first posts of the day get the slots.
- **Units:** 10,000 a day for every other call. The numbers job (the hourly view counts and the daily channel titles, 1 unit a call) stops at its share, 4,500 a day (`METRICS_UNITS_PER_PACIFIC_DAY` in `app/src/server/jobs/metricsScanner.ts`), and reads again after midnight Pacific. That leaves 5,000 for covers (50 units each, one for each of the day's 100 uploads) and 500 for connects (1 unit each, not counted by the app). When the units do run out, a video still posts but its cover is not set (its owner reads "Cover not set: YouTube's daily allowance for Vibe Socials was used up ... set its cover in YouTube Studio"), and connecting YouTube fails until midnight Pacific.

The `youtube-uploads-high`, `youtube-upload-waiting` and `youtube-units-high` notices above say that a day came close or ran out. One busy day can wait for midnight Pacific. If they come on ordinary days, the service is outgrowing the allowance: about 100 clients that each post a YouTube video a day fill the 100 uploads, and the 80% notice starts at about 80. **Ask Google for a higher quota well before that** (the owner's step; Google's review takes weeks): in Google Cloud console, open the project of `GOOGLE_GBP_CLIENT_ID`, then APIs & Services, YouTube Data API v3, Quotas, and fill in the YouTube API Services audit and quota extension form linked there. Once Google raises it, set `YOUTUBE_DAILY_UPLOAD_LIMIT` in Vercel to the new upload allowance and redeploy; a raise of the units needs `YOUTUBE_DAILY_UNITS` in `youtubeQuota.ts` and the numbers job's share changed in code.

## LinkedIn's daily limit

LinkedIn has two daily limits, both reset at midnight UTC and neither published as numbers (https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/rate-limits): one per LinkedIn member and one for the whole app. Every post goes out through the LinkedIn account that connected the workspace, so one LinkedIn login used for several clients' pages shares one member's day, and a busy client can use it up for the others; the app's own limit is shared by every client whatever account they connected with. A post LinkedIn refuses for a limit waits 1 minute, 15 minutes and 1 hour, then fails with "LinkedIn's daily limit was reached, so nothing was posted. Retry this platform after midnight UTC, when LinkedIn resets it." Nothing here reports it to you. Watch: LinkedIn's Developer Portal (linkedin.com/developers), the app, Analytics, which shows the day's calls per endpoint and how near each is to its limit. If one login's calls are near the member limit on ordinary days, connect each client's page with a LinkedIn account of that client's own (a Super admin of the page) rather than one login for many; if the app's total is near its limit, that needs a higher access tier from LinkedIn (the owner's step; the Standard tier request is already open).

## The token key changed or was lost

`TOKEN_ENCRYPTION_KEY` encrypts every saved platform sign-in (`app/src/lib/tokenCrypto.ts`). If production runs with another value, with none, or with one that is not 32 bytes, no sign-in saved with the old key can be opened.

What you see: the daily self-check's "Token key" line ("TOKEN_ENCRYPTION_KEY can't open N sign-ins", with the count per platform), and in the Vercel logs one `[tokenCrypto]` error line per server instance. Pages keep working. Each such connection shows Reconnect (Settings, the client's /c page, Workspaces, the post form); a post to it fails with "This platform needs to be reconnected in Settings before publishing.", and its owner hears of it as of any failed post; the refresh and numbers jobs skip it. No reconnect email goes out, and nothing is written over the saved sign-ins: the connection is not flagged in the database, it only reads as flagged while its sign-in can't be opened. The key also seals the client links' addresses: the links clients already have keep working (they are found by a hash), but the owner's connect, review and upload link panels show no address until the owner makes a new one (Replace on the review and upload links, a new link for a connect link), which ends the old address, so the client needs the new one; an unfinished account choice is dropped (the owner connects again), a client's sign-in in progress at that moment has to be started again, and a video upload that was resuming starts over.

Why a customer's Reconnect works: the new sign-in is saved with the key production has now, so that connection works at once. With no key, or one that is not 32 bytes, production refuses to save any sign-in (and making or replacing a client link fails too), so set a valid one first. A Google Reconnect gives its new sign-in only to that connection: the account's other connection (YouTube or Business Profile) whose sign-in can't be opened needs its own Reconnect.

The way back:

1. Put the old value back in Vercel (project `vibesocials`, Settings, Environment Variables, Production) and redeploy production. Vercel applies a change only to new deployments; a deployment keeps the values it was built with (https://vercel.com/docs/environment-variables, read 2026-12-06). So the change itself took effect at the first deployment after it, and an Instant Rollback to a deployment built before it also runs with the old key (then follow "A bad deploy" for Inngest and for undoing the rollback).
2. Every connection nobody reconnected in between works again: nothing else to do. One a customer reconnected in between was saved with the new key, so with the old key back it shows Reconnect again and needs one more Reconnect. The next morning's self-check names how many are left.
3. If the old value is lost, there is no way back: set a new key (`openssl rand -base64 32`), redeploy, and ask each workspace's owner to press Reconnect on each platform in Settings, Connections, and to replace each client link. The self-check line comes back every morning until each such connection is reconnected or removed. A workspace that no longer uses a platform: its owner presses Disconnect on it in Settings, Connections, or you remove it in /admin (open the workspace, Disconnect a platform, as in "A deletion or disconnect request"; that one emails the owners).

Keep a copy of the key in a password manager now: if it was saved as a Secret (Vercel's write-only kind, formerly called Sensitive), Vercel won't show it again (https://vercel.com/docs/environment-variables/sensitive-environment-variables, read 2026-12-06); the value goes nowhere else (no chat, log or file). There is one key, so a leaked key can't be swapped for a new one without every connection being reconnected, as in step 3. The key alone opens nothing: the sign-ins are in the database.

## Pinned versions

Every API version and AI model the code pins, and the day it ends. The list lives in `app/src/lib/apiSunsets.ts`; this table is its `pinnedVersionsTable()`, and a test fails when the two differ or a pinned value no longer matches the code. From 60 days before an end date, the daily self-check adds one line for that entry every morning (the entry, the date, the days left and what to change) until the code moves on and the entry is updated. The OpenAI line goes out only while production would call one of the retiring models: OpenAI is the provider (`XAI_API_KEY` unset) and `OPENAI_WRITING_MODEL`, `OPENAI_TEXT_MODEL` or `OPENAI_VISION_MODEL`, or the default it falls back to, is gpt-4o, gpt-4o-mini or one of their dated snapshots; the line names each such model and its setting. Setting each to a current model in Vercel stops it; change `DEFAULT_OPENAI_MODELS` too, so the defaults are not dead. When a provider announces a date, or the code moves to a new version, change the entry in `apiSunsets.ts` and paste the new table here.

| What | Pinned | File | Ends | What to change | Source |
| --- | --- | --- | --- | --- | --- |
| OpenAI's default AI models | `gpt-6.1-terra`, `gpt-6-luna` | `app/src/lib/llm.ts` | none announced | OpenAI has named no end date for either. When it does, put the date in app/src/lib/apiSunsets.ts and move DEFAULT_OPENAI_MODELS in app/src/lib/llm.ts to the model OpenAI names. Redeploy. | https://developers.openai.com/api/docs/deprecations |
| OpenAI's gpt-4o and gpt-4o-mini, if a setting names one | `OPENAI_WRITING_MODEL`, `OPENAI_TEXT_MODEL`, `OPENAI_VISION_MODEL` | `app/src/lib/llm.ts` | 2027-01-14 | It stops answering then. In Vercel, remove the setting or set a current model (gpt-6.1-terra, gpt-6-luna). Redeploy. | https://developers.openai.com/api/docs/deprecations |
| Node.js in CI | `node-version: 22` | `.github/workflows/ci.yml` | 2027-04-30 | Node 22 gets no fixes after that. Set node-version to 24 (supported to 2028-04-30) in both jobs, and check the Node.js version in Vercel's project settings. | https://github.com/nodejs/Release/blob/main/schedule.json |
| LinkedIn API version | `202610` | `app/src/lib/linkedinApi.ts` | 2027-10-15 | LinkedIn refuses a sunset version. Read its changelog, move LINKEDIN_API_VERSION on, then make one live post with an image and one with a video. | https://learn.microsoft.com/en-us/linkedin/marketing/integrations/migrations |
| Meta Graph API version | `v26.0` | `app/src/lib/metaGraph.ts` | none announced | Meta retires a version about two years after its release (v26.0: 2026-07-29). When Meta dates it, put the date in app/src/lib/apiSunsets.ts and move META_GRAPH_VERSION as metaGraph.ts says. | https://developers.facebook.com/docs/graph-api/changelog/versions/ |
| X media upload, API v1.1 | `upload.twitter.com/1.1/media/upload.json` | `app/src/server/platforms/xClient.ts` | none announced | X's v2 media upload replaces it, and X has named no end date. When X names one, put it in app/src/lib/apiSunsets.ts and move the uploads to v2. | https://docs.x.com/x-api/media/quickstart/media-upload-chunked |

## Settings

Every environment variable the app reads, set in Vercel (project `vibesocials`, Production). A change takes effect at the next deployment, so redeploy production after one. Secret: yes means never paste its value anywhere but Vercel (not in a chat, a log or this file). `app/.env.example` lists the same names with no values. Sections above say more about the billing, storage and email ones.

| Setting | Secret | What it does | Default when unset | When it is wrong |
| --- | --- | --- | --- | --- |
| `DATABASE_URL` | yes | The Postgres (Neon) connection string the app uses. | none | Every page and job fails: see "The database is down". |
| `NEXTAUTH_URL` | no | The site's address: sign-in, platform callbacks and the start of every link the app emails or hands out (client, invite and review links). Spaces and a trailing slash are trimmed. | robots.txt and the sitemap use https://vibesocials.wtf; emailed and client links become relative and do not open, and connecting LinkedIn or X fails | The daily self-check names it when it is missing or not an `https://` address. Set it to https://vibesocials.wtf. |
| `NEXTAUTH_SECRET` | yes | Signs the sign-in session, and keys the hash that replaces email addresses in limit rows. | none (sign-in fails in production) | Everyone is signed out; changing it also resets the email limit rows' keys. |
| `TOKEN_ENCRYPTION_KEY` | yes | Encrypts every saved platform sign-in, and the client link addresses the owner's panels show (connect, review and upload links), unfinished account choices, a client's connect-in-progress cookie and saved upload state (32 bytes, base64). One key: no second one is read. | none (production refuses to save a connection or make a client link) | A saved sign-in it can't open reads as needing a reconnect: pages keep working, that connection shows Reconnect and its posts fail until it is reconnected or the old key is back. The daily self-check counts them. With no key, or one that is not 32 bytes, production refuses to save any sign-in or link. See "The token key changed or was lost". Never change it casually, and keep a copy in a password manager: if it was saved as a Secret (formerly called Sensitive), Vercel won't show it again. |
| `GOOGLE_SSO_CLIENT_ID`, `GOOGLE_SSO_CLIENT_SECRET` | the secret | Continue with Google on the sign-in page (its own Google client, not the platform one). | no Google button | The Google button fails at Google; password sign-in still works. |
| `ADMIN_EMAILS` | no | The operators: /admin, every operator notice, and workspaces billed by hand. Addresses separated by commas, semicolons or spaces. | nobody is an operator; notices go to the support address | A mistyped address loses /admin and the notices for that person. So does an operator who changes their sign-in email to an address not listed (the `operator-email-changed` notice says so): add the new address and redeploy. Before adding an address, ask its owner to set a new password with Forgot password: if someone else signed up with that address first, this replaces the password they chose and signs them out. If no email arrives, they may have no account yet: add the address, then have them sign up and use Forgot password. |
| `RESEND_API_KEY` | yes | Sends every email (Resend). | no email goes at all; notices become log lines | Emails fail; Resend's dashboard shows why. |
| `NOTIFICATIONS_FROM` | no | The From line of every email. | Vibe Socials <onboarding@resend.dev> (Resend's test sender, which reaches only the Resend account's own address) | Resend refuses a sender whose domain it has not verified. |
| `EMAIL_DAILY_LIMIT` | no | Emails the whole service sends per UTC day; routine ones stop at 60% of it, other important ones at 80%; the last 20% is for account, payment and operator emails. One address gets at most 30% of it (account emails, security notices and operator notices aside). | 100 (Resend's free day) | Too high: Resend refuses at its own quota; too low: routine emails are held. The self-check's email line states the limit in force. |
| `LIMIT_ACCOUNT_EMAILS_PER_DAY` | no | Sign-up, verification, change-email and password-reset emails per UTC day, all accounts together. One network (IP address) gets at most 15 requests for them a day, a fixed number in `lib/accountEmails.ts`: every request counts, not only the emails sent, including one for an address with no account. | 60 | At the cap those emails are skipped until 00:00 UTC (`email-cap` notice); password resets stop at half of it. Keep it well below 80% of `EMAIL_DAILY_LIMIT`, so failure and approval emails keep some room. |
| `XAI_API_KEY` | yes | The AI provider for captions, Improve, photo descriptions and review replies (preferred when set). | OpenAI is used, if its key is set | A wrong or unpaid key: AI is unavailable and the `ai-provider` notice comes. |
| `XAI_TEXT_MODEL`, `XAI_VISION_MODEL` | no | The xAI model for text, and for a photo or video frames. | grok-4.5 | A model xAI does not know (mistyped or retired): AI is unavailable and the `ai-provider` notice names the setting. |
| `OPENAI_API_KEY` | yes | The AI provider when `XAI_API_KEY` is unset (production uses OpenAI). | no AI: the AI buttons answer that AI is not configured | As `XAI_API_KEY`. |
| `OPENAI_WRITING_MODEL` | no | The OpenAI model that writes captions, Improve and Adapt texts and review replies: what people read, so a stronger and dearer model than the two below (OpenAI's price on 2026-12-27: $1 per million tokens in, $5 out, about half a cent a caption). | gpt-6.1-terra (`DEFAULT_OPENAI_MODELS` in `app/src/lib/llm.ts`, since 2026-12-28) | A model OpenAI does not know, or one it refuses or that is too slow: the text model, or the vision model when there is a picture, writes instead, and a refusal sends the `ai-writing-model` notice. To spend less, set it to `gpt-6-luna`. |
| `OPENAI_TEXT_MODEL`, `OPENAI_VISION_MODEL` | no | The OpenAI model that stands in for the writing model, without and with a photo or video frames. The vision model also describes photos and chooses weekly auto-fill's photos. A classic model (gpt-4o...) and a reasoning model (o-series, gpt-5 onwards) both work: `app/src/lib/llm.ts` sends each the settings it takes. | gpt-6-luna for both (`DEFAULT_OPENAI_MODELS` in `app/src/lib/llm.ts`, since 2026-12-14). Leave them unset: gpt-4o and gpt-4o-mini shut down on 2027-01-14, see "Pinned versions" | A model OpenAI does not know, or one that refuses a setting `llm.ts` sends it: AI is unavailable and the `ai-provider` notice names the model and the setting. |
| `BLOB_READ_WRITE_TOKEN` | yes | Vercel Blob: every upload and stored file. | uploads fail | Uploads and publishing of new files fail. |
| `BLOB_STORE_ID` | no | The Blob store's id, used only when the token is missing or malformed. | taken from the token | A different store from the token's is a misconfiguration. |
| `BLOB_ALLOWED_HOSTS` | no | Extra file hosts accepted besides our own Blob store, comma-separated. | only our store | A wrong host: files from it are refused. |
| `BLOB_STORAGE_LIMIT_BYTES` | no | The service's file-storage ceiling; self-serve uploads stop at 70%. | 1000000000 (Vercel Hobby's 1 GB) | See "File storage is filling". |
| `VERCEL_BLOB_API_URL` | no | Points file storage at another Blob API. Only CI's browser tests set it, to their local mock store; on a loopback address it also lets file addresses on this machine through. | the real Vercel Blob API | Never set it in Vercel: uploads would go nowhere, and a loopback value would let the live site fetch from its own machine. |
| `LIMIT_POSTS_PER_DAY` | no | Posts going out per UTC day per workspace (0 blocks all). | 20 | Workspaces are refused sooner or later than meant. |
| `LIMIT_X_POSTS_PER_MONTH` | no | X posts per UTC month per workspace. | 30 | As above; X costs about 2 cents a post. |
| `LIMIT_YOUTUBE_UPLOADS_PER_DAY` | no | YouTube uploads per Pacific day per workspace. | 10 | As above. |
| `YOUTUBE_DAILY_UPLOAD_LIMIT` | no | YouTube uploads per Pacific day for the whole service (Google's `videos.insert` bucket); see "YouTube's daily allowances". | 100 | Above Google's allowance: uploads are refused by Google and wait; `0` stops YouTube uploads. |
| `LIMIT_STORAGE_MB` | no | Media storage per workspace, in megabytes. | 5120 (5 GB) | As above. |
| `INNGEST_EVENT_KEY` | yes | Lets the app send events to Inngest (read by the Inngest library itself). | none: no event reaches Inngest | Posts are never handed off, so nothing publishes; the jobs that send notices run through Inngest too, so check the Inngest dashboard when posts stop going out. Copy it from Inngest (Manage, Event keys) and redeploy. |
| `INNGEST_SIGNING_KEY` | yes | Lets Inngest call the app's /api/inngest and the app trust those calls (read by the Inngest library itself). | none: Inngest's calls are refused | No job runs, including the scheduler and the self-check, so no notice comes; check the Inngest dashboard when posts stop going out. Copy it from Inngest (Manage, Signing key), redeploy and resync. |
| `INNGEST_PLAN_CONCURRENCY` | no | The highest concurrency one Inngest function may declare on the plan; every limit is clamped to it. | 5 (Inngest Free) | Above the plan's limit: Inngest rejects the whole app at sync. |
| `PUBLISH_CONCURRENCY_PER_WORKSPACE`, `PUBLISH_CONCURRENCY_GLOBAL` | no | Concurrent publish steps per workspace and in all. | 20 and 80, then clamped to `INNGEST_PLAN_CONCURRENCY` | An invalid value uses the default. |
| `LARGE_UPLOAD_PLATFORMS` | no | Platforms that upload a video over 50 MiB in chunks (any of youtube, x, tiktok, linkedin). | none | Unknown names are ignored. |
| `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET` | the secret | Meta's app, for Facebook Pages and Instagram. | Facebook and Instagram cannot be connected | Connecting and token refresh fail at Meta. |
| `FACEBOOK_PAGE_REDIRECT_URI`, `INSTAGRAM_REDIRECT_URI` | no | Meta's callback addresses; each must match the app's settings at Meta exactly. | the platform cannot be connected | Meta refuses the sign-in with a redirect error. |
| `META_WEBHOOK_VERIFY_TOKEN` | yes | The token Meta's webhook subscription is verified with. | the webhook cannot be verified | Meta cannot subscribe the webhook. |
| `GOOGLE_GBP_CLIENT_ID`, `GOOGLE_GBP_CLIENT_SECRET` | the secret | Google's client for Business Profile and YouTube. | Google Business Profile and YouTube cannot be connected | `platform-credentials` notice on a refresh refused as `invalid_client`. |
| `GOOGLE_GBP_REDIRECT_URI`, `YOUTUBE_REDIRECT_URI` | no | Google's callback addresses; each must match the client at Google exactly. | the platform cannot be connected | Google refuses the sign-in with a redirect error. |
| `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | the secret | LinkedIn's app. | LinkedIn cannot be connected | `platform-credentials` notice on a refresh refused as `invalid_client`. |
| `LINKEDIN_REDIRECT_URI` | no | LinkedIn's callback address. | LinkedIn cannot be connected | LinkedIn refuses the sign-in with a redirect error. |
| `PINTEREST_APP_ID`, `PINTEREST_APP_SECRET`, `PINTEREST_REDIRECT_URI` | the secret | Pinterest's app and callback address. | Pinterest is not listed in Settings | Connecting and token refresh fail at Pinterest. |
| `PINTEREST_API_ENV` | no | `sandbox` is test mode (every call goes to Pinterest's API Sandbox); unset, empty, `live` or `production` is live. | live | Any other value (a typo such as `sandbx`) runs test mode, is logged once as an error, and the daily self-check names the value and the two valid ones. |
| `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `TIKTOK_REDIRECT_URI` | the secret | TikTok's app and callback address. | TikTok cannot be connected | Connecting and token refresh fail at TikTok. |
| `X_CONSUMER_KEY`, `X_CONSUMER_SECRET`, `X_CALLBACK_URL` | the secret | X's app (OAuth 1.0a) and callback address. | X cannot be connected | Connecting fails at X; credits or access refused bring the `x-access` notice. |
| `BILLING_ENABLED`, `BILLING_TRIAL_DAYS`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | the Stripe ones | Billing: see "Switching billing on (and off)". | billing off; 14 trial days | See that section. |
| `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO` and their `_YEARLY` twins | no | The Stripe price ids of each plan, monthly and yearly. | a monthly one unset: that plan can't be bought; a yearly one unset: that plan is offered monthly only | See "Switching billing on (and off)". |
| `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN` | no | Error reports to Sentry, server and browser. | no Sentry | Nothing else depends on it. |
| `LOG_LEVEL` | no | Log verbosity: error, warn, info or debug. | info in production | An unknown value uses the default. |
| `MEDIA_UPLOAD_ROOT` | no | Self-hosting only: the folder of the local file store. Not used on Vercel. | the app's uploads folder | Not used in production. |

## What no code here can report

These services email the account owner directly. Keep those emails on and read them. The service runs on their free plans, and each has a wall; what an upgrade costs, and whether to pay it, is the owner's decision, not the code's.

1. **Vercel** (Hobby): usage and billing alerts, failed deployments, function limits. Blob holds 1 GB, with 10 GB of transfer and 2,000 uploads a month; past any of them Blob is unavailable for every customer for 30 days. Functions have a monthly CPU allowance too. Watch: Vercel, project `vibesocials`, Usage. The app counts only Blob storage (`storage-high`, above). Consider a paid plan before billing is switched on (Hobby is for non-commercial use), or when Usage nears any Blob figure.
2. **Neon**: compute hours used (the database stopped on 21-22 Nov when the free hours ran out) and storage. The Build plan ($10 a month) includes 250 compute hours a month and 5 GB of storage (from Neon's billing page, 15 Dec 2026; December used about 4 hours a day); at 90 client workspaces posting daily the database grows by about 0.5 GB a year, mostly post history kept on purpose. Watch: Neon, project, Usage.
3. **Inngest** (Free): 50,000 executions a month (each run and each step); at the quota Inngest pauses every function: scheduled posts stop going out, retries and the daily jobs stop, this self-check included. The Monday email (`monday-email`, Mondays 13:30 UTC) is one run with one step a week, about 9 executions a month. Nothing here reports the month's use. Watch: the Inngest dashboard's usage page, weekly. When the month looks short, consider the paid plan before the quota is reached; if it was reached, posts more than 2 hours late are given up when it resumes (see "What a scheduled post does when it is late").
4. **Resend** (free): 100 emails a day AND 3,000 a month, for all email together, and bounces. The app counts the day (`EMAIL_DAILY_LIMIT`) but not the month. The Monday email adds at most one email per owner and workspace a week, all on Monday; it is routine, so it stops at 60% of the day, and one that is held is not sent later. When Resend stops, none of the notices above arrive either. Watch: Resend's dashboard, Usage; consider a paid plan when the "Emails held or refused" line repeats or the monthly quota email arrives. After a hard bounce or a spam complaint Resend puts the address on its suppression list and skips every later email to it, while the app still counts them as sent: when someone says no email arrives (password resets, failures, the monthly report), look the address up in Resend, Emails, Suppressions (resend.com/emails/suppressions) and, once their mailbox works again, remove it with the more options button, Remove email address (Resend's docs, checked 8 Dec 2026).
5. **The domain, vibesocials.wtf**, at the registrar: if it lapses, the site, sign-in, every platform's sign-in return address, the email sending domain, every link already emailed and hello@vibesocials.wtf all stop, and the registrar's own warning cannot arrive at that address. Keep auto-renew on with a card that will not expire before the renewal, make sure the registrar's emails go to an address outside vibesocials.wtf, and check the renewal date once a year.
