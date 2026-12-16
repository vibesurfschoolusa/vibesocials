# Pinterest setup

Pinterest was added on 2026-11-10 (API v5). It is live: Settings, the client connect link and Help list it, because the three environment variables below are set in production.

## Status (16 Dec 2026)

- The app ("Vibe Socials by Vibe Surf School", id 1637103, under the Pinterest account "Vibe Surf School") has **Standard access** since 16 Dec 2026, so Pins are visible to everyone. The upgrade was submitted on 2 Dec 2026 with a recorded demo and sat unreviewed for two weeks; a question through Pinterest's Help Center (topic "API Access") got it approved the same day, and Pinterest Support said app approvals are running late. If a later request stalls, ask there.
- Test mode is off: `PINTEREST_API_ENV` was removed from Vercel Production on 16 Dec 2026 ("Turn it off" below). Before that, production ran in test mode from 2 Dec, because Pinterest refuses a Trial app's Pins in production (403 code 29).

## When Pinterest approves the app (Trial access)

1. On https://developers.pinterest.com/apps/ open the app and add the redirect URI:
   `https://vibesocials.wtf/api/auth/pinterest/callback`
2. In Vercel (project `vibesocials`, Production) add, as Sensitive:
   - `PINTEREST_APP_ID`: the app id
   - `PINTEREST_APP_SECRET`: the app secret
   - `PINTEREST_REDIRECT_URI`: `https://vibesocials.wtf/api/auth/pinterest/callback`
3. Redeploy production. Settings > Connections now lists Pinterest.
4. Connect, choose a board, and publish one photo and one short video. With Trial access a Pin is visible only to the account that created it.
   - Pinterest does answer a Trial app's Pin with that 403 (confirmed 2 Dec 2026), so the test and the demo video run in test mode: see "Test mode" below.
5. Check the items under "Not yet confirmed against the live API" below and fix what differs.

## Getting Standard access (Pins visible to everyone)

Pinterest asks for a video demo of the integration: the whole sign-in on Pinterest's own screen, choosing the board, and a Pin being created and shown on Pinterest. Record it with the Trial app (the same way as the Meta, Google and LinkedIn review videos, `C:\Users\Klaus\Videos\tiktok-demo\reviews\build_review.py`), then request the upgrade on the app's page. One upgrade request can be open at a time.

## Test mode (Pinterest's API Sandbox)

Why: on 2 Dec 2026 the first real photo Pin was refused with HTTP 403, `{"code":29,"message":"Apps with Trial access may not create Pins in production https://api.pinterest.com - use API Sandbox https://api-sandbox.pinterest.com instead."}`. Standard access needs a demo video of the app creating a Pin, so the demo is recorded in test mode.

What it does, when `PINTEREST_API_ENV` is `sandbox` (any case; anything else, or unset, is live mode, exactly as before):

- Every Pinterest API call (token exchange and refresh, `/user_account`, `/boards`, `/pins`, `/media`, Pin analytics) goes to `https://api-sandbox.pinterest.com/v5` (`pinterestApiBaseUrl` in `src/lib/pinterestApi.ts`). The sign-in page is still `https://www.pinterest.com/oauth/`.
- A connection made in test mode is saved with `apiEnv: "sandbox"` in its metadata. A sandbox token does not work live, nor the reverse, so a connection made in the other mode makes no Pinterest call: it is marked for reconnecting and the post fails with "Reconnect Pinterest in Settings, then retry".
- The daily Connection Health Sweep (04:45 UTC) marks every Pinterest connection made in the other mode for reconnecting, without calling Pinterest, so Settings, Create, the client page, Needs you and the daily digest show Reconnect before a post fails, and the owners get the reconnect email (`flagPinterestApiEnvMismatches` in `src/server/platforms/connectionHealth.ts`).
- A new sandbox has no boards. When the connect finds none, it makes one named "Vibe Socials" and connects to it. In live mode the app never creates a board.
- Videos do not work: the sandbox has no video Pins. A video to Pinterest fails at once with "Pinterest's test mode takes photos only, so this video wasn't posted to Pinterest. It will work once Pinterest approves Vibe Socials."
- The daily post numbers skip Pinterest (a sandbox Pin's numbers mean nothing).
- Settings > Connections says so on the Pinterest card, and so does the client's /c page.
- Pinterest counts as still reviewing the app (`appReviewOpen` in `src/lib/platformApproval.ts`): /help, the client connect link's note and the owner's email when a client connects say so, the dashboard's first step does not name Pinterest, and the Privacy page's Pinterest paragraph describes the test area.

Turn it on: in Vercel (project `vibesocials`, Production) add `PINTEREST_API_ENV` = `sandbox`, redeploy, then reconnect Pinterest in Settings (the live connection stops working until you do).

Turn it off (once Pinterest grants Standard access; the full list, with what to check live, is in `docs/OPERATING.md`):

1. Remove `PINTEREST_API_ENV` in Vercel. Every "still reviewing" text, the dashboard's first step, the Settings card, /c and the photos-only rule follow it; nothing else in code needs changing.
2. The Privacy page's Pinterest paragraph changes with it (no test area; the Pins' numbers are read), so release a commit that moves the date to that day in exactly three places: `PRIVACY_LAST_UPDATED` in `app/src/lib/legalLastUpdated.ts`, the day `app/src/lib/legalLastUpdated.test.ts` pins on purpose, and the Privacy snapshot (from `app/`: `DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5499/unused" npx vitest run src/app/publicPagesBillingOff.test.ts -u`, then check the date is its only change). Its deployment is the redeploy the variable needs.
3. Run the Connection Health Sweep once from the Inngest dashboard (or wait for 04:45 UTC). It marks every test-mode connection for reconnecting, so customers see Reconnect.
4. Reconnect Pinterest in Settings. If Reconnect is refused as a different account (see "Not yet confirmed" below), use Switch account in Settings; for a client who connected through a connect link, disconnect Pinterest in Settings and send them a new connect link (they cannot switch on /c).
5. The dashboard's first step names Pinterest from then on (it reads the Pinterest row's `testMode` from the connections list).

