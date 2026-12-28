"use client";

import Link from "next/link";
import { CheckCircle2, Globe, Link2, PenSquare, Sparkles } from "lucide-react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { buttonVariants } from "@/components/ui/buttonVariants";
import { cn } from "@/lib/cn";
import { deriveGettingStarted, type GettingStartedStep, type WorkspaceSetup } from "@/lib/gettingStarted";
import type { ConnectionStatus } from "@/lib/connectionsDto";
import type { PostJobDTO } from "@/lib/postsDto";
import { readyToConnectSentence } from "@/lib/platformGuides";
import { SETTINGS_CONNECTIONS_HREF } from "@/lib/platforms";
import type { Platform } from "@prisma/client";

const POST_DEFAULTS_HREF = "/settings#post-defaults";
const ABOUT_BUSINESS_HREF = "/settings#about-your-business";
/** Settings starts the reading itself (components/business-facts-field.tsx). */
const READ_WEBSITE_HREF = "/settings?read=website#about-your-business";

/**
 * First-run "Get started" checklist, shown at the top of the dashboard until
 * the workspace has a connection and a post. An owner sees four steps
 * (connect, the footer, the business, a first post) with their done marks;
 * a member sees only the post, once something is connected. Purely derived
 * from the dashboard's fetches and the page's workspace read (no dismissed
 * flag): once connected and posted — or while a source is still
 * loading/failed — it renders nothing. See lib/gettingStarted.ts.
 */
export function GettingStarted({
  connections,
  jobs,
  setup,
  availablePlatforms,
}: {
  connections: ConnectionStatus[] | null;
  jobs: PostJobDTO[] | null;
  setup: WorkspaceSetup | null;
  /** The platforms this site offers, so the first step names only those. */
  availablePlatforms: readonly Platform[];
}) {
  const state = deriveGettingStarted(connections, jobs, setup);
  if (!state.show) return null;
  // R88-A: Pinterest's test mode comes with its row in the connections list
  // (the page cannot read the server's env); lib/platformApproval.ts decides
  // from it. No Pinterest row: mode unknown, so Pinterest is not promised.
  const pinterestRow = connections?.find((connection) => connection.platform === "pinterest");
  const readySentence = readyToConnectSentence(
    availablePlatforms,
    pinterestRow ? { pinterestTestMode: pinterestRow.testMode === true } : undefined,
  );
  const number = (step: GettingStartedStep) => state.steps.indexOf(step) + 1;
  const sees = (step: GettingStartedStep) => state.steps.includes(step);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Get started</CardTitle>
        <CardDescription>
          {state.steps.length === 1
            ? "This workspace has a platform connected, so you can create posts."
            : "Get set up. Steps 2 and 3 are settings that change every post."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-3">
          {sees("connect") ? (
          <Step
            index={number("connect")}
            done={state.connectDone}
            title="Connect a platform"
            description="Link YouTube, X, Instagram, or any of the others in Settings."
            note={
              readySentence ? (
                <>
                  {readySentence}{" "}
                  <Link href="/help" className="font-medium text-primary underline-offset-4 hover:underline">
                    setup guide
                  </Link>
                  .
                </>
              ) : (
                <>
                  Each platform needs something different.{" "}
                  <Link href="/help" className="font-medium text-primary underline-offset-4 hover:underline">
                    Read the setup guide.
                  </Link>
                </>
              )
            }
            action={
              <Link
                href={SETTINGS_CONNECTIONS_HREF}
                className={buttonVariants({
                  variant: "primary",
                  size: "sm",
                  className: "gap-1.5",
                })}
              >
                <Link2 aria-hidden className="h-3.5 w-3.5" />
                Connect
              </Link>
            }
          />
          ) : null}
          {sees("footer") ? (
            <Step
              index={number("footer")}
              done={state.footerDone}
              title="Set what every post ends with"
              description="Your website and hashtags are added to the end of every post."
              action={
                <Link
                  href={POST_DEFAULTS_HREF}
                  className={buttonVariants({ variant: "outline", size: "sm", className: "gap-1.5" })}
                >
                  <Globe aria-hidden className="h-3.5 w-3.5" />
                  Add website
                </Link>
              }
            />
          ) : null}
          {sees("business") ? (
            <Step
              index={number("business")}
              done={state.businessDone}
              title="Tell the AI about your business"
              description={
                setup?.websiteSet
                  ? "The AI reads your website and drafts what it should know. You check it before it is saved."
                  : "What you offer and where. Every caption the AI writes draws on it."
              }
              action={
                <Link
                  href={setup?.websiteSet ? READ_WEBSITE_HREF : ABOUT_BUSINESS_HREF}
                  className={buttonVariants({ variant: "outline", size: "sm", className: "gap-1.5" })}
                >
                  <Sparkles aria-hidden className="h-3.5 w-3.5" />
                  {setup?.websiteSet ? "Read my website" : "Describe it"}
                </Link>
              }
            />
          ) : null}
          <Step
            index={number("post")}
            done={state.postDone}
            title="Create your first post"
            description="Upload once, pick your platforms, and publish or schedule."
            action={
              <Link
                href="/posts/new"
                className={buttonVariants({
                  variant: state.connectDone ? "primary" : "outline",
                  size: "sm",
                  className: "gap-1.5",
                })}
              >
                <PenSquare aria-hidden className="h-3.5 w-3.5" />
                Create post
              </Link>
            }
          />
        </ol>
      </CardContent>
    </Card>
  );
}

