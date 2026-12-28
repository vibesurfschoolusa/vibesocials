import Link from "next/link";

import { ExternalLink } from "@/components/external-link";
import { LegalPage, LegalSection } from "@/components/legal-page";
import { advertisedPlatforms } from "@/lib/advertisedPlatforms";
import { signInTo } from "@/lib/differentAccount";
import { LINKEDIN_SIGN_OUT_URL } from "@/lib/linkedinAccount";
import { guideNote, PLATFORM_GUIDES } from "@/lib/platformGuides";
import { pinterestApiEnv } from "@/lib/pinterestApi";
import { PLATFORM_ORDER, platformLabel } from "@/lib/platforms";
import { PRODUCT_NAME, SUPPORT_EMAIL } from "@/lib/siteInfo";

export const metadata = {
  title: "Connecting your accounts | Vibe Socials",
  description:
    "What each platform needs before you connect it to Vibe Socials, what you will see, and what to do when a connection fails.",
};

export default function HelpPage() {
  // Pinterest stays hidden until this deployment can connect it (lib/advertisedPlatforms.ts).
  const advertised = advertisedPlatforms();
  const platforms = PLATFORM_ORDER.filter((platform) => advertised.includes(platform));
  const pinterestTestMode = pinterestApiEnv() === "sandbox";

  return (
    <LegalPage
      title="Connecting your accounts"
      showUpdated={false}
      intro={
        <>
          <p>
            You connect accounts in Settings, under Connections. Only a workspace owner can connect an
            account there. A client can connect their own accounts through a client connect link an
            owner sends them. Each workspace holds one account per platform.
          </p>
          {/* R124-K: Help has no section on posting rules or upload links, so the intro says it. */}
          <p className="mt-2">
            Before you post a photo or video, make sure the people in it are OK with being shown. For
            a child, ask a parent or guardian. This goes for files a client sends you through your
            upload link too.
          </p>
        </>
      }
    >
      {platforms.map((platform) => {
        const guide = PLATFORM_GUIDES[platform];
        const note = guideNote(platform, { pinterestTestMode });
        return (
          <div key={platform} id={guide.anchor} className="scroll-mt-6">
            <LegalSection title={platformLabel(platform)}>
              <div className="space-y-3">
                {note ? (
                  <p
                    role="note"
                    className="rounded-[var(--radius)] border border-warning/40 bg-warning/10 px-3 py-2 text-foreground"
                  >
                    <span className="font-semibold">Note: </span>
                    {note}
                  </p>
                ) : null}
                <GuideList title="What you need" items={guide.needs} />
                <GuideList title="How to connect" items={guide.steps} ordered />
                {guide.tips.length > 0 ? <GuideList title="Good to know" items={guide.tips} /> : null}
              </div>
            </LegalSection>
          </div>
        );
      })}

      {/* R6-pages L5: the other way in, for accounts the client owns. */}
      <div id="client-connect-link" className="scroll-mt-6">
        <LegalSection title="Letting a client connect their accounts">
          <ul className="list-disc space-y-1 pl-5">
            <li>
              An owner makes the link in Settings, under Connections, Client connect link: tick the
              platforms it offers, then copy the link and send it to your client.
            </li>
            <li>
              Your client opens it and signs in on each platform. They don&apos;t need a{" "}
              {PRODUCT_NAME} account, and you never see their password.
            </li>
            <li>
              The link works for 14 days. An owner can replace it or turn it off at any time, and it
              stops working when the owner who made it is no longer an owner.
            </li>
            <li>
              It connects a platform that has no working account yet, or one that is about to stop
              working; it never replaces an account that works.
            </li>
          </ul>
        </LegalSection>
      </div>

      <div id="weekly-auto-fill" className="scroll-mt-6">
        <LegalSection title="Weekly auto-fill">
          <ul className="list-disc space-y-1 pl-5">
            <li>
              An owner turns it on in Settings, under Weekly auto-fill. Every Thursday {PRODUCT_NAME} picks the
              best photos and videos added in the last 60 days that have not been posted, writes their captions
              and schedules them into next week&apos;s posting times. Owners get an email when it is done.
            </li>
            <li>
              Photos of the same session that were uploaded together can go out in one post, up to 5 at a time. Every
              posting time is filled first.
            </li>
            <li>
              The Queue shows every photo of such a post. To take one out, press Edit on the post, then Remove under
              the photo, and save. That photo stays out of later weeks too.
            </li>
            <li>
              Nothing needs approving. The posts are ordinary scheduled posts and go out at their time. They show
              Auto-filled in the Queue.
            </li>
            <li>
              To stop one, open the Queue and press Cancel on it. The post does not go out, and Cancel keeps that
              file, or every photo in that post, out of later weeks.
            </li>
            <li>
              Photos and videos that may show a child are left out unless an owner chooses Include them in
              Settings. Include them only if you have the parents&apos; consent to post them, for example on a photo
              consent form.
            </li>
            <li>
              When photos run out, {PRODUCT_NAME} can make pictures itself: a short tip, an answer customers often
              ask for, or a service, with your logo and color. This is off until an owner sees examples and turns it
              on in Settings, under Weekly auto-fill.
            </li>
            <li>
              At most two go out in any seven days, only in posting times your photos left empty. What a picture says
              about your business comes from your website and About your business. They go to Instagram, Facebook, X,
              LinkedIn and Pinterest, and never to Google, which asks for real photos.
            </li>
            <li>
              TikTok is not included: TikTok asks you to choose each post&apos;s settings yourself.
            </li>
          </ul>
        </LegalSection>
      </div>

      <div id="ask-for-a-review" className="scroll-mt-6">
        <LegalSection title="How do I ask a customer for a review?">
          <ul className="list-disc space-y-1 pl-5">
            <li>
              Open{" "}
              <Link href="/reviews/ask" className="underline underline-offset-2">
                Ask for a review
              </Link>
              , from the Dashboard or the Reviews page. It needs Google Business Profile connected, with your
              location chosen.
            </li>
            <li>
              Type the customer&apos;s first name, then press Text message or WhatsApp. Your own app opens with the
              message and your Google review link ready. You choose the customer and press send.
            </li>
            <li>
              With several locations, choose the right one above the first name. A team member can ask for the location
              chosen in Settings.
            </li>
            <li>
              Three days later the same page and the Dashboard offer one reminder to send the same way. Press No need if
              they have already reviewed you.
            </li>
            <li>
              {PRODUCT_NAME} keeps only the first name, the dates and which location, for 90 days. It can&apos;t tell
              whether a customer left a review.
            </li>
            <li>
              Google&apos;s rules: ask everyone the same way, happy or not, and never offer anything for a review.
            </li>
          </ul>
        </LegalSection>
      </div>

      <div id="troubleshooting" className="scroll-mt-6">
        <LegalSection title="When something goes wrong">
          <p className="mb-2">
            If a connection fails, Settings shows a message at the top of the page. It means one of
            these:
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <span className="text-foreground">You cancelled on the platform&apos;s screen.</span>{" "}
              Nothing new was connected. If you used Switch account, the old account was already
              disconnected: click Connect. Otherwise, click Connect (or Reconnect, if the platform is
              already connected) to try again.
            </li>
            <li>
              <span className="text-foreground">
                The connection was started from a different account.
              </span>{" "}
              Sign in to the {PRODUCT_NAME} account you want to connect, then try again.
            </li>
            {/* R8-pages L7: Settings' different-account banner links here. */}
            <li>
              <span className="text-foreground">Reconnect came back with a different account.</span>{" "}
              Nothing changed: the connection still posts where it did. Press Reconnect again and sign in
              to the account that is connected. {/* R52 pages-a L2: Settings' own step, so they can't drift. */}
              For a LinkedIn page, {signInTo("linkedin", "that page")}. For a Facebook Page,{" "}
              {signInTo("facebook_page", "the connected Page")}. For Instagram,{" "}
              {signInTo("instagram", "the connected Instagram account")}. LinkedIn reuses the account signed in to LinkedIn in this browser, so
              sign out of LinkedIn first (
              <ExternalLink href={LINKEDIN_SIGN_OUT_URL} className="underline underline-offset-2">
                open LinkedIn sign-out
              </ExternalLink>
              ; Reconnect shows the steps). To use the other account instead, use Switch account.
            </li>
            <li>
              <span className="text-foreground">You are not the workspace owner.</span> Only the
              owner can connect accounts. Ask them to connect it.
            </li>
            <li>
              <span className="text-foreground">
                The LinkedIn account is not a Super admin of any company page.
              </span>{" "}
              Sign in to LinkedIn with an account that is a Super admin of your page, then click
              Connect (or Reconnect, if the platform is already connected).
            </li>
            {advertised.includes("pinterest") ? (
              <li>
                <span className="text-foreground">
                  The Pinterest account has no board we can post to.
                </span>{" "}
                Create a board on Pinterest (not a secret one), then click Connect (or Reconnect, if the platform is
                already connected).
              </li>
            ) : null}
          </ul>
          <p className="mt-2">
            If it still fails, write to{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="underline underline-offset-2">
              {SUPPORT_EMAIL}
            </a>{" "}
            and say which platform you were connecting.
          </p>
        </LegalSection>
      </div>

      <LegalSection title="Removing access">
        <p>
          Disconnect in Settings removes the connection from {PRODUCT_NAME}. Each platform also lets
          you remove the access you gave {PRODUCT_NAME} in its own settings.
        </p>
      </LegalSection>
    </LegalPage>
  );
}

function GuideList({
  title,
  items,
  ordered = false,
}: {
  title: string;
  items: string[];
  ordered?: boolean;
}) {
  const List = ordered ? "ol" : "ul";
  return (
    <div>
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-foreground">{title}</h3>
      <List className={`${ordered ? "list-decimal" : "list-disc"} space-y-1 pl-5`}>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </List>
    </div>
  );
}