Pins made in the sandbox are not moved to the real account. Pinterest's sandbox page says sandbox boards and Pins are visible to their owner on pinterest.com, and to no one else.

## What the integration does

- Scopes: `boards:read`, `boards:write`, `pins:read`, `pins:write`, `user_accounts:read` (`src/lib/oauthScopes.ts`). Pinterest lists `boards:write` as required for creating a Pin; in live mode the app never creates or edits a board (test mode makes one board in an empty sandbox, see below).
- Connect: reads the username (`GET /user_account`) and the boards (`GET /boards`). One board connects straight away; several open the "Choose which Pinterest board to post to" dialog; none gives a message asking to create a board. Secret boards are not listed (the app does not ask for `boards:read_secret`). To post to another board, use Switch account and choose again.
- Photo: `POST /pins` with the photo's public URL.
- Video: `POST /media`, upload to the URL Pinterest returns, wait for processing (`GET /media/{id}`, checked every 30 s for up to about 6 minutes), then `POST /pins`. The cover is the frame at second 1.
- Title: the post's own caption fitted to 100 characters. Description: the full caption cut to 800. Link: the workspace's website from Settings > Posts and emails, when one is saved; if Pinterest refuses the Pin with the link, it is created without it.
- Tokens: the access token lasts 30 days and is refreshed by the daily connection-health sweep; each refresh also renews the 60-day refresh token.

## Not yet confirmed against the live API

Confirmed 2 Dec 2026: a Trial app may not create Pins in production (403, code 29); that is why test mode exists.

Confirmed 16 Dec 2026, live, the day Standard access came: a photo Pin (JPEG, by `image_url`) was made in 4 seconds; a 10-second, 2 MB `.mov` video Pin took 2 min 36 s, Pinterest answering "still processing" at four checks 30 s apart and done at the fifth, well inside `PINTEREST_STATUS_MAX_CHECKS` (12, in `src/server/platforms/pinterestClient.ts`). Both Pins carried the workspace website as their link, opened signed out, and were then deleted. In live mode the board chooser also listed "Vibe Socials", the board test mode made, beside the account's real board "Social": a test-mode board shows up live, so pick the real one.

- How long processing takes for a longer or larger video.
- How long Pinterest keeps an uploaded video that has no Pin yet (`PINTEREST_MEDIA_MAX_AGE_MS`).
- The status Pinterest answers for a refresh with a dead refresh token. A 400 ends in "reconnect". A 401 does not: a wrong app secret gives a 401 too, and must not mark every customer's connection as broken. A dead connection is then caught when a post is refused.
- Whether a 429 carries `Retry-After` (without it the run's own backoff applies).
- Which image formats `image_url` accepts beyond JPEG and PNG.
- Whether the sandbox gives a Pinterest account the same id as live. If not, Reconnect after test mode is turned off is refused as a different account, and the connection must be replaced with Switch account (or, for a client, a disconnect and a new connect link). Still open after 16 Dec 2026: no test-mode connection was left when test mode ended (the owner's had been disconnected, and the sweep flagged none), so the first live connection was a plain Connect.
