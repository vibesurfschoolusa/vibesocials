# Weekly auto-fill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each week the app picks the best new photos and videos, writes their captions and schedules them into the workspace's free posting times, with no step needed from anyone.

**Architecture:** A daily Inngest cron finds workspaces due a fill (Thursday to Sunday in the owner's time zone) and sends one event per workspace; a per-workspace Inngest function prepares the run, asks the AI once to rank the candidates, writes one caption per post (one step each), books ordinary scheduled posts and emails the owners. Video frames are captured in the browser when a file arrives and stored in their own table so the server can show videos to the AI.

**Tech Stack:** Next.js 16 (App Router), TypeScript, Prisma/Postgres (Neon), Inngest, OpenAI chat completions (gpt-6-luna), Vitest, Resend.

**Spec:** `docs/superpowers/specs/2026-12-16-weekly-auto-fill-design.md` (approved by the owner 16 Dec 2026). Read it before any task.

## Global Constraints

- Follow `CLAUDE.md` (repo root). Never read `app/.env.local`; never run `next build`/`next dev`/`npm run build`/`npm run dev`/Playwright; never run a prisma command that reaches a database; never push or merge `main`; no new dependency.
- Run every command from `app/`. Tests: `DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5499/unused" npx vitest run <path>`. Also `npx tsc --noEmit -p .` and `npx eslint src` before each commit.
- Database changes are additive only: new nullable columns, columns with a constant default, new tables, new indexes. The previous deployment must keep working against the new schema.
- Every query on customer data is scoped to the workspace from `getWorkspaceContext()` / `requireOwnerContext()` (`src/lib/workspace.ts`). Owner-only actions check the role. Every new route is rate-limited with `checkRateLimit` (`src/lib/rateLimit.ts`), refuses a rendered-workspace mismatch with `renderedWorkspaceRefusal` and a paused workspace with `accessBlockResponse`, as the neighbouring routes do.
- Background work: the new cron runs once a day (`"0 14 * * *"`, a free slot in the cadence map in `src/server/jobs/inngest-functions.ts`) in at most two steps.
- TikTok is never auto-filled. Default platforms: `instagram`, `facebook_page`, `google_business_profile`, `youtube`. Offered: those plus `x`, `linkedin`, `pinterest`.
- The pool: photos and videos added in the last 60 days, never used in a post, not marked "not for auto-fill", at most 30 newest. Fill now covers 12 hours from now to 7 days from now. Weekly runs fill next Monday 00:00 to the following Monday 00:00 in the owner's time zone, on Thursday to Sunday.
- The children setting defaults to "leave out" (`autoFillIncludeChildren = false`).
- Text people read is plain and specific, and the exact copy in this plan is used as written. Comments explain why. Files end in LF (check with `git ls-files --eol <file>` after writing; Python on this machine writes CRLF in text mode).
- Tests sit beside the code as `*.test.ts`. Write the test first, run it, watch it fail, then implement.
- Commit after each task on branch `feat/weekly-auto-fill`, ending each message with the two attribution lines:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_018Z55wGoCoVnuKRL5v4QTV2`.

## Review Focus

- A posting time that falls in a daylight-saving gap (Sun 8 Mar 2026 02:30 America/Chicago) or overlap (Sun 1 Nov 2026 01:30) is booked once, at a real instant: the gap moves forward by the gap, the overlap takes the first occurrence. Test in Task 2.
- A picked file deleted in Media, or posted by hand in Create, between the pick and the booking is skipped and its time left empty, without failing the run. Test in Task 8.
- The AI's ranking answer wrapped in a code fence or prose, naming an image number that does not exist, or naming one twice, still yields a clean ordered list; a reply with no usable JSON is a failure. Test in Task 7.
- Posting times all removed, or every ticked platform disconnected, after auto-fill was turned on: the run books nothing and sends no "booked" email with an empty list. Test in Task 10.
- A post already at a posting time (auto-filled earlier, or made by hand, scheduled or draft) holds that time, so Fill now and the Thursday run never book the same time twice. Test in Task 2 (free times) and Task 10 (run reads taken times).

---

### Task 1: Database schema and migration

**Files:**
- Modify: `app/prisma/schema.prisma`
- Create: `app/prisma/migrations/20261216120000_weekly_auto_fill/migration.sql`
- Test: `app/src/lib/autoFillMigration.test.ts`

**Interfaces:**
- Produces (Prisma, used by every later task):
  - `Workspace.autoFillEnabledAt DateTime?` (null = off), `autoFillUserId String?` (the owner who turned it on; no foreign key, like `createdById`), `autoFillTimeZone String?` (IANA zone saved when turned on), `autoFillPlatforms Platform[] @default([])`, `autoFillIncludeChildren Boolean @default(false)`, relation `autoFillRuns AutoFillRun[]`.
  - `MediaItem.autoFillSkippedAt DateTime?` (set = not for auto-fill), relation `videoFrames MediaVideoFrames?`.
  - `PostJob.autoFillRunId String?` (no foreign key, like `seriesId`) with `@@index([autoFillRunId])`.
  - `model AutoFillRun { id String @id @default(cuid()); workspaceId String; kind String /* "week" | "now" */; weekKey String? /* YYYY-MM-DD of the Monday, owner's zone; weekly runs only */; periodStart DateTime; periodEnd DateTime; status String @default("started") /* "started" | "done" | "failed" */; attempts Int @default(1); filesConsidered Int @default(0); postsBooked Int @default(0); emptyTimes Int @default(0); leftOutForChildren Int @default(0); emailedAt DateTime?; createdAt DateTime @default(now()); updatedAt DateTime @updatedAt; workspace Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade); @@unique([workspaceId, weekKey]); @@index([workspaceId, createdAt]) }`
  - `model MediaVideoFrames { mediaItemId String @id; workspaceId String; frames Json? /* up to 3 JPEG data URLs; null when capture failed */; durationSec Float?; captureFailedAt DateTime?; createdAt DateTime @default(now()); updatedAt DateTime @updatedAt; mediaItem MediaItem @relation(fields: [mediaItemId], references: [id], onDelete: Cascade); @@index([workspaceId]) }`

- [ ] **Step 1: Write the failing test** `autoFillMigration.test.ts`, reading the SQL file as text (pattern: `src/lib/billingMigration.test.ts`):
  - `it("only adds: no DROP, no ALTER COLUMN, no RENAME")` — `expect(sql).not.toMatch(/\bDROP\b|\bALTER\s+COLUMN\b|\bRENAME\b/i)`.
  - `it("adds every Workspace column nullable or with a constant default")` — the five `ALTER TABLE "Workspace" ADD COLUMN` lines exist; `autoFillPlatforms` has `NOT NULL DEFAULT ARRAY[]::"Platform"[]`; `autoFillIncludeChildren` has `NOT NULL DEFAULT false`; the other three have no `NOT NULL`.
  - `it("creates AutoFillRun with a unique (workspaceId, weekKey) and cascades from Workspace")`.
  - `it("creates MediaVideoFrames cascading from MediaItem")`.
  - `it("indexes PostJob.autoFillRunId")`.
- [ ] **Step 2: Run it and watch it fail** — `npx vitest run src/lib/autoFillMigration.test.ts`; expected: FAIL (file not found).
- [ ] **Step 3: Write the schema changes and `migration.sql`** by hand (no `prisma migrate`), with a comment at the top saying each change is additive and why the previous code ignores it (pattern: `20261205021500_website_line`). Comment each new schema field with why it exists, as the neighbouring fields are.
- [ ] **Step 4: Validate and generate** — `DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5499/unused" npx prisma validate` then `... npx prisma generate`; expected: "The schema ... is valid" and the client generated.
- [ ] **Step 5: Run the test** — expected: PASS. Then `npx tsc --noEmit -p .` — expected: no errors.
- [ ] **Step 6: Commit** — `feat(auto-fill): database fields for the weekly auto-fill`.