/**
 * "Working for clients?": the three client links, for owners, below the
 * dashboard's main content. Not a checklist: it shows once the workspace
 * is connected and has a post, or while the owner has an active client
 * link. Never shown to members, who cannot make these links.
 */
export function WorkingForClients({
  connections,
  jobs,
  setup,
}: {
  connections: ConnectionStatus[] | null;
  jobs: PostJobDTO[] | null;
  setup: WorkspaceSetup | null;
}) {
  if (!deriveGettingStarted(connections, jobs, setup).showClients) return null;
  const linkClass = "font-medium text-primary underline-offset-4 hover:underline";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Working for clients?</CardTitle>
        {setup?.clientLinksPaused ? null : (
          <CardDescription>
            Make each link on the page it opens, then send it yourself. Your client needs no account.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent>
        {/* P1: without the plan feature the links are paused, so the block says where they come from. */}
        {setup?.clientLinksPaused ? (
          <p className="text-sm text-muted-foreground">
            Client upload, review and connect links come with the Growth and Pro plans. See{" "}
            <Link href="/settings#plan" className={linkClass}>Settings, Plan</Link>.
          </p>
        ) : (
          <ul className="space-y-2 text-sm text-muted-foreground">
            <li>
              <Link href="/settings#connect-link" className={linkClass}>Send a connect link</Link>: your client
              connects their own accounts, without sharing a password.
            </li>
            <li>
              <Link href="/media" className={linkClass}>Send an upload link</Link>: your client sends photos and
              videos from their phone.
            </li>
            <li>
              <Link href="/queue" className={linkClass}>Send a client review link</Link>: your client approves scheduled
              posts or asks for a change.
            </li>
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function Step({
  index,
  done,
  title,
  description,
  note,
  action,
}: {
  index: number;
  done: boolean;
  title: string;
  description: string;
  /** A second line under the description, while the step is not done. */
  note?: React.ReactNode;
  action: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-3">
      {done ? (
        <CheckCircle2
          aria-hidden
          className="mt-0.5 h-6 w-6 shrink-0 text-success"
        />
      ) : (
        <span
          aria-hidden
          className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border text-xs font-semibold text-muted-foreground"
        >
          {index}
        </span>
      )}
      <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p
            className={cn(
              "text-sm font-medium",
              done ? "text-muted-foreground line-through" : "text-foreground",
            )}
          >
            {title}
            {done ? <span className="sr-only"> (done)</span> : null}
          </p>
          {!done ? (
            <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
          ) : null}
          {!done && note ? (
            <p className="mt-0.5 text-sm text-muted-foreground">{note}</p>
          ) : null}
        </div>
        {!done ? <div className="shrink-0">{action}</div> : null}
      </div>
    </li>
  );
}
