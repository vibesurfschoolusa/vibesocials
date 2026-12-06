import Link from "next/link";

import { SiteLinks } from "@/components/legal-page";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";

/**
 * Public data-deletion instructions.
 *
 * Meta's App Review requires a reachable "Data Deletion Instructions URL", and
 * TikTok/Google reviewers look for the same thing. It must be publicly readable
 * WITHOUT signing in — hence the `/data-deletion` prefix in both
 * `proxy.ts`'s isPublicPath and `nav.ts`'s PUBLIC_ROUTE_PREFIXES (the
 * latter also keeps the marketing-style layout, with no app shell).
 */
export const metadata = {
  title: "Delete your data | Vibe Socials",
  description:
    "How to disconnect a social account or permanently delete your Vibe Socials account and all associated data.",
};


export default function DataDeletionPage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4 py-10 text-foreground">
      <div className="w-full max-w-3xl rounded-[calc(var(--radius)+0.125rem)] border border-border bg-card p-8 text-card-foreground shadow-sm">
        <div className="mb-4 flex items-center justify-between">
          <h1 className="text-2xl font-semibold text-foreground">Delete your data</h1>
          <Link
            href="/"
            className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            Back to Vibe Socials
          </Link>
        </div>

        <p className="mb-6 text-sm text-muted-foreground">
          You can remove your data from Vibe Socials yourself. Choose whichever of the
          following matches what you want to delete.
        </p>

        <div className="space-y-6 text-sm text-muted-foreground">
          <section>
            <h2 className="mb-1 text-sm font-semibold text-foreground">
              1. Disconnect a single social account
            </h2>
            <p>
              Sign in, open <strong>Settings</strong>, and choose <strong>Disconnect</strong> next
              to the platform you want to remove. This immediately deletes the stored access and
              refresh tokens for that platform. For YouTube, Google Business Profile and TikTok it
              also withdraws Vibe Socials&apos; access at the platform when no other connection in Vibe
              Socials may still need it. One Google or TikTok sign-in can be used by more than one
              connection (YouTube and Google Business Profile share one Google access), so Vibe
              Socials sometimes keeps the access, and withdrawing it can sometimes stop another
              connection on the same account until it is connected again. To be sure the access is
              gone, remove Vibe Socials yourself: for Google, in your
              Google Account under <strong>Security</strong>,{" "}
              <strong>Your connections to third-party apps and services</strong>{" "}
              (myaccount.google.com/permissions); for the other platforms, see step 5. It also deletes the post numbers read from that
              platform; disconnecting Google Business Profile also deletes the listing&apos;s numbers.
              They cannot be brought back. Your past posts and their per-platform results
              stay in your Activity history, no longer linked to the removed connection; they are
              deleted when you delete the workspace or your account (step 2). Disconnecting YouTube
              also removes the YouTube video links from your post history; those posts still show as
              published to YouTube on their dates. Posts already
              published on the platform itself are not affected — remove those from the platform
              directly.
            </p>
          </section>

          <section>
            <h2 className="mb-1 text-sm font-semibold text-foreground">
              2. Delete a workspace or your entire account in Settings
            </h2>
            <p className="mb-2">
              Sign in and open <strong>Settings</strong>. Deleting there removes the data from Vibe Socials at once.
              The stored files go right after, or within the hour if the file storage is slow to
              respond. As with Disconnect (step 1), it also withdraws Vibe Socials&apos; access at
              YouTube, Google Business Profile and TikTok when no other connection may still need it.
            </p>
            <ul className="mb-2 list-disc space-y-1 pl-5">
              <li>
                <strong>Delete a workspace:</strong> as its owner, go to <strong>Team</strong> and
                choose <strong>Delete this workspace</strong>.
              </li>
              <li>
                <strong>Delete your account:</strong> go to <strong>Account</strong> and choose{" "}
                <strong>Delete account</strong>. Workspaces only you use are deleted with it.
                Deleting your account waits while a change of your sign-in email can still be
                undone: up to 72 hours after you changed it from a confirmed address.
              </li>
            </ul>
            <p>Deleting a workspace, or an account with its workspaces, permanently removes:</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>Your account record, including email address and password hash (account only).</li>
              <li>
                Every social connection in those workspaces, including all stored access and
                refresh tokens.
              </li>
              <li>Their uploaded media, along with the underlying stored files.</li>
              <li>Their posts, scheduled posts, drafts, and their per-platform results.</li>
              <li>The post numbers read from the platforms for those posts.</li>
              <li>The Google listing numbers read for their Google Business Profile location.</li>
              <li>
                What clients sent through their links: the photos and videos, the names and notes
                added, and the change requests.
              </li>
            </ul>
            <p className="mt-2">
              Copies held by our service providers are removed by them within their own periods,
              including: sent emails after 30 days at our email provider, background-job history
              after 24 hours, and our database provider&apos;s restore history after up to 30 days,
              depending on our plan. Our error reporting and AI providers keep what they were sent
              as our Privacy Policy describes.
            </p>
            <p className="mt-2">
              An unsent post that Create kept in your browser, and the posts Add many kept there, are
              removed from the browser you delete in. In any other browser they can no longer be
              opened, and they are removed there when Create or Add many is opened: Create&apos;s post
              once it is 7 days old, Add many&apos;s posts once their files were uploaded more than 6
              days ago.
            </p>
            <p className="mt-2">
              A count of posts per person and per X account, and of workspaces each person created,
              used for the daily and monthly limits, is kept for 62 days, also after a workspace or
              account is deleted.
            </p>
            <p className="mt-2">
              In a workspace other people still use, what you added stays for them and passes to
              one of its owners (or, if it has none, a member) when your account is deleted.
            </p>
          </section>

          <section>
            <h2 className="mb-1 text-sm font-semibold text-foreground">
              3. If you cannot sign in
            </h2>
            <p>
              Reset your password with{" "}
              <Link className="underline underline-offset-2 hover:text-foreground" href="/forgot-password">
                Forgot password?
              </Link>{" "}
              on the sign-in page (or use Continue with Google if you signed up with Google), then sign
              in, open <strong>Settings</strong>, <strong>Account</strong> and choose{" "}
              <strong>Delete account</strong>. If that does not work, email{" "}
              <a
                className="underline underline-offset-2 hover:text-foreground"
                href={`mailto:${SUPPORT_EMAIL}?subject=Delete%20my%20Vibe%20Socials%20account`}
              >
                {SUPPORT_EMAIL}
              </a>{" "}
              from the address you registered with. We reply within a few days with the next step.
            </p>
          </section>

          <section>
            <h2 className="mb-1 text-sm font-semibold text-foreground">
              4. If you connected an account through a link a business sent you
            </h2>
            <p>
              A business that uses Vibe Socials can send you a link to connect your social account to
              their workspace. You then have no Vibe Socials account to sign in to. To take the
              connection away, remove Vibe Socials&apos; access in that platform&apos;s own settings
              (step 5), and ask the business to disconnect it in their Settings. Or email{" "}
              <a
                className="underline underline-offset-2 hover:text-foreground"
                href={`mailto:${SUPPORT_EMAIL}?subject=Disconnect%20my%20account`}
              >
                {SUPPORT_EMAIL}
              </a>{" "}
              with the names of the business and the platform, and we disconnect it and delete its
              tokens and the numbers we read from it; the business&apos;s own record of posts it
              published remains. We may ask you to show that the account is yours.
            </p>
          </section>

          <section>
            <h2 className="mb-1 text-sm font-semibold text-foreground">
              5. Revoke access from the platform&apos;s side
            </h2>
            <p>
              Disconnecting or deleting in Vibe Socials removes the tokens we stored, and withdraws
              our access at Google and TikTok as step 1 says. The other platforms, and Google or
              TikTok when another connection still uses that account, can still list Vibe Socials as
              allowed until you remove it there — for example in Google Account
              permissions, Facebook Business Integrations, TikTok security settings, LinkedIn
              permitted services, Pinterest security settings, or X&apos;s connected apps. Doing so
              stops Vibe Socials from publishing on your behalf immediately.
            </p>
          </section>

          <section>
            <h2 className="mb-1 text-sm font-semibold text-foreground">
              6. If you sent files to a business, or are shown in one
            </h2>
            <p>
              A business can send you a link to upload photos and videos to them, or to approve their
              posts or ask for changes. What you send that way (the files, the name you type and your
              notes) is kept in that business&apos;s workspace. Ask the business to delete it. If they
              don&apos;t, email{" "}
              <a
                className="underline underline-offset-2 hover:text-foreground"
                href={`mailto:${SUPPORT_EMAIL}?subject=Delete%20what%20I%20sent%20to%20a%20business`}
              >
                {SUPPORT_EMAIL}
              </a>{" "}
              with the business&apos;s name and roughly when you sent it, and we remove the files you
              sent and your name and notes, unless a post still waiting to go out uses a file; then we
              ask the business again. We may ask you to show that you sent them.
            </p>
            {/* R124-K review: the same route as the Privacy Policy, section 7. */}
            <p className="mt-2">
              If you are shown in a photo or video a business has, ask the business to delete it. You
              can also email{" "}
              <a
                className="underline underline-offset-2 hover:text-foreground"
                href={`mailto:${SUPPORT_EMAIL}?subject=Remove%20a%20photo%20or%20video%20of%20me`}
              >
                {SUPPORT_EMAIL}
              </a>{" "}
              with the business&apos;s name, which photo or video it is and roughly when it was sent or
              posted. We ask the business to delete it. If it came in through the business&apos;s upload
              link and they have not deleted it within 14 days, we delete it from Vibe Socials
              ourselves, unless a post still waiting to go out uses it; then we ask the business again.
              A post the business already published is the business&apos;s to take down.
            </p>
          </section>

          <section>
            <h2 className="mb-1 text-sm font-semibold text-foreground">Questions</h2>
            <p>
              Contact{" "}
              <a
                className="underline underline-offset-2 hover:text-foreground"
                href={`mailto:${SUPPORT_EMAIL}`}
              >
                {SUPPORT_EMAIL}
              </a>
              . See also our{" "}
              <Link className="underline underline-offset-2 hover:text-foreground" href="/privacy">
                Privacy Policy
              </Link>{" "}
              and{" "}
              <Link className="underline underline-offset-2 hover:text-foreground" href="/terms">
                Terms of Service
              </Link>
              .
            </p>
          </section>
        </div>
        <SiteLinks />
      </div>
    </main>
  );
}