### Task 2: Time zone, week and free-time helpers; settings parsing

**Files:**
- Create: `app/src/lib/autoFill.ts`
- Test: `app/src/lib/autoFill.test.ts`

**Interfaces:**
- Consumes: `PostingSlot`, `SLOT_LEAD_MS`, `SLOT_TAKEN_WITHIN_MS` from `src/lib/postingSlots.ts`; `Platform` from `@prisma/client` (type only; this file must stay free of server-only imports so the Settings card can import it).
- Produces:
  - `AUTO_FILL_OFFERED_PLATFORMS: readonly Platform[]` = `["instagram", "facebook_page", "google_business_profile", "youtube", "x", "linkedin", "pinterest"]`
  - `AUTO_FILL_DEFAULT_PLATFORMS: readonly Platform[]` = `["instagram", "facebook_page", "google_business_profile", "youtube"]`
  - `AUTO_FILL_POOL_DAYS = 60`, `AUTO_FILL_MAX_CANDIDATES = 30`, `FILL_NOW_LEAD_MS = 12 * 3_600_000`, `FILL_NOW_SPAN_MS = 7 * 86_400_000`
  - `isUsableTimeZone(zone: unknown): zone is string`
  - `zonedWallTimeToUtc(wall: { year: number; month: number /* 1-12 */; day: number; hour: number; minute: number }, timeZone: string): Date`
  - `weekToFill(now: Date, timeZone: string): { weekKey: string; start: Date; end: Date } | null` — null unless the local weekday is Thursday, Friday, Saturday or Sunday; otherwise next Monday 00:00 local to the Monday after.
  - `fillNowPeriod(now: Date): { start: Date; end: Date }`
  - `freeAutoFillTimes(slots: readonly PostingSlot[], taken: readonly Date[], period: { start: Date; end: Date }, timeZone: string, now: Date): Date[]` — ascending; each slot's wall time on each matching local day inside `[start, end)`; skips times before `now + SLOT_LEAD_MS` and times within `SLOT_TAKEN_WITHIN_MS` of a taken time.
  - `interface AutoFillSettingsInput { enabled: boolean; platforms: Platform[]; includeChildren: boolean; timeZone: string }`
  - `parseAutoFillSettings(body: unknown): { ok: true; value: AutoFillSettingsInput } | { ok: false; error: string }`

- [ ] **Step 1: Write the failing tests** in `autoFill.test.ts`:
  - `zonedWallTimeToUtc`: `{2026,3,7,9,0}` Chicago → `2026-03-07T15:00:00.000Z`; `{2026,3,8,9,0}` → `2026-03-08T14:00:00.000Z`; gap `{2026,3,8,2,30}` → `2026-03-08T08:30:00.000Z`; overlap `{2026,11,1,1,30}` → `2026-11-01T06:30:00.000Z`; `{2026,12,22,9,0}` in `Europe/Berlin` → `2026-12-22T08:00:00.000Z`.
  - `weekToFill`: Thu 17 Dec 2026 15:00Z, Chicago → `{ weekKey: "2026-12-21", start: 2026-12-21T06:00:00Z, end: 2026-12-28T06:00:00Z }`; Wed 16 Dec 2026 15:00Z → `null`; Sun 20 Dec 2026 15:00Z → weekKey `"2026-12-21"`; Mon 21 Dec 2026 03:00Z (still Sunday 20 Dec 21:00 in Chicago) → weekKey `"2026-12-21"`.
  - `freeAutoFillTimes`: slots Tue 09:00, Thu 09:00, Sat 10:00 (`day` 2, 4, 6), period of the `weekToFill` week above, `now` Thu 17 Dec 15:00Z, no taken → `[2026-12-22T15:00Z, 2026-12-24T15:00Z, 2026-12-26T16:00Z]`; with taken `2026-12-24T15:03Z` → Thursday's time left out; a period starting less than 10 minutes after `now` leaves out a slot at the start; a slot on 8 Mar 2026 02:30 Chicago appears once, at `08:30Z`.
  - `parseAutoFillSettings`: a valid body passes and drops duplicate platforms; `platforms` containing `"tiktok"` → error `"TikTok can't be auto-filled: TikTok asks you to choose each post's settings yourself."`; an unknown platform → `"Unknown platform."`; `enabled: true` with `platforms: []` → `"Choose at least one platform for auto-fill."`; `timeZone: "Mars/Base"` → `"Your browser's time zone wasn't recognised. Reload the page and try again."`; a non-boolean `enabled` or `includeChildren` → `"Send enabled and includeChildren as true or false."`.
