import type { Metadata } from "next";
import type { Platform } from "@prisma/client";
import { redirect } from "next/navigation";
import Link from "next/link";

import { getWorkspaceContext, getWorkspaceMemberCount } from "@/lib/workspace";
import { prisma } from "@/lib/db";
import { countPostsOnce } from "@/lib/countOnce";
import { SettingsForm } from "@/components/settings-form";
import { PostingSlotsForm } from "@/components/posting-slots-form";
import { AutoFillForm } from "@/components/auto-fill-form";
import { autoFillSettingsAnswer } from "@/server/autoFill/settingsAnswer";
import { readPostingSlots } from "@/lib/postingSlots";
import { ConnectionsSection } from "@/components/connections-section";
import { connectionsSectionIntro } from "@/lib/ownerStepAnswers";
import { pinterestApiEnv } from "@/lib/pinterestApi";
import { ConnectLinkSection } from "@/components/connect-link-section";
import { RemountOnClientLinksReplaced } from "@/components/client-links-refresh";
import { TeamSection, type WorkspaceDeletionInfo } from "@/components/team-section";
import { AccountSection } from "@/components/account-section";
import { accountDeletionPreview, loadAccountDeletion } from "@/server/account/accountDeletion";
import { workspaceDeleteLock } from "@/app/api/workspaces/ownerUndoWindow";
import { isOnlyWorkspace, workspaceDeletionRefusal } from "@/server/account/deleteWorkspace";
import { UsageSection } from "@/components/usage-section";
import { WorkspaceLogoControl } from "@/components/workspace-logo-control";
import { PlanSection } from "@/components/plan-section";
import { PlanActions } from "@/components/plan-actions";
import { isWorkspacePayer } from "@/server/billing/payerRefusal";
import {
  PLAN_PORTAL_ONLY_LABEL,
  planGrowthAddsShown,
  planNoPlanYet,
  planPersonalPostNote,
  planReturnNotice,
  planSectionActions,
  planSectionLabel,
} from "@/components/planSectionView";
import { paymentsConfigured, stripeReachable } from "@/lib/billing";
import { isOperatorUser } from "@/lib/operator";
import { workspacePlanNoteShown } from "@/lib/planCopy";
import { getPlanOffers, getYearlyPlanOffers } from "@/server/billing/planPrices";
import { getWorkspaceUsageOrNull, LIMIT_OVERRIDES_SELECT, planChangeRaisesEveryLimit } from "@/server/usage/workspaceUsage";
import { Alert } from "@/components/ui/alert";
import { AnnounceOnPageLoad } from "@/components/ui/announcer";
import {
  describeOAuthResult,
  differentAccountBanner,
  differentAccountKeptMessage,
  shownControl,
  type OAuthResult,
} from "@/lib/oauthResult";
import {
  LOCATION_CLEARED_PARAM,
  accountCheckFailedMessage,
  accountCheckFailedPlatform,
  connectedAccountName,
  locationClearedSettingsMessage,
  reconnectDifferentAccountMessage,
} from "@/lib/differentAccount";
import { advertisedPlatforms } from "@/lib/advertisedPlatforms";
import { platformHelpHref } from "@/lib/platformGuides";
import { platformLabel } from "@/lib/platforms";
import { type ConnectionSummary, toSettingsConnectionSummary } from "@/lib/connectionSummary";
import {
  CONNECTION_EXPIRY_SELECT,
  connectionEndsAt,
  SAME_END_PARAM,
  expiryEnded,
  inExpiryWarningWindow,
  sameEndDateMessage,
} from "@/lib/connectionExpiry";
import type { UserSettings } from "@/lib/userSettings";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import { firstQueryValue } from "@/lib/queryValue";
import { APP_PAGE_CLASS } from "@/lib/pageLayout";
import { SettingsSectionNav } from "@/components/settings-section-nav";

