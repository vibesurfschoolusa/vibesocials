import Link from "next/link";
import { redirect } from "next/navigation";

import { buttonVariants } from "@/components/ui/buttonVariants";

import { logger } from "@/lib/logger";
import { getWorkspaceContext } from "@/lib/workspace";
import { CreatePostForm } from "@/components/create-post-form";
import type { CaptionFooterUser } from "@/lib/captionFooter";
import { googleButtonFromWorkspace } from "@/lib/googlePostOptions";
import { textPostsEnabled } from "@/lib/platformLimits";
import { lastTikTokPostRefusedForPublicAccount } from "@/server/lastPublicAccountRefusal";

export const metadata = { title: "Create post | Vibe Socials" };

export default async function NewPostPage() {
  const context = await getWorkspaceContext();

  if (!context) {
    redirect(`/login?callbackUrl=${encodeURIComponent("/posts/new")}`);
  }

  // SEC-1: project only the two caption-footer fields the Preview section
  // needs (Roadmap Phase 7) so passwordHash/email never reach the client
  // component payload — same pattern as `settings/page.tsx`'s `UserSettings`
  // projection. Team Workspaces (Task 7): sourced from the active WORKSPACE,
  // not the composing user — the footer is brand-level (design §2) and this
  // is what actually gets published (Task 6 moved the publish-time footer
  // read to `postJob.workspaceId`'s Workspace row), so the preview now
  // matches what every member — owner or not — will actually publish.
  const footerSettings: CaptionFooterUser = {
    companyWebsite: context.workspace.companyWebsite,
    defaultHashtags: context.workspace.defaultHashtags,
    trackWebsiteLinks: context.workspace.trackWebsiteLinks,
  };

  // 2026-11-01 audit: a member's publish is held for an owner's approval on the
  // server, so the composer's confirmation must not claim it "publishes
  // immediately". Only the boolean reaches the client.
  const holdsForApproval =
    context.role === "member" && context.workspace.requireApproval;

  // 2026-11-30: until TikTok passes the app's Direct Post audit it refuses
  // public accounts; Create says so up front when the last TikTok post was
  // refused that way. Only the boolean reaches the client.
  // A failed lookup must not take the whole Create page down: the notice is
  // only a hint, so it stays off and one warning is logged (no workspace data).
  let lastPublicPostRefused = false;
  try {
    lastPublicPostRefused = await lastTikTokPostRefusedForPublicAccount(context.workspace.id);
  } catch {
    logger.warn("Create page: the TikTok public-account notice could not be read");
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8 md:px-6">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-foreground">Create post</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {textPostsEnabled()
              ? "Add a photo or video, or just write, then post to the platforms you choose."
              : "Add a photo or video, then post to the platforms you choose."}
          </p>
        </div>
        <Link href="/posts/bulk" className={buttonVariants({ variant: "outline", size: "md" })}>
          Add many at once
        </Link>
      </div>

      {/* 2026-11-01 audit (M3): the composer sends the workspace it was rendered
          for, so a switch in another tab is refused (409) instead of publishing
          into the new workspace. */}
      <CreatePostForm
        footerSettings={footerSettings}
        holdsForApproval={holdsForApproval}
        workspaceId={context.workspace.id}
        // 2026-11-10: Google posts start with the workspace's default button.
        googleButtonDefault={googleButtonFromWorkspace(context.workspace)}
        // 2026-11-30: YouTube posts start with the workspace's visibility.
        youtubePrivacyDefault={context.workspace.youtubePrivacyDefault}
        // R11-client-journey L2: only the owner can connect a platform.
        isMember={context.role === "member"}
        lastPublicPostRefused={lastPublicPostRefused}
        // 2026-12-01: an unsent post is kept in the browser per workspace and per user.
        draftUserId={context.user.id}
      />
    </div>
  );
}