- [ ] **Step 2: Run and watch them fail** — `npx vitest run src/lib/autoFill.test.ts`; expected: FAIL (module not found).
- [ ] **Step 3: Implement `src/lib/autoFill.ts`.** `zonedWallTimeToUtc`: take the wall time as if UTC, read the zone's offset at that instant with `Intl.DateTimeFormat(…, { timeZone, hourCycle: "h23", year…second })`, subtract it, then read the offset again at the result and correct once more; when the two offsets differ and the corrected instant does not show the requested wall time, the time is in a gap: return the instant one gap later. Local weekday and date for `weekToFill` come from the same formatter.
- [ ] **Step 4: Run the tests** — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): week, time zone and free-time rules`.

### Task 3: One shared caption writer

**Files:**
- Create: `app/src/server/ai/captionWriter.ts`
- Modify: `app/src/app/api/posts/auto-caption/route.ts` (the recent-captions read and everything from the brand pieces to the cleaned caption move out; the route keeps its checks, limits and HTTP answers)
- Test: `app/src/server/ai/captionWriter.test.ts`; the existing `app/src/app/api/posts/auto-caption/*.test.ts` must pass unchanged.

**Interfaces:**
- Consumes: `LlmConfig`-shaped value from `resolveLlmConfig()` (`src/lib/llm.ts`), `chatCompletionSettings`, `workspaceBrandVoicePrompt`, `writtenLanguageRule`, `captionVarietyBlock`, `cleanRecentCaptions`, `RECENT_CAPTIONS_LIMIT`, `withoutHashtagSigns`, `truncateUtf16AtWord`, `NO_INVENTED_FACTS_RULE`, `AI_PROVIDER_TIMEOUT_MS`.
- Produces:
  - `readRecentCaptions(workspaceId: string): Promise<string[]>` — the route's current query and its `catch` (returns `[]` on a read error).
  - `type CaptionMedia = { kind: "photo"; imageUrl: string } | { kind: "video"; frames: string[] }`
  - `interface WriteCaptionInput { llm: NonNullable<ReturnType<typeof resolveLlmConfig>>; workspace: Parameters<typeof workspaceBrandVoicePrompt>[0] & { companyWebsite: string | null }; media: CaptionMedia; recentCaptions: string[]; avoidCaptions: string[]; hasOwnCaptions: boolean; platform?: string; tone?: string; maxLength?: number; language?: string; timeoutMs?: number }`
  - `type WriteCaptionResult = { ok: true; caption: string; model: string; modelKind: "vision" | "text" } | { ok: false; reason: "provider_refused" | "failed" | "empty"; status?: number; errorData?: unknown; model: string; modelKind: "vision" | "text" }`
  - `writeCaption(input: WriteCaptionInput): Promise<WriteCaptionResult>` — builds the same system and user prompts as today, sends them with `AbortSignal.timeout(input.timeoutMs ?? AI_PROVIDER_TIMEOUT_MS)`, cleans the answer the same way. A provider refusal is `reason: "provider_refused"` (the route keeps calling `aiProviderRefusedUs` / `notifyOperatorAfterResponse` with `status` and `errorData`). A timeout is thrown, as `fetch` throws it, so callers keep using `isAiTimeoutError`.

- [ ] **Step 1: Write the failing tests** in `captionWriter.test.ts` with `fetch` mocked (`vi.stubGlobal`):
  - `it("sends a photo as one image_url after the text")` — the request body's user content is `[text, { type: "image_url", image_url: { url: imageUrl } }]`; model is `llm.visionModel`.
  - `it("sends a video's frames and says they are still frames")` — the text ends with `"The images are 2 still frames from the video, in order."` and two `image_url` parts follow.
  - `it("adds the brand voice and the no-website rule when the workspace has a website")`.
  - `it("cuts the caption to maxLength at a word end and strips hashtag signs")`.
  - `it("answers provider_refused with the status for a 401")` and `it("answers empty for a blank reply")`.
  - `it("uses timeoutMs when given")` — `AbortSignal.timeout` called with `90_000`.
- [ ] **Step 2: Run them** — `npx vitest run src/server/ai/captionWriter.test.ts`; expected: FAIL (module not found).
- [ ] **Step 3: Move the code** into `captionWriter.ts` unchanged in wording and order, and make the route call `readRecentCaptions` and `writeCaption`, mapping `provider_refused` → the existing 503 path, `failed` → the existing 500 `CAPTION_FAILED_MESSAGE`, `empty` → the existing log line and 500. The description path (`describePhoto`) stays in the route.
- [ ] **Step 4: Run the new tests and the route's tests** — `npx vitest run src/server/ai src/app/api/posts/auto-caption`; expected: all PASS with no change to the route's test files.
- [ ] **Step 5: Commit** — `refactor(ai): one caption writer for the auto-caption route and auto-fill`.

### Task 4: Video frames on the server

**Files:**
- Modify: `app/src/lib/videoFrames.ts` (add `parseDurationSec`)
- Create: `app/src/app/api/media/[id]/frames/route.ts`
- Modify: `app/src/app/api/upload-link/[token]/media/route.ts` (accept frames with the registration)
- Modify: `app/src/lib/mediaDto.ts` and `app/src/app/api/media/route.ts` GET (frame state and the skip mark, without loading the frames)
- Tests: `app/src/lib/videoFrames.test.ts`, `app/src/app/api/media/[id]/frames/route.test.ts`, the upload-link media route's test file, `app/src/lib/mediaDto.test.ts`

**Interfaces:**
- Consumes: `parseVideoFrames`, `MAX_VIDEO_FRAMES` (`src/lib/videoFrames.ts`); Task 1's `MediaVideoFrames`, `MediaItem.autoFillSkippedAt`.
- Produces:
  - `parseDurationSec(value: unknown): number | null | "invalid"` — absent or null → `null`; a finite number `> 0` and `<= 36_000` → itself; anything else → `"invalid"`.
  - `PUT /api/media/[id]/frames` body `{ workspaceId: string; frames: string[]; durationSec: number | null }` or `{ workspaceId: string; captureFailed: true }`. Any member of the workspace. Rate limit `route: "media/frames"`, `limit: 60`, `windowMs: 10 * 60 * 1000`. 404 with the existing gone sentence for a file of another workspace, a deleted file or a photo. Upserts the row (frames + duration, `captureFailedAt: null`; or `frames: null`, `captureFailedAt: now`). Answers `{ ok: true, autoFillFrames: "saved" | "failed" }`.
  - Upload link registration body gains optional `videoFrames`, `durationSec`, `frameCaptureFailed` (same rules); for a video the row is created in the same transaction as the `MediaItem`; invalid values are ignored, never a refusal of the upload.
  - `MediaItemDto` gains `autoFillFrames?: "saved" | "missing" | "failed"` (videos only) and `leftOutOfAutoFill: boolean`. `GET /api/media` selects `videoFrames: { select: { captureFailedAt: true, durationSec: true } }` and never `frames`.

- [ ] **Step 1: Write the failing tests:**
  - `parseDurationSec`: `undefined`→`null`, `12.4`→`12.4`, `0`→`"invalid"`, `"12"`→`"invalid"`, `NaN`→`"invalid"`, `36_001`→`"invalid"`.
  - frames route: signed out → 401; another workspace's file → 404; a photo → 404; a valid body → upsert called with the frames and duration and answer `"saved"`; `{ captureFailed: true }` → upsert with `frames: null` (Prisma `Prisma.DbNull`) and answer `"failed"`; an invalid frame → 400 `"frames must be at most 3 small JPEG images"`; the eleventh minute's 61st call → 429.
  - upload link route: a video with frames creates the frames row in the transaction; a photo with frames creates none; invalid frames still register the file.
  - `toMediaItemDto`: a video with no row → `"missing"`; with `captureFailedAt` → `"failed"`; with a row and no failure → `"saved"`; a photo → no `autoFillFrames`; `autoFillSkippedAt` set → `leftOutOfAutoFill: true`.
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement**, following `src/app/api/media/[id]/route.ts` for the route's auth, workspace and gone answers.
- [ ] **Step 4: Run the tests** (`npx vitest run src/lib/videoFrames.test.ts src/lib/mediaDto.test.ts src/app/api/media src/app/api/upload-link`) — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): save a video's still frames and length when it arrives`.

### Task 5: The "not for auto-fill" mark

**Files:**
- Modify: `app/src/app/api/media/[id]/route.ts` (add `PATCH`)
- Modify: `app/src/app/api/posts/[postJobId]/cancel/route.ts`
- Tests: `app/src/app/api/media/[id]/route.autoFill.test.ts`, `app/src/app/api/posts/[postJobId]/cancel/route.autoFill.test.ts`

**Interfaces:**
- Consumes: Task 1 `MediaItem.autoFillSkippedAt`, `PostJob.autoFillRunId`.
- Produces:
  - `PATCH /api/media/[id]` body `{ workspaceId: string; leaveOutOfAutoFill: boolean }` → sets `autoFillSkippedAt` to now (only when null) or null; any member; rate limit `route: "media/auto-fill-mark"`, `limit: 30`, `windowMs: 10 * 60 * 1000`; answers `{ ok: true, leftOutOfAutoFill: boolean }`.
  - Cancelling a post whose `autoFillRunId` is set marks its `mediaItemId` (`updateMany` where `autoFillSkippedAt: null`, scoped to the workspace) after the cancel succeeds; a post without `autoFillRunId` changes no file.

- [ ] **Step 1: Write the failing tests** — PATCH: member allowed, other workspace 404, non-boolean 400 `"Send leaveOutOfAutoFill as true or false."`, true then false round trip; cancel: an auto-filled post's file is marked, a hand-made post's is not, a lost cancel race marks nothing.
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and the existing cancel and media route tests** — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): a cancelled auto-filled post keeps its file out of later weeks`.

### Task 6: Frames and the mark in the browser

**Files:**
- Modify: `app/src/lib/extractVideoFrames.ts` (add `readVideoForAutoFill`)
- Modify: `app/src/components/media-library.tsx` (capture after upload, backfill, labels, Undo)
- Modify: `app/src/app/u/[token]/send-file.ts` and `upload-link-form.tsx` (capture before registering)
- Tests: `app/src/components/media-library.autoFill.test.ts`, `app/src/app/u/[token]/send-file.test.ts`

**Interfaces:**
- Consumes: Task 4's route and DTO fields, Task 5's PATCH.
- Produces: `readVideoForAutoFill(source: File | string): Promise<{ frames: string[]; durationSec: number | null }>` — the existing frame code plus `video.duration`; on any failure `{ frames: [], durationSec: null }`.

Behaviour, copy exact:
- After the Media page registers a video, it calls `readVideoForAutoFill(file)` and PUTs the result (`captureFailed: true` when no frames). A failure here never shows an error for the upload.
- Backfill: when the Media page has loaded, it takes up to 3 videos on the loaded page with `autoFillFrames === "missing"` and `createdAt` within 60 days, reads each from its URL one after another, and PUTs the result. Once per page load.
- A video card with `autoFillFrames === "failed"` shows `Can't be auto-used: open it in Create to post it.`
- A card with `leftOutOfAutoFill` shows `Left out of auto-fill` and an `Undo` button that PATCHes `leaveOutOfAutoFill: false`.
- The upload link page captures frames for a video before registering it and sends `videoFrames` and `durationSec`, or `frameCaptureFailed: true`; a capture failure never blocks the upload.

- [ ] **Step 1: Write the failing tests** for the four behaviours above (mock `readVideoForAutoFill` and `fetch`; follow the existing `media-library` and `send-file` tests).
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and the existing media library and upload link tests** — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): capture video frames on upload and for older videos`.

### Task 7: The pool and the pick

**Files:**
- Create: `app/src/server/autoFill/pool.ts`, `app/src/server/autoFill/pick.ts`
- Tests: `app/src/server/autoFill/pool.test.ts`, `app/src/server/autoFill/pick.test.ts`

**Interfaces:**
- Consumes: Task 1 fields; Task 2 `AUTO_FILL_POOL_DAYS`, `AUTO_FILL_MAX_CANDIDATES`; `chatCompletionSettings`.
- Produces:
  - `interface PoolFile { id: string; mimeType: string; storageLocation: string; sizeBytes: number; kind: "photo" | "video"; durationSec: number | null; createdAt: Date }`
  - `loadAutoFillPool(workspaceId: string, now: Date): Promise<PoolFile[]>` — where `workspaceId`, `deletedAt: null`, `lastUsedAt: null`, `autoFillSkippedAt: null`, `createdAt >= now - 60 days`, mime `image/*` or `video/*`, and for a video a frames row with frames present; newest first; `take: 30`. Never selects `frames`.
  - `loadFirstFrames(mediaItemIds: string[], workspaceId: string): Promise<Map<string, string[]>>` — the stored frames, read only by the run.
  - `PICK_TIMEOUT_MS = 90_000`
  - `interface PickCandidate { id: string; imageUrl: string }` (a photo's `storageLocation`, or a video's first frame)
  - `buildPickMessages(candidates: PickCandidate[]): unknown[]` — one system message and one user message; the user content is a text part, then for each candidate a text part `Image ${n}` followed by its `image_url` part with `detail: "low"`.
  - `parsePickAnswer(text: string, count: number): { order: number[]; mayShowChild: number[] } | null` — reads the first JSON object in the text (code fences and prose around it allowed) of shape `{ "picks": [{ "image": number, "mayShowChild": boolean }] }`, best first; drops numbers outside `1..count` and repeats; `null` when no such object or no valid pick.
  - `pickBestFiles(llm, candidates: PickCandidate[]): Promise<{ orderedIds: string[]; mayShowChildIds: string[] }>` — throws on a provider error, a timeout or a `null` parse.

The system prompt says, in plain words: rank the images by how good a social media post each would make for a local business; leave out blurry, very dark or near-duplicate images (keep the better of two near-duplicates); favour variety; mark `mayShowChild: true` when a person who may be under 18 is visible; answer only with the JSON shape above.

- [ ] **Step 1: Write the failing tests:**
  - pool: the `findMany` call has every condition listed above (assert the `where`, `orderBy`, `take`, and that `select` has no `frames`); a 61-day-old file is excluded by the date bound.
  - `parsePickAnswer`: plain JSON; JSON in a ```json fence with a sentence before it; image `7` of 5 dropped; image `2` twice → once; `"no picks"` → `null`; `{ "picks": [] }` → `null`.
  - `buildPickMessages`: three candidates → labels `Image 1`..`Image 3` in order, each image `detail: "low"`.
  - `pickBestFiles`: maps numbers back to ids in order; a 500 throws; the request uses `AbortSignal.timeout(90_000)`.
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them** — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): choose the week's files with one AI ranking`.

### Task 8: Booking the posts

**Files:**
- Create: `app/src/server/autoFill/book.ts`
- Modify: `app/src/server/jobs/posting.ts` (`CreatePostJobForExistingMediaParams` gains `autoFillRunId?: string`, written onto the job by `buildPostJobCreateData`)
- Tests: `app/src/server/autoFill/book.test.ts`, one added case in the posting tests

**Interfaces:**
- Consumes: Task 7 `PoolFile`; `createPostJobForExistingMedia`, `MediaItemUnavailableError` (`posting.ts`); `checkDailyPostLimit` (`src/server/usage/workspaceUsage.ts`); `platformFilesReason`, `platformSizeReason` (`src/lib/platformLimits.ts`); the workspace's YouTube default (`src/lib/youtubePrivacy.ts`).
- Produces:
  - `platformsForFile(ticked: readonly Platform[], usable: ReadonlySet<Platform>, file: Pick<PoolFile, "mimeType" | "sizeBytes" | "durationSec">): Platform[]` — ticked ∩ usable, minus TikTok, minus any platform with a files or size reason for this one file; in `PLATFORM_ORDER`.
  - `interface BookItem { file: PoolFile; caption: string; at: Date }`
  - `bookAutoFillPosts(args: { runId: string; workspaceId: string; userId: string; items: BookItem[]; ticked: Platform[]; usable: ReadonlySet<Platform>; youtubePrivacy: "public" | "unlisted" | "private" }): Promise<{ booked: number; skipped: number }>` — for each item in time order: skip when the file already has a job with this `runId` (a retried step), when `platformsForFile` is empty, when `checkDailyPostLimit({ workspaceId, day: at, mode: "schedule" })` refuses, or when the file is gone (`MediaItemUnavailableError`) or already used; otherwise `createPostJobForExistingMedia({ userId, workspaceId, mediaItemId, baseCaption: caption, intent: "scheduled", scheduledFor: at, targetPlatforms, autoFillRunId: runId, ...(targetPlatforms includes youtube ? { youtubeMetadata: { privacyStatus: youtubePrivacy } } : {}) })`. Google's button comes from the workspace default at publish, as today.

- [ ] **Step 1: Write the failing tests:**
  - `platformsForFile`: a photo with all offered platforms ticked and usable → no `youtube`; a 45-second video → no `google_business_profile`; `linkedin` ticked but not usable → left out; `tiktok` ticked → left out.
  - `bookAutoFillPosts`: books two items with `intent: "scheduled"`, their times and `autoFillRunId`; a file whose `createPostJobForExistingMedia` throws `MediaItemUnavailableError` is skipped and the next still booked; a day refused by the limit is skipped; a file already booked for this run is not booked again; YouTube metadata only when YouTube is a target.
  - posting: `buildPostJobCreateData` writes `autoFillRunId` when given and nothing when not.
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and `npx vitest run src/server/jobs/posting`** — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): book the chosen files as ordinary scheduled posts`.

### Task 9: The emails

**Files:**
- Create: `app/src/server/notifications/autoFillEmail.ts`
- Test: `app/src/server/notifications/autoFillEmail.test.ts`

**Interfaces:**
- Consumes: `sendEmailOutcome` (`email.ts`), `emailDateTime` (`emailTime.ts`), `workspaceLink` (`links.ts`), `htmlToPlainText` (`plainText.ts`), `openSecret` (`src/lib/tokenCrypto.ts`), `uploadLinkUrl` (`src/lib/uploadLink.ts`), `platformLabel`.
- Produces:
  - `type AutoFillEmailKind = "booked" | "nothing_came_in" | "could_not_fill"`
  - `buildAutoFillEmail(params: { kind: AutoFillEmailKind; runKind: "week" | "now"; workspaceName: string; workspaceId: string; posts: { at: Date; caption: string }[]; emptyTimes: number; filesUsed: number; leftOutForChildren: number; reconnect: Platform[]; uploadLink: string | null; timeZone: string | null }): { subject: string; html: string; text: string }`
  - `sendAutoFillEmails(runId: string): Promise<{ sent: number; failed: number }>` — loads the run (kind, counts), its posts (`autoFillRunId`), the workspace's owners with email and time zone, the active upload link, and as `reconnect` the ticked platforms whose connection has `needsReconnect: true`; the kind is `nothing_came_in` when the run considered no files, else `booked`; sends one email per owner with `label: "auto-fill"` and `idempotencyKey: \`auto-fill/${runId}/${userId}\``; sets `emailedAt` when any went. A `booked` run with no posts sends nothing.

Exact copy (`${s}` is `"s"` when the number is not 1; caption first line cut to 60 characters with `…`):
- Subjects: booked/week `Next week is booked: ${n} post${s} for ${workspaceName}`; booked/now `The next 7 days are booked: ${n} post${s} for ${workspaceName}`; nothing `No new photos or videos for ${workspaceName}`; could-not `Next week couldn't be filled for ${workspaceName}`.
- Booked body: `Vibe Socials scheduled these from the photos and videos your team sent.`, one line per post `${emailDateTime(at, timeZone)}  "${firstLine}"`, then `They post by themselves. To change or remove one, open the Queue.` and the button `Open the Queue` → `workspaceLink(workspaceId, "/queue")`.
- When `emptyTimes > 0`: `Only ${filesUsed} new file${s} came in, so ${emptyTimes} posting time${s} ${emptyTimes === 1 ? "is" : "are"} empty.` followed by `Send your team the upload link: ${uploadLink}` or, with no link, `Make an upload link for your team in Settings.`
- When `leftOutForChildren > 0`: `${k} file${s} ${k === 1 ? "was" : "were"} left out because ${k === 1 ? "it" : "they"} may show a child. You can change this in Settings, Weekly auto-fill.`
- For each reconnect platform: `${platformLabel(p)} needs reconnecting, so it was left out. Reconnect it in Settings, Connections.`
- Nothing body: `No new photos or videos came in, so nothing was booked.` plus the upload-link line above.
- Could-not body: `Vibe Socials couldn't fill next week automatically. Try Fill the next 7 days now in Settings, Weekly auto-fill.`

- [ ] **Step 1: Write the failing tests** asserting each subject and line above for: 3 posts, week; 1 post, now; 2 empty times with and without an upload link; 1 left out for children; LinkedIn to reconnect; nothing came in; could not fill; a booked run with no posts sending nothing; one email per owner with the idempotency key; times shown in each owner's own zone.
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement**, following `clientUploadEmail.ts` for the HTML shell and escaping.
- [ ] **Step 4: Run them** — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): the weekly email`.

### Task 10: The run and the background functions

**Files:**
- Create: `app/src/server/autoFill/run.ts`
- Modify: `app/src/server/jobs/inngest-functions.ts` (two functions, added to `inngestFunctions`, cadence map comment updated with 14:00)
- Modify: `app/src/lib/planFeatures.ts` (add `"autoFill"` to `PLAN_FEATURES`, message `` `Weekly auto-fill is ${CHOOSE}` ``), `app/src/lib/plans.ts` (`GROWTH_FEATURES` starts with `weekly auto-fill, `)
- Tests: `app/src/server/autoFill/run.test.ts`, `app/src/server/jobs/autoFillCron.test.ts`; update the plan-text tests and snapshots the new words change (`npx vitest run src/lib/plans src/lib/planFeatures src/app` shows which; change only those words)

**Interfaces:**
- Consumes: Tasks 2, 3, 7, 8, 9; `isWorkspaceOwner` (`workspace.ts`); `planIncludes(workspace, "autoFill")`; the paused check `workspaceBlock` (`src/lib/workspaceStatus.ts`); `resolveLlmConfig`; `checkWorkspaceAiQuota`; the taken-times query of `src/app/api/posts/scheduled-times/route.ts` (scheduled and draft posts with `scheduledFor` in the period).
- Produces:
  - `AUTO_FILL_RUN_EVENT = "autofill/run.requested"`
  - `type AutoFillRunEventData = { workspaceId: string; kind: "week"; weekKey: string } | { workspaceId: string; kind: "now"; requestedAt: string }`
  - `collectAutoFillDue(now: Date): Promise<{ workspaceId: string; weekKey: string; attempt: number }[]>` — workspaces with `autoFillEnabledAt` set and a usable `autoFillTimeZone` whose `weekToFill` is not null, and whose run for that `weekKey` is missing (`attempt: 1`), `failed` with `attempts < 4` (`attempt: attempts + 1`), or `started` and last updated over 6 hours ago (same).
  - `prepareAutoFillRun(data: AutoFillRunEventData, now: Date): Promise<{ outcome: "skip"; reason: "off" | "owner_gone" | "paused" | "plan" | "done" | "no_times" } | { outcome: "ready"; runId: string; times: string[]; candidates: { id: string; kind: "photo" | "video" }[]; nothingCameIn: boolean }>` — creates the run row (`week`: upsert on `(workspaceId, weekKey)`, incrementing `attempts` and setting `status: "started"` unless it is `done`; `now`: create), works out the free times (Task 2) from the stored posting times and taken times, loads the pool (Task 7). No free times: run `done`, `outcome: "skip", reason: "no_times"`, no email. No pool files: `nothingCameIn: true`.
  - `pickForRun(runId: string): Promise<{ chosen: { id: string; mayShowChild: boolean }[]; leftOutForChildren: number }>` — checks `checkWorkspaceAiQuota` first and throws when it is spent (the run fails and tomorrow tries again); `pickBestFiles` over the pool (videos by their first frame); drops `mayShowChild` files when the workspace does not include children; keeps at most as many as the run has times.
  - `captionForRun(runId: string, mediaItemId: string, alreadyWritten: string[]): Promise<string | null>` — `writeCaption` with `timeoutMs: 60_000`, `recentCaptions` from `readRecentCaptions`, `avoidCaptions: alreadyWritten`; tries twice, returns `null` after two failures; checks `checkWorkspaceAiQuota` first and returns `null` when it is spent.
  - `bookForRun(runId: string, captions: { mediaItemId: string; caption: string | null }[], times: string[]): Promise<{ booked: number; skipped: number }>` — loads the run's workspace (ticked platforms, `autoFillUserId`, YouTube default) and its usable connections (`needsReconnect: false`), pairs captioned files with times in order (a `null` caption leaves its file out and the times move up), calls `bookAutoFillPosts`, then `finishRun`.
  - `finishRun(runId: string, booked: { booked: number }, counts: { filesConsidered: number; emptyTimes: number; leftOutForChildren: number }): Promise<void>` — run `done` with its counts.
  - `markRunFailed(data: AutoFillRunEventData, now: Date): Promise<{ sendCouldNotFill: boolean }>` — run `failed`; `sendCouldNotFill` true only for a `week` run when the owner's local weekday is Sunday.
  - Inngest: `autoFillDaily` — `{ id: "auto-fill-daily", name: "Weekly Auto-fill Daily Check", singleton: { mode: "skip" } }`, `{ cron: "0 14 * * *" }`, steps `collect` then (only when due) `step.sendEvent("start-runs", …)` with event ids `auto-fill/${workspaceId}/${weekKey}/${attempt}`. `autoFillRun` — `{ id: "auto-fill-run", name: "Weekly Auto-fill Run", concurrency: { key: "event.data.workspaceId", limit: 1 }, retries: 2, onFailure: markRunFailed (+ the could-not-fill email when it says so) }`, `{ event: AUTO_FILL_RUN_EVENT }`, steps `prepare`, `pick` (skipped when `nothingCameIn`), `caption-${mediaItemId}` per chosen file in order (each gets the captions written before it), `book`, `email`. Step outputs are ids, times, captions and counts only.

- [ ] **Step 1: Write the failing tests:**
  - `collectAutoFillDue`: Thursday in Chicago with no run → due attempt 1; Wednesday → not due; `failed` with 2 attempts → attempt 3; `failed` with 4 → not due; `done` → not due; an invalid stored zone → not due.
  - `prepareAutoFillRun`: off → `skip "off"`; owner gone → `skip "owner_gone"`; paused → `skip "paused"`; plan lacks the feature → `skip "plan"`; a done week → `skip "done"`; posting times removed → `skip "no_times"` with the run `done` and no email; a post at Tuesday 09:00 already → that time not in `times`; empty pool → `nothingCameIn: true`.
  - `pickForRun`: with children left out, a flagged file is dropped and counted; with children included it stays; picks beyond the number of times are dropped.
  - `captionForRun`: one failure then success → the caption; two failures → `null`; spent quota → `null` without calling the AI.
  - `bookForRun`: three files and three times with the second caption `null` → two posts, at the first and second times; `usable` excludes a connection that needs reconnecting.
  - `planIncludes(workspace, "autoFill")` follows the same rule as the other features (billing off → true; Starter active → false).
  - cron wiring (`autoFillCron.test.ts`, pattern `monthlyReportEmailCron.test.ts`): both functions in `inngestFunctions`; ids, singleton, cron `"0 14 * * *"`, the event trigger and the concurrency key; a run with 2 chosen files runs steps in the order `prepare, pick, caption-a, caption-b, book, email`; a `nothingCameIn` run runs `prepare, email`; a `no_times` skip runs `prepare` only; every ticked platform disconnected books nothing and `email` sends nothing (assert `sendAutoFillEmails` reports 0 sent).
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them, `npx vitest run src/server/jobs` and the plan-text tests** — expected: PASS (snapshots changed only by the new feature words).
- [ ] **Step 5: Commit** — `feat(auto-fill): the daily check and the per-workspace run`.

### Task 11: The auto-fill routes and the plan feature

**Files:**
- Create: `app/src/app/api/auto-fill/route.ts` (GET, PUT), `app/src/app/api/auto-fill/fill-now/route.ts` (POST)
- Tests: `app/src/app/api/auto-fill/route.test.ts`, `app/src/app/api/auto-fill/fill-now/route.test.ts`

**Interfaces:**
- Consumes: Task 2 `parseAutoFillSettings`, `AUTO_FILL_DEFAULT_PLATFORMS`; Task 10 `AUTO_FILL_RUN_EVENT`; `readPostingSlots`; `planIncludes`, `planFeatureResponse`.
- Produces:
  - `GET /api/auto-fill` (any member) → `{ enabled: boolean; platforms: Platform[] /* the saved list, or AUTO_FILL_DEFAULT_PLATFORMS when never saved */; includeChildren: boolean; timeZone: string | null; postingTimes: number; usablePlatforms: Platform[]; stoppedBecauseOwnerLeft: boolean; lastRun: { kind: "week" | "now"; status: "started" | "done" | "failed"; postsBooked: number; at: string } | null; pausedByPlan?: true }`.
  - `PUT /api/auto-fill` (owner) body `{ workspaceId } & AutoFillSettingsInput` → validates; turning on with no posting times → 400 `Add at least one posting time first (Settings, Posting times).`; plan lacks the feature → the standard plan-feature 403; saves `autoFillEnabledAt` (now when newly on, kept when already on, null when off), `autoFillUserId` = caller when turning on, `autoFillTimeZone`, `autoFillPlatforms`, `autoFillIncludeChildren`; rate limit `route: "auto-fill/settings"`, `limit: 20`, `windowMs: 10 * 60 * 1000`; answers the GET shape.
  - `POST /api/auto-fill/fill-now` (owner) body `{ workspaceId }` → 409 `Turn on weekly auto-fill first.` when off; rate limit `route: "auto-fill/fill-now"`, `limit: 3`, `windowMs: 24 * 60 * 60 * 1000`; sends `{ name: AUTO_FILL_RUN_EVENT, data: { workspaceId, kind: "now", requestedAt }, id: \`auto-fill/now/${workspaceId}/${requestedAt}\` }`; answers 202 `{ ok: true, message: "Filling the next 7 days. You'll get an email in a few minutes." }`.

- [ ] **Step 1: Write the failing tests** for each status and sentence above, plus: a member's PUT → 403 with the existing owner-only sentence; another workspace's id → the rendered-workspace refusal; signed out → 401; a paused workspace's PUT and fill-now → the paused answer; `stoppedBecauseOwnerLeft` true when `autoFillUserId` is no longer an owner.
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement**, following `src/app/api/workspaces/client-links/route.ts` for owner context, plan feature and refusals.
- [ ] **Step 4: Run them** — expected: PASS.
- [ ] **Step 5: Commit** — `feat(auto-fill): settings and Fill now routes`.

### Task 12: The Settings card, the Queue label and Help

**Files:**
- Create: `app/src/components/auto-fill-form.tsx`
- Modify: `app/src/app/settings/page.tsx` (a section after Posting times, `id="auto-fill"`), `app/src/app/settings/sections.ts` (`{ id: "auto-fill", label: "Weekly auto-fill" }` after `posting-times`)
- Modify: `app/src/lib/postsDto.ts` (`autoFilled?: boolean`), `app/src/app/api/posts/route.ts` GET (select `autoFillRunId`, map to `autoFilled`), `app/src/app/queue/queue-view.tsx` (the label)
- Modify: `app/src/app/help/page.tsx` (a "Weekly auto-fill" entry)
- Tests: `app/src/components/auto-fill-form.test.ts`, `app/src/app/settings/sections.test.ts`, `app/src/app/queue/queue-view.autoFilled.test.ts`, `app/src/app/help/page.test.ts`

**Interfaces:**
- Consumes: Task 11 routes and GET shape; Task 2 constants; `localTimeZoneLabel` / the browser's `Intl.DateTimeFormat().resolvedOptions().timeZone` for the PUT.

Exact copy:
- Heading `Weekly auto-fill`; line `Every Thursday, Vibe Socials picks the best new photos and videos, writes their captions and schedules them into next week's posting times.`
- Rows: `Posting times` (`${n} a week` and a `Change` link to `#posting-times`; with none: `Add posting times first.`), `Time zone` (`${zone} (yours)` when it matches the browser, else `${zone}`), `Posts go to` (a checkbox per offered platform; an unusable one shows `(not connected)`; below: `TikTok is not offered: TikTok asks you to choose each post's settings yourself.`), `Children` (radio `Leave out photos and videos that may show a child` / `Include them: our booking form covers photo consent`), `Uses` `Photos and videos added in the last 60 days that have not been posted.`
- Switch label `On`/`Off`; button `Fill the next 7 days now` (owner, only when on), its answer shown as the route's `message` or `error`.
- Last run line: `Last fill: ${postsBooked} post${s} booked, ${date}.` or `The last fill didn't work. Try Fill the next 7 days now.`
- Owner left: `Auto-fill stopped: the owner who turned it on is no longer an owner. Turn it on again to restart it.`
- Members see the settings read-only with `Only an owner can change weekly auto-fill.`
- Queue label on an auto-filled post: `Auto-filled`.
- Help entry: what it does, that nothing needs approving, how to stop a post (Cancel in the Queue keeps that file out of later weeks), the children setting, and that TikTok is not included.

- [ ] **Step 1: Write the failing tests:** the card renders each row and sentence above from a GET answer; turning on PUTs the browser zone and the ticked platforms; Fill now shows the message; a member sees read-only; `settingsSections` lists `auto-fill` after `posting-times`; the Queue shows `Auto-filled` only on a post with `autoFilled: true`; Help mentions `Weekly auto-fill`.
- [ ] **Step 2: Run them** — expected: FAIL.
- [ ] **Step 3: Implement**, following `src/components/posting-slots-form.tsx` for the card's structure and save answers.
- [ ] **Step 4: Run the full suite** — `DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5499/unused" npx vitest run`, `npx tsc --noEmit -p .`, `npx eslint src`; expected: all pass.
- [ ] **Step 5: Commit** — `feat(auto-fill): Settings card, Queue label and Help`.

## After the tasks (lead only)

- Whole-branch review, then a draft PR, CI green (gate: `gh pr checks <N> --json state --jq 'all(.[]; .state=="SUCCESS" or .state=="SKIPPED")'` prints `true`).
- Release only on the owner's yes: fast-forward `main`, push, wait for the production deployment and the Inngest sync, check the live site.
- Live test on Vibe Surf School (owner's yes covers it): set the children setting with the owner, turn auto-fill on, open Media once (backfill), press Fill the next 7 days now, check the email and the Queue, cancel one post, watch one post go out at its time.