import { accountDeletionCancelsPaidPlan, workspacesHavePaidPlan } from "./paidPlans";
import { settingsPlanNotes } from "./planNotes";
import { settingsSections } from "./sections";

export const metadata: Metadata = {
  title: "Settings | Vibe Socials",
};

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Team Workspaces (Task 6): getWorkspaceContext() covers the auth gate
  // (null when unauthenticated, same as a bare getCurrentUser() check) and
  // additionally resolves the active workspace this page's data now reads
  // from. Task 7 uses `context.role` below to split the Posts and emails/Connections
  // forms into owner-mutation vs member-read-only, and to gate the new Team
  // card's management controls.
  const context = await getWorkspaceContext();

  if (!context) {
    redirect(`/login?callbackUrl=${encodeURIComponent("/settings")}`);
  }

  // R71 pages-a L1: a repeated key arrives as an array; each value is read as its first.
  const query = await searchParams;
  const params = {
    error: firstQueryValue(query.error),
    success: firstQueryValue(query.success),
    billing: firstQueryValue(query.billing),
    locationCleared: firstQueryValue(query[LOCATION_CLEARED_PARAM]),
    sameEnd: firstQueryValue(query[SAME_END_PARAM]),
    read: firstQueryValue(query.read),
  };

  // SEC-1: project only browser-safe fields so passwordHash/email never reach
  // the client component payload. See lib/userSettings.ts.
  const settings: UserSettings & { youtubePrivacyDefault: string | null; websiteLine: string | null } = {
    companyWebsite: context.workspace.companyWebsite,
    defaultHashtags: context.workspace.defaultHashtags,
    websiteLine: context.workspace.websiteLine,
    notifyOnPostComplete: context.user.notifyOnPostComplete,
    notifyDailyDigest: context.user.notifyDailyDigest,
    notifyNewReviews: context.user.notifyNewReviews,
    notifyMonthlyReport: context.user.notifyMonthlyReport,
    notifyMondayEmail: context.user.notifyMondayEmail,
    requireApproval: context.workspace.requireApproval,
    googleButtonType: context.workspace.googleButtonType,
    googleButtonUrl: context.workspace.googleButtonUrl,
    youtubePrivacyDefault: context.workspace.youtubePrivacyDefault,
    businessFacts: context.workspace.businessFacts,
    brandVoice: context.workspace.brandVoice,
    brandVoiceExamples: context.workspace.brandVoiceExamples,
    trackWebsiteLinks: context.workspace.trackWebsiteLinks,
  };

  // Get started's "Read my website": only for an owner whose website is saved and
  // whose box is empty, so an old link never drafts over what someone wrote.
  const readWebsiteOnOpen =
    params.read === "website" &&
    context.role === "owner" &&
    Boolean(settings.companyWebsite?.trim()) &&
    !settings.businessFacts?.trim();

  // Fetch the WORKSPACE's connections (shared by every member — design §2),
  // not just this user's. SEC-1: select only browser-safe columns and map to
  // ConnectionSummary so OAuth tokens (accessToken/refreshToken) and the raw
  // metadata JSON (which holds page access tokens) never reach the client.
  const rows = await prisma.socialConnection.findMany({
    where: { workspaceId: context.workspace.id },
    select: {
      // R79-O: Disconnect and Switch account send it back (toSettingsConnectionSummary).
      id: true,
      accountIdentifier: true,
      metadata: true,
      // platform and the connection-health flag (Roadmap Phase 4), plus
      // R6-pages M1's expiry columns for the warning-window rule. Never
      // scopes/raw metadata beyond the display fields toConnectionSummary
      // reads. R124-T: the tokens stay on the server, read only so one that
      // can't be opened shows Reconnect (lib/db.ts); only the platform list goes on.
      ...CONNECTION_EXPIRY_SELECT,
    },
  });

  const connections: ConnectionSummary[] = rows.map(toSettingsConnectionSummary);
  // R28 new-customer L6: a missing Google permission names the control the
  // platform's row shows (Connect, Reconnect, or none for a working one).
  const rowShown = (platform: Platform) => {
    const row = rows.find((r) => r.platform === platform);
    return shownControl(row && { needsReconnect: row.needsReconnect, reconnectSoon: inExpiryWarningWindow(row, new Date()) });
  };
  let oauthResult: OAuthResult | null = describeOAuthResult(
    { error: params.error, success: params.success },
    { shown: rowShown },
  );
  // R61 new-customer L1: Disconnect only refreshes the page, so ?success=
  // outlives the connection. As on /c, "<Platform> connected." is told only
  // while that platform's row exists and works.
  if (oauthResult?.variant === "success" && oauthResult.platform && rowShown(oauthResult.platform) !== "connected") {
    oauthResult = null;
  }

  // R6 review low 1: a reconnect came back with another account and nothing
  // changed; the sentence names only the connected one, from this workspace
  // (R7-new-customer L2: nothing from the address is shown).
  // R53 client-journey: the reconnect sentence only while the row shows
  // Reconnect (differentAccountBanner); R54 client-journey L1: over a working
  // row, that nothing changed; with no row, nothing.
  const different = differentAccountBanner(params.error, rowShown);
  const differentFrom = different ? connections.find((c) => c.platform === different.platform) : undefined;
  // Anyone can type the parameter: the sentence only for a Business Profile
  // connection that really has no location chosen (R6 fourth review 1).
  const gbpWithoutLocation = connections.some((c) => c.platform === "google_business_profile" && !c.locationName);
  if (
    params.success === "google_business_profile_connected" &&
    params.locationCleared !== null &&
    gbpWithoutLocation
  ) {
    oauthResult = {
      variant: "success",
      platform: "google_business_profile",
      message: locationClearedSettingsMessage(),
    };
  }
  const uncheckedPlatform = accountCheckFailedPlatform(params.error);
  const uncheckedFrom = uncheckedPlatform && connections.find((c) => c.platform === uncheckedPlatform);
  if (uncheckedPlatform && uncheckedFrom) {
    oauthResult = {
      variant: "danger",
      platform: uncheckedPlatform,
      message: accountCheckFailedMessage(connectedAccountName(uncheckedFrom)),
    };
  }
  if (different) {
    oauthResult = !differentFrom
      ? null
      : different.told
        ? {
            variant: "danger",
            platform: different.platform,
            message: reconnectDifferentAccountMessage(different.platform, connectedAccountName(differentFrom)),
          }
        : {
            variant: "danger",
            platform: different.platform,
            message: differentAccountKeptMessage(
              different.platform,
              connectedAccountName(differentFrom),
              context.role === "owner",
            ),
            helpLink: false,
          };
  }
  const now = new Date();
  // Unconfirmed (R7 client-journey): the LinkedIn callback flagged a reconnect
  // whose new sign-in still ends inside the warning window. The date comes
  // from the stored row, and only when it really is in that window.
  const sameEndRow =
    params.success === "linkedin_connected" && params.sameEnd !== null
      ? rows.find((row) => row.platform === "linkedin" && inExpiryWarningWindow(row, now) && !expiryEnded(row, now))
      : undefined;
  if (sameEndRow) {
    // R7 review 2: a warning, as on /c: it worked, but it still ends then.
    oauthResult = {
      variant: "warning",
      platform: "linkedin",
      message: sameEndDateMessage("linkedin", connectionEndsAt(sameEndRow)!),
    };
  }
  const reconnectSoon = rows.filter((row) => inExpiryWarningWindow(row, now)).map((row) => row.platform);
  const endedAt = Object.fromEntries(
    rows.filter((row) => expiryEnded(row, now)).map((row) => [row.platform, connectionEndsAt(row)!.toISOString()]),
  );
  // R13-pages L3: of those, the ends still ahead, so a member's Ends soon row says when.
  const endsAt = Object.fromEntries(
    rows
      .filter((row) => inExpiryWarningWindow(row, now) && !expiryEnded(row, now))
      .map((row) => [row.platform, connectionEndsAt(row)!.toISOString()]),
  );
  // R8-pages L5: the row says LinkedIn kept the date while that warning shows.
  const sameEndAt = sameEndRow ? { linkedin: connectionEndsAt(sameEndRow)!.toISOString() } : {};

  // Posting times (brief 11): read here, not carried in every route's context.
  const slotRow = await prisma.workspace.findUnique({
    where: { id: context.workspace.id },
    select: { postingSlots: true },
  });
  const postingSlots = readPostingSlots(slotRow?.postingSlots);
  const autoFillAnswer = await autoFillSettingsAnswer(context.workspace);
  // The report logo (18b): its public address only, for every member to see.
  // R43 security L2: with the limit override columns, for the usage line.
  const logo = await prisma.workspace.findUnique({
    where: { id: context.workspace.id },
    select: { logoUrl: true, ...LIMIT_OVERRIDES_SELECT },
  });

  // Usage limits (2026-11-10): the same counts the limits are enforced with.
  // Null when they cannot be read: the section says so and the page still renders.
  // R8-pages M1: who reads it, so their own per-person line says "Your".
  const usage = await getWorkspaceUsageOrNull(context.workspace.id, new Date(), context.user.id);
  // 21b: the Stripe columns, read only for owners and only when Stripe is set up.
  const stripeRow =
    context.role === "owner" && stripeReachable()
      ? await prisma.workspace.findUnique({
          where: { id: context.workspace.id },
          select: { stripeCustomerId: true, planEndsAt: true },
        })
      : null;
  // R8-new-customer L1 and R92-B: the owners, read before the Plan section
  // and the Usage line decide: a workspace an operator owns is billed by hand,
  // so it is offered no plan (exemptFromBilling), nobody is told to change the
  // plan, and it carries no per-person note (usageLog.ts). Read for every
  // viewer, since a member's Usage line asks the same question.
  const planOwners = await prisma.workspaceMember.findMany({
    where: { workspaceId: context.workspace.id, role: "owner" },
    select: { user: { select: { email: true, emailVerifiedAt: true } } },
  });
  const operatorOwned = planOwners.some((owner) => isOperatorUser(owner.user));
  const planWorkspace = { ...context.workspace, ...(stripeRow ?? {}), operatorOwned };
  // Review of R5-security L2: a member whose card still pays (made a member
  // after buying) reaches the Stripe portal to cancel or change the card.
  const payerEntry =
    context.role !== "owner" && stripeReachable() && (await isWorkspacePayer(context.workspace.id, context.user.id));
  // 21b: the plan buttons (payments configured) and the portal (the Stripe key
  // and a plan or customer, billing on or off); null: no buttons.
  const planActions = planSectionActions(context.role, planWorkspace, new Date());
  // 21a: owners only, and only with billing on. 21b fix round 1: with billing
  // off, the section still shows when the portal does.
  const planLabel =
    // R13-new-customer L1: the dates in the viewer's own zone, as the emails write them.
    planSectionLabel(context.role, planWorkspace, new Date(), process.env, context.user.timeZone ?? null) ??
    (planActions?.manage ? PLAN_PORTAL_ONLY_LABEL : null);
  // Usage (F7, R43 security L2): point to a plan change only where one raises
  // the limits (workspaceUsage's rule, which the limit email uses too). It asks
  // what the owner would be offered, so a member reads the same; the Stripe
  // columns are read for owners only, so a member's answer rests on the plan.
  const usagePlanChange = planChangeRaisesEveryLimit({ ...planWorkspace, ...logo }, new Date());
  const planOffers = planActions && planActions.choose.length > 0 ? await getPlanOffers(planActions.choose) : [];
  // P1: the same plans' yearly prices, where configured; none otherwise, and nothing is read.
  const yearlyPlanOffers =
    planActions && planActions.choose.length > 0 ? await getYearlyPlanOffers(planActions.choose) : [];
  const planNotice = paymentsConfigured() ? planReturnNotice(params.billing ?? undefined, planWorkspace, new Date()) : null;
  // R8-new-customer L1: the viewer's own daily number, where the per-person
  // limit counts this workspace; never for one an operator owns (usageLog.ts).
  const personalPostNote = planLabel ? planPersonalPostNote(planWorkspace, context.user, operatorOwned, new Date()) : null;

  // What the two delete confirmations say, computed with the same functions
  // the delete routes use, so the dialog shows the sentence the route would
  // refuse with.
  // S1: and whether deleting cancels a paid plan; nothing is read without the Stripe key.
  // R35 client-journey L1: and, for an owner, whether this is their only
  // workspace (the delete and leave routes' isOnlyWorkspace), so the Team card's
  // Leave line names the step the leave route would; passed as a plain boolean.
  // R118-S 1: the person's workspaces are read once, for both the preview and the paid-plan question.
  const accountDeletionLoad = loadAccountDeletion(context.user.id);
  const [accountDeletion, workspaceDeletion, accountCancelsPaidPlan, memberships] = await Promise.all([
    accountDeletionLoad.then((loaded) => accountDeletionPreview(context.user.id, loaded)),
    context.role === "owner" ? loadWorkspaceDeletion(context.workspace.id, context.user.id) : null,
    accountDeletionLoad.then(({ plan }) => accountDeletionCancelsPaidPlan(plan)),
    context.role === "owner" ? prisma.workspaceMember.count({ where: { userId: context.user.id } }) : null,
  ]);
  const onlyWorkspace = memberships !== null && isOnlyWorkspace(memberships);

  // The section links: one per section this person sees, Plan on the same
  // condition that renders the Plan section below.
  const sections = settingsSections({ planShown: Boolean(planLabel) });

  return (
    <div className={APP_PAGE_CLASS}>
      <header className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Your post defaults and emails, posting times, connections, team, usage and your account.
        </p>
      </header>

      {/* R96-K 4: under the heading, and said once when the page opens with it. */}
      {oauthResult ? (
        <>
          <AnnounceOnPageLoad text={oauthResult.message} />
          <Alert variant={oauthResult.variant} className="mb-6">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 max-w-full [overflow-wrap:anywhere]">
                <p>{oauthResult.message}</p>
                {oauthResult.variant === "danger" && oauthResult.platform && oauthResult.helpLink !== false ? (
                  <Link
                    href={platformHelpHref(oauthResult.platform)}
                    className="mt-1 inline-block text-sm font-medium text-primary underline-offset-4 hover:underline"
                  >
                    See how to connect {platformLabel(oauthResult.platform)}
                  </Link>
                ) : null}
              </div>
              <Link
                href="/settings"
                className="text-sm font-medium text-primary underline-offset-4 hover:underline"
              >
                Dismiss
              </Link>
            </div>
          </Alert>
        </>
      ) : null}

      {/* Below lg the links are a sticky row above the sections; from lg a
          sticky column beside them. */}
      <div className="lg:grid lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-8">
        <SettingsSectionNav sections={sections} />

        <div className="flex min-w-0 flex-col gap-10">
          <section>
            <div className="mb-4">
              <h2 id="post-defaults" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Posts and emails</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                What every post starts with (the footer, the brand voice the AI writes in, approvals,
                YouTube visibility for new posts and Google post defaults) and which emails you get.
              </p>
            </div>
            {/* key: force a REMOUNT when the active workspace changes. This
                client component seeds its local state from props once at mount
                (footer inputs, preview, member read-only card), and the
                account-menu switcher's router.refresh() intentionally preserves
                client state — without the key, workspace A's values would stay
                on screen under workspace B after an in-page switch. */}
            <SettingsForm
              key={context.workspace.id}
              workspaceId={context.workspace.id}
              settings={settings}
              role={context.role}
              planNotes={settingsPlanNotes(context.workspace)}
              readWebsiteOnOpen={readWebsiteOnOpen}
            />
          </section>

          <section>
            <div className="mb-4">
              <h2 id="posting-times" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Posting times</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                The times you usually post each week. Create and Add many can fill in the next free one.
              </p>
            </div>
            {/* key: remount on a workspace switch, like SettingsForm. */}
            <PostingSlotsForm
              key={context.workspace.id}
              workspaceId={context.workspace.id}
              slots={postingSlots}
              role={context.role}
            />
          </section>

          <section>
            <div className="mb-4">
              <h2 id="auto-fill" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Weekly auto-fill</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Posts booked for you from your newest photos and videos, with nothing to approve.
              </p>
            </div>
            {/* key: remount on a workspace switch, like PostingSlotsForm. */}
            <AutoFillForm
              key={`auto-fill-${context.workspace.id}`}
              workspaceId={context.workspace.id}
              role={context.role}
              initial={autoFillAnswer}
            />
          </section>

          <section>
            <div className="mb-4">
              <h2 id="connections" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Connections</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {connectionsSectionIntro(context.role !== "owner")}
              </p>
            </div>
            {/* key: remount on a switch, like SettingsForm; workspaceId: every
                connect, disconnect and location save carries the workspace
                this page was rendered for (F3). */}
            <ConnectionsSection
              key={`connections-${context.workspace.id}`}
              workspaceId={context.workspace.id}
              connections={connections}
              reconnectSoon={reconnectSoon}
              endedAt={endedAt}
              sameEndAt={sameEndAt}
              endsAt={endsAt}
              readOnly={context.role !== "owner"}
              // Pinterest is listed once its app credentials are set (lib/advertisedPlatforms.ts).
              unavailablePlatforms={advertisedPlatforms().includes("pinterest") ? [] : ["pinterest"]}
              // Pinterest test mode is read here, on the server; the section gets a plain boolean.
              pinterestTestMode={pinterestApiEnv() === "sandbox"}
            />
            {/* Owners only; key: one link per workspace, so remount on a switch. */}
            <div id="connect-link" className="mt-4 scroll-mt-32 lg:scroll-mt-20">
              {/* Remounted after "Make new client links" (Team), so it shows the new link. */}
              <RemountOnClientLinksReplaced>
                <ConnectLinkSection
                  key={`connect-link-${context.workspace.id}`}
                  workspaceId={context.workspace.id}
                  isOwner={context.role === "owner"}
                  pinterestTestMode={pinterestApiEnv() === "sandbox"}
                />
              </RemountOnClientLinksReplaced>
            </div>
          </section>

          <section>
            <div className="mb-4">
              <h2 id="team" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Team</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {context.role === "owner"
                  ? "Invite teammates and manage who has access to this workspace."
                  : "See who else is in this workspace."}
              </p>
            </div>
            {/* key: same remount-on-switch rule as SettingsForm above — the
                owner view's invite/member fetch effects run once per mount and
                its rename state seeds from props, all assuming one workspace
                per mounted instance. */}
            <WorkspaceLogoControl
              key={`logo-${context.workspace.id}`}
              logoUrl={logo?.logoUrl ?? null}
              isOwner={context.role === "owner"}
              workspaceId={context.workspace.id}
              planNote={settingsPlanNotes(context.workspace).logo}
            />
            <TeamSection
              key={context.workspace.id}
              workspaceId={context.workspace.id}
              role={context.role}
              workspaceName={context.workspace.name}
              deletion={workspaceDeletion}
              onlyWorkspace={onlyWorkspace}
            />
          </section>

          {planLabel ? (
            <section>
              <div className="mb-4">
                <h2 id="plan" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Plan</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  This workspace&apos;s plan and the limits that come with it.
                </p>
              </div>
              <PlanSection
                workspaceId={context.workspace.id}
                label={planLabel}
                usage={usage}
                notice={planNotice}
                offers={planOffers}
                yearlyOffers={yearlyPlanOffers}
                manage={planActions?.manage ?? false}
                workspaceNote={workspacePlanNoteShown(planWorkspace, new Date())}
                growthAdds={planGrowthAddsShown(context.role, planWorkspace, new Date())}
                noPlanYet={planNoPlanYet(context.role, planWorkspace, new Date())}
                personalPostNote={personalPostNote}
                timeZone={context.user.timeZone ?? null}
              />
            </section>
          ) : null}

          {payerEntry ? (
            <section>
              <div className="mb-4">
                <h2 className="text-lg font-semibold tracking-tight text-foreground">Your payment</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  You pay for this workspace&apos;s plan. Change the card, read invoices or cancel the plan in
                  Stripe&apos;s portal.
                </p>
              </div>
              <PlanActions workspaceId={context.workspace.id} offers={[]} manage manageLabel="Manage your payment" />
            </section>
          ) : null}

          <section>
            <div className="mb-4">
              <h2 id="usage" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Usage</h2>
              {/* R1 L4: with billing on and a plan action on offer, a higher limit
                  is another plan: the owner changes it under Plan; a member asks
                  the owner. Otherwise (billing off, an exempt workspace, payments
                  not set up): write in, as before. R9-pages L5: only this
                  workspace's own limits; the per-person number is the same
                  for everyone and its rows say so. */}
              <p className="mt-1 text-sm text-muted-foreground">
                What this workspace has used of its limits.{" "}
                {usagePlanChange && context.role === "member" ? (
                  "For a higher limit, ask the workspace owner to change the plan."
                ) : usagePlanChange && planLabel ? (
                  <>
                    For a higher limit, change the plan under{" "}
                    <a href="#plan" className="underline underline-offset-2 hover:text-foreground">Plan</a>.
                  </>
                ) : (
                  <>For a higher limit on this workspace, write to {SUPPORT_EMAIL}.</>
                )}
              </p>
            </div>
            {/* R9-pages L7: the first-day note in the viewer's own time. */}
            <UsageSection usage={usage} timeZone={context.user.timeZone ?? null} />
          </section>

          <section>
            <div className="mb-4">
              <h2 id="account" className="scroll-mt-32 lg:scroll-mt-20 text-lg font-semibold tracking-tight text-foreground">Account</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Your sign-in, your password, and deleting your account.
              </p>
            </div>
            {/* SEC-1: a boolean, never the hash itself. */}
            <AccountSection
              email={context.user.email}
              hasPassword={context.user.passwordHash !== null}
              deletion={accountDeletion}
              cancelsPaidPlan={accountCancelsPaidPlan}
            />
          </section>
        </div>
      </div>
    </div>
  );
}

async function loadWorkspaceDeletion(
  workspaceId: string,
  userId: string,
): Promise<WorkspaceDeletionInfo> {
  const [memberCount, scheduledCount, refusal, lock, paidPlan] = await Promise.all([
    getWorkspaceMemberCount(workspaceId),
    // R62 client-journey-2 L1: a Feed and Story pair is one post.
    prisma.postJob
      .findMany({ where: { workspaceId, status: "scheduled" }, select: { id: true, storyOfPostJobId: true } })
      .then(countPostsOnce),
    workspaceDeletionRefusal(workspaceId, userId),
    workspaceDeleteLock(prisma, { workspaceId, callerId: userId, now: new Date() }),
    workspacesHavePaidPlan([workspaceId]),
  ]);
  // Without a lock or a paid plan the dialog's props are exactly as before.
  const undoLock = lock && { undoLock: lock.undoLock, until: lock.until };
  return { memberCount, scheduledCount, refusal, ...(undoLock ? { undoLock } : {}), ...(paidPlan ? { paidPlan } : {}) };
}
