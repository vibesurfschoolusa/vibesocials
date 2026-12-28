import Link from "next/link";

import { LegalPage, LegalSection } from "@/components/legal-page";
import { billingEnabled } from "@/lib/billing";
import { PRIVACY_PAYMENTS } from "@/lib/billingTerms";
import { privacyLastUpdated } from "@/lib/legalLastUpdated";
import { pinterestReviewOpen } from "@/lib/platformApproval";
import { OPERATOR_LOCATION, OPERATOR_NAME, PRODUCT_NAME, SUPPORT_EMAIL } from "@/lib/siteInfo";

export const metadata = {
  title: "Privacy Policy | Vibe Socials",
  description:
    "What Vibe Socials collects, how it is used to publish your posts, who processes it, how long it is kept, and how to delete it.",
};

const mail = <a href={`mailto:${SUPPORT_EMAIL}`} className="underline underline-offset-2">{SUPPORT_EMAIL}</a>;

// Billing on adds a paragraph and, as section 10 promises for any change, a new
// date (src/lib/billingTerms.ts). F7 (2026-11-14): the policy names every number
// the app reads back, what clients send through links and what goes to the AI
// provider, so it carries its own date (privacyLastUpdated), billing on or off.
export default function PrivacyPage() {
  const billing = billingEnabled();
  const intro = (
    <p>
      {PRODUCT_NAME} (&quot;we&quot;, &quot;the Service&quot;) is a web app that lets businesses and
      creators upload a photo or video once and publish it to the social media accounts they
      connect. {PRODUCT_NAME} is operated by {OPERATOR_NAME}, {OPERATOR_LOCATION}. This policy
      explains what we collect, why, who processes it, and how you can delete it.
    </p>
  );
  return (
    <LegalPage
      title="Privacy Policy"
      // LegalPage prints the shared date; this page prints its own (privacyLastUpdated).
      showUpdated={false}
      intro={
        <>
          <p className="mb-4 text-xs text-muted-foreground">Last updated: {privacyLastUpdated(billing)}</p>
          {intro}
        </>
      }
    >
      <LegalSection title="1. Information we collect">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            <strong className="text-foreground">Account information:</strong> your name, email
            address and a hashed password (or your Google sign-in, if you choose it), your workspace
            and the teammates you invite.
          </li>
          <li>
            <strong className="text-foreground">Time zone:</strong> your time zone (for example
            America/New_York), read from your browser when you are signed in, so times in the app and in
            our emails show in your local time.
          </li>
          <li>
            <strong className="text-foreground">Content you upload:</strong> the photos and videos you
            add, your captions, and the post settings you choose.
          </li>
          <li>
            <strong className="text-foreground">Connected platform accounts:</strong> when you connect
            a platform, we receive the access permissions you approve on that platform&apos;s own
            sign-in screen, your account&apos;s identifier and display name, and the access and
            refresh tokens that let us publish for you.
          </li>
          <li>
            <strong className="text-foreground">Publishing results:</strong> the post IDs, links,
            statuses and error messages each platform returns.
          </li>
          <li>
            <strong className="text-foreground">Post numbers:</strong> for posts made through the
            Service, the numbers each platform reports for them: views, likes and comments on YouTube;
            likes and comments on Instagram; reactions, comments and shares on Facebook; views, clicks,
            likes, comments and shares on LinkedIn; views, saves and clicks on Pinterest. These are
            totals only: we do not read who reacted, commented or clicked, or what a comment says. We
            read no numbers from X, TikTok or Google Business Profile posts.
          </li>
          <li>
            <strong className="text-foreground">Google listing numbers:</strong> if you choose a
            Google Business Profile location, its daily search and Maps views, calls, direction requests
            and website clicks, as Google reports them.
          </li>
          <li>
            <strong className="text-foreground">Google Business reviews:</strong> if you connect a
            Google Business Profile, the reviews you open in the Service and the replies you send. Once
            a day we also check each location you watch (by default every location your Google login
            lists) for new reviews, to email you about them; that email quotes up to 10 new
            reviews, each with the reviewer&apos;s name, star rating and the first 300 characters of
            the comment. On Mondays we also count the week&apos;s new reviews, and those you
            haven&apos;t replied to, for the email about your week. We keep only when the newest
            review we saw was written, not the reviews; our email provider keeps sent emails for 30
            days.
          </li>
          <li>
            <strong className="text-foreground">What your clients send through your links:</strong> through
            an upload link, the photos and videos they send, and the name and note they add; through a
            review link, whether they approve each post and what they ask to have changed.
          </li>
          <li>
            <strong className="text-foreground">Customers you ask for a review:</strong> the first names you
            type on Ask for a review, for which location, when each was asked and reminded, and who asked. We
            don&apos;t keep their phone numbers or the messages. Each name is kept for 90 days after the ask and
            deleted within a day after that, or at once when you press Remove.
          </li>
          <li>
            <strong className="text-foreground">Technical information:</strong> basic request data
            such as IP address and browser type in short-lived server logs, used for security and to
            prevent abuse. IP addresses are also kept in our database as counters that limit repeated
            attempts to sign in, create an account, reset a password, verify or change an email
            address (including confirming or undoing that change), and use a client link; each
            counter expires after an hour at most and is deleted soon after, in a cleanup that runs as
            the Service is used. Counters for an email address, which limit sign-in attempts, password
            reset requests and the emails sent to that address, hold a code made from the address with
            a secret key, never the address itself; each expires by the end of the day (UTC) at the
            latest and is deleted the same way.
          </li>
          <li>
            <strong className="text-foreground">Cookies and browser storage:</strong> we set only the
            cookies the Service needs to work: a sign-in cookie that keeps you signed in (with
            short-lived cookies our sign-in library uses to protect signing in), a cookie that
            remembers which of your workspaces is open, and, while someone connects an account through
            a connect link, a cookie that ties the connection to that link. In your browser&apos;s local
            storage we keep an unsent post from Create, the posts Add many has not sent yet (their
            captions, alt text, file names, chosen times and the addresses of their uploaded files),
            the time zone last sent to us, your light or
            dark choice, the Queue view you last used, whether Add many writes captions with AI, the
            Reviews location you last chose, the location Ask for a review opens on, and a note that
            tells your other tabs you signed out. In
            the tab&apos;s session storage, which the browser empties when the tab closes, we keep a
            change note typed on a review link, a LinkedIn page address typed during setup, and which
            platform an account choice is for. On Android, a photo or video you share to the installed
            app waits in the browser&apos;s cache until Create picks it up. None of this is used for
            advertising or to track you, and we use no analytics or advertising cookies.
          </li>
        </ul>
      </LegalSection>

      <LegalSection title="2. How we use it">
        <p>Only to provide the Service you asked for:</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>to sign you in and run your account and workspace;</li>
          <li>to publish or schedule the posts you create, to the platforms you choose, when you choose;</li>
          <li>to show you where each post went, keep your connections working, and email you when a post finishes (you can turn these emails off in Settings);</li>
          <li>to show you how your posts and your Google listing are doing: the post and listing numbers show in the app, in monthly reports, in emails and on the client review link;</li>
          <li>to suggest captions with AI, automatically when you add a photo or video or when you ask, to describe photos for screen readers, and to suggest review replies when you ask.</li>
        </ul>
        <p className="mt-2">
          What goes to our AI provider: the photos and still frames of videos it is asked to caption or
          describe; your captions, when you ask it to improve one; whenever it writes or improves a
          caption (on Create, in Add many and in weekly auto-fill), recent captions from this
          workspace&apos;s posts, and in Add many the batch&apos;s other captions and in weekly auto-fill
          the captions it already wrote in the same fill, so the AI does not repeat them; with every
          caption, improvement and reply suggestion, your business&apos;s name and website address,
          what an owner wrote in About your business in Settings, and your brand voice notes; when an
          owner presses Read my website, your business&apos;s name and website address and the text of up
          to six public pages of that website, which we don&apos;t keep; a few of your own captions with a photo it describes, and a few of your
          other replies with a review that has no text, so it writes in your language; and, when you
          ask for a reply suggestion, the review&apos;s text, star rating and the reviewer&apos;s display name. When an owner
          turns on weekly auto-fill, each week we send up to 30 recent photos and up to 3 stills from
          each recent video to our AI provider, to choose which to post, to judge whether a file may
          show someone under 18 (so it can be left out), and to write their captions. When an owner
          asks for examples of the pictures weekly auto-fill can make, and each week while they are
          turned on, we send our AI provider the business&apos;s name, the text of up to six public
          pages of its website, which we don&apos;t keep, what About your business says, a few recent
          captions and the words of the pictures made before, to write new ones and check them. The app
          draws the picture itself. We keep the words on each picture until the workspace is
          deleted, so that nothing is posted twice. On the
          Create page, untick &quot;Generate a caption when media is added&quot; and nothing is sent
          until you ask. Turn off Write captions with AI in Add many and no photo or video is sent:
          rows start with an empty caption box and photos are not described automatically.
        </p>
        <p className="mt-2">
          We, {PRODUCT_NAME}, do not sell your information or use it for advertising. We post only
          what the people of a workspace create and confirm in the app, and the posts weekly auto-fill
          schedules after an owner turns it on. Photos and videos sent to a
          business through its upload link go to that business, and the business decides whether to
          post them.
        </p>
      </LegalSection>

      <LegalSection title="3. TikTok">
        <p>When you connect TikTok, you approve these permissions on TikTok&apos;s own screen:</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>
            <strong className="text-foreground">user.info.basic:</strong> your TikTok account&apos;s
            ID (open ID) and display name, shown so you know which account a post goes to.
          </li>
          <li>
            <strong className="text-foreground">video.publish:</strong> posting the
            videos you choose to your account, with the privacy, interaction and content-disclosure
            settings you select for each post. Before each post we ask TikTok for your account&apos;s
            current posting options (for example, which privacy levels you can use) and its name and
            profile picture, which the Create page shows.
          </li>
        </ul>
        <p className="mt-2">
          We do not read your TikTok videos, followers, likes or messages. Disconnecting TikTok in
          Settings deletes the tokens we hold; you can also remove {PRODUCT_NAME}&apos;s access from
          your TikTok app settings at any time.
        </p>
      </LegalSection>

      <LegalSection title="4. YouTube, Google and other platforms">
        <p>
          {PRODUCT_NAME} uses YouTube API Services. By connecting YouTube you agree to the{" "}
          <a href="https://www.youtube.com/t/terms" className="underline underline-offset-2">YouTube Terms of Service</a>, and
          Google&apos;s handling of your data is described in the{" "}
          <a href="https://policies.google.com/privacy" className="underline underline-offset-2">Google Privacy Policy</a>. When you
          connect YouTube or Google Business Profile, you approve these permissions on Google&apos;s
          own screen, and we use them only as follows:
        </p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>
            <strong className="text-foreground">YouTube upload:</strong> uploading the videos you
            choose to your channel, with the title, description and privacy you set.
          </li>
          <li>
            <strong className="text-foreground">YouTube read-only:</strong> your channel&apos;s name,
            shown in Settings, and the view, like and comment counts of videos you posted through{" "}
            {PRODUCT_NAME}, shown on your dashboard.
          </li>
          <li>
            <strong className="text-foreground">Google Business Profile:</strong> creating the posts
            you publish, adding your videos to your profile&apos;s photos and videos, showing your
            reviews and posting the replies you write or approve, and reading the listing numbers
            described in section 1.
          </li>
          <li>
            <strong className="text-foreground">Your Google account&apos;s id:</strong> which Google
            account you connected, so that connections of the same Google account share one sign-in
            and removing one does not end another&apos;s access. We keep only this id, not your name or
            email address.
          </li>
        </ul>
        <p className="mt-2">
          {PRODUCT_NAME}&apos;s use and transfer of information received from Google APIs adheres
          to the{" "}
          <a href="https://developers.google.com/terms/api-services-user-data-policy" className="underline underline-offset-2">
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements. We never sell Google user data, use it for
          advertising, or use it to train AI models. A review&apos;s text goes to our AI provider only
          when you ask for a reply suggestion. You can revoke {PRODUCT_NAME}&apos;s access at any time
          in your{" "}
          <a href="https://security.google.com/settings/security/permissions" className="underline underline-offset-2">
            Google account permissions
          </a>
          ; disconnecting in Settings deletes the tokens we hold and the numbers read from that account.
        </p>
        <p className="mt-2">
          The same approach applies to Facebook Pages and Instagram (Meta), LinkedIn, Pinterest and X: we
          request only the permissions needed to publish your posts and to read back the post numbers
          described in section 1, and use them only for that.
          Each platform&apos;s own terms and privacy policy also apply to what you post there.
        </p>
        <p className="mt-2">
          For LinkedIn, you approve two permissions on LinkedIn&apos;s own screen: posting as your
          company page, and finding the pages you administer so you can choose one. We store the
          page&apos;s ID and name to show it in Settings and to publish to it. For the posts made
          through the Service we read their totals of views, clicks, likes, comments and shares, not
          who reacted or what a comment says. We do not read your LinkedIn profile or your connections.
        </p>
        <p className="mt-2">
          For Pinterest, you approve on Pinterest&apos;s own screen: creating and reading Pins,
          creating boards, and reading your boards and your username. We read your list of boards when you connect, so you
          can choose the board your Pins go on.{" "}
          {/* R88-A: the test area only while Pinterest reviews the app (lib/platformApproval.ts). */}
          {pinterestReviewOpen() ? (
            <>
              While Pinterest is reviewing the app, Pins go to
              Pinterest&apos;s test area, and if your account has no board there we can post to, we create
              one named &quot;{PRODUCT_NAME}&quot;. We store your username and that board&apos;s ID and name, to
              show them in Settings and to publish to the board, and the ID of each Pin we create, to link
              to it. Once Pinterest has approved the app, we also read those Pins&apos; views, saves and
              clicks.
            </>
          ) : (
            <>
              We store your username and that board&apos;s ID and name, to show them in Settings and to
              publish to the board, and the ID of each Pin we create, to link to it and to read its views,
              saves and clicks.
            </>
          )}{" "}
          We do not read your other
          Pins, your followers or your messages, and we never save other people&apos;s Pins, follow accounts or
          comment for you. You can remove{" "}
          {PRODUCT_NAME}&apos;s access at any time in your Pinterest settings under Security; disconnecting
          in Settings deletes the tokens, the Pinterest details and the Pins&apos; numbers we hold.
        </p>
      </LegalSection>

      <LegalSection title="5. Who processes your information">
        <p>We use these service providers, only to run the Service:</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>Vercel (hosting and media file storage);</li>
          <li>Neon (database);</li>
          <li>Inngest (running scheduled and background publishing jobs);</li>
          <li>Resend (account and notification emails);</li>
          <li>ImprovMX (forwarding email sent to our support address);</li>
          <li>Sentry (reports of errors in the Service, only while we have error reporting switched on);</li>
          <li>
            xAI or OpenAI (AI caption and reply suggestions, and weekly auto-fill&apos;s choice of photos
            and videos, for the media and text involved).
          </li>
        </ul>
        {/* Billing on only (src/lib/billingTerms.ts); with it off nothing renders here. */}
        {billing ? <p className="mt-2">{PRIVACY_PAYMENTS}</p> : null}
        <p className="mt-2">
          Your content is also sent to each social platform you choose to post to. We share
          information with authorities only where the law requires it.
        </p>
      </LegalSection>

      <LegalSection title="6. How long we keep it">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Photos and videos you have posted are deleted 30 days after they were last used in a post.
            Uploads you keep in your media library without posting stay until you delete them there
            or delete your account.
          </li>
          <li>Up to 3 small stills of each uploaded video are stored with the video and deleted with it.</li>
          <li>Platform tokens are deleted when you disconnect that platform.</li>
          <li>
            Post numbers are read once a day for a post&apos;s first 7 days, then about once a week
            until it is 60 days old, and kept while that platform stays connected. YouTube numbers are read about every hour for videos from
            the last 60 days and about once a day for older ones; YouTube numbers not refreshed for
            30 days are deleted.
          </li>
          <li>
            Google listing numbers are read from Google each time a page, a report or an email shows
            them, and we do not store them.
          </li>
          <li>Disconnecting a platform in Settings deletes the post numbers read from it.</li>
          <li>
            A connected LinkedIn page&apos;s name is read again from LinkedIn regularly while the
            connection works. A name not refreshed for eight weeks is deleted; disconnecting LinkedIn
            deletes it at once.
          </li>
          <li>
            A client&apos;s name and note stay with the file they sent, in your Media library, until you
            delete it there. A change request stays with its post until the post is scheduled again, sent or
            deleted.
          </li>
          <li>Your account, posts and publishing history are kept until you delete your account.</li>
          <li>
            When you change your sign-in email, we keep your previous address for 72 hours, so that a
            link sent to it can undo the change; it is deleted within a day after the 72 hours.
          </li>
          <li>
            Deleting a workspace deletes everything in it: its posts, media, connections, post
            numbers, the names on Ask for a review, and what clients sent through its links.
          </li>
          <li>
            A count of posts per person and per X account, and of workspaces each person created, used
            for the daily and monthly limits, is kept for 62 days, also after a workspace or account is
            deleted.
          </li>
          <li>
            Server logs are kept for about an hour on our current hosting plan. While error
            reporting is switched on, error reports are kept by Sentry for up to 90 days.
          </li>
          <li>
            The sign-in cookie lasts until you sign out or 30 days without a visit; the workspace
            cookie up to a year; a connect link&apos;s cookie 15 minutes. An unsent post kept by Create
            is removed when it is sent, or once it is 7 days old and Create is opened. Add many&apos;s
            unsent posts are removed when they are sent or discarded, and a post whose file was
            uploaded more than 6 days ago is removed when Add many is opened. To remove all of
            these at once, clear this site&apos;s cookies and site data in your browser&apos;s settings;
            you will be signed out.
          </li>
        </ul>
        <p className="mt-2">
          Copies held by our service providers are removed by them within their own periods, also
          after you delete something here. These include: our email provider keeps sent emails,
          with the addresses, captions and client names and notes in them, for 30 days; our
          background-job provider keeps each job&apos;s history, which can include captions and what
          a client sent with a file, for 24 hours; and our database provider&apos;s restore history
          keeps earlier states of the database for up to 30 days, depending on our plan. Error
          reports are kept as described above, and our AI provider keeps what it was sent under its
          own data terms.
        </p>
      </LegalSection>

      <LegalSection title="7. Your choices and deletion">
        <p>
          You can disconnect any platform in Settings at any time. To delete your account and all
          associated data, follow the steps on our{" "}
          <Link href="/data-deletion" className="underline underline-offset-2">data deletion page</Link>{" "}
          or email {mail}. If you connected an account through a link a business sent you, remove our
          access in that platform&apos;s settings and ask the business to disconnect it, or email{" "}
          {mail} and we disconnect it and delete its tokens and the numbers we read from it; the
          business&apos;s own record of posts it published remains. If you sent photos, videos, your
          name or notes to a business through its upload or review link, ask the business to delete
          them, or email {mail} with the business&apos;s name and roughly when you sent them, and we
          remove them, unless a post still waiting to go out uses a file; then we ask the business
          again. If you are shown in a photo or video a business has, ask the business to
          delete it. You can also email {mail} with the business&apos;s name, which photo or video it
          is and roughly when it was sent or posted: we ask the business to delete it. If it came in through the business&apos;s upload link and they have not
          deleted it within 14 days, we delete it from {PRODUCT_NAME} ourselves, unless a post still
          waiting to go out uses it; then we ask the business again. A post the business already
          published is the business&apos;s to take down. You can change your name and sign-in email yourself in Settings, Account (an
          account that signs in only with Google sets a password there first). To
          ask for a copy of your information, or for us to correct it, email {mail} and we answer
          within 30 days.
        </p>
      </LegalSection>

      <LegalSection title="8. Security">
        <p>
          All traffic is encrypted (HTTPS). Platform access tokens are encrypted at rest, passwords
          are stored only as hashes, and each workspace can only see its own data.
        </p>
      </LegalSection>

      <LegalSection title="9. Children">
        <p>
          The Service is meant for businesses and creators aged 18 or over. We do not knowingly
          collect information from children under 13.
        </p>
        <p className="mt-2">
          Businesses that use {PRODUCT_NAME} may post photos and videos of children, for example of
          their students. The business is responsible for having a parent&apos;s or guardian&apos;s
          permission. If you are a parent and want a photo or video of your child taken down, ask
          the business first. You can also email {mail} as section 7 says: we ask the business to
          delete it, and if it came in through the business&apos;s upload link and they have not
          deleted it within 14 days, we delete it from {PRODUCT_NAME} ourselves, unless a post still
          waiting to go out uses it; then we ask the business again.
        </p>
      </LegalSection>

      <LegalSection title="10. Changes">
        <p>
          We will post any change to this policy here and update the date above. For a significant
          change, we will also notify account holders by email.
        </p>
      </LegalSection>

      <LegalSection title="11. Contact">
        <p>
          {OPERATOR_NAME} ({PRODUCT_NAME}), {OPERATOR_LOCATION}. Email: {mail}.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
