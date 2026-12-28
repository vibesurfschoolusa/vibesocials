"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { WorkspaceRole } from "@prisma/client";

import type { ListingMetricsResponse } from "@/app/api/insights/listing-metrics/route";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  LISTING_NOT_LOADED,
  LISTING_TRY_LATER,
  describeListingChange,
  type ListingMetricTotals,
  type ListingProblem,
} from "@/lib/listingMetrics";
import { SETTINGS_CONNECTIONS_HREF } from "@/lib/platforms";
import { countWord } from "@/lib/plural";
import { withWorkspaceId } from "@/lib/workspaceChanged";

type Listing = NonNullable<ListingMetricsResponse["listing"]>;

const NUMBERS: Array<{ key: keyof ListingMetricTotals; label: string }> = [
  { key: "views", label: "Views" },
  { key: "calls", label: "Calls" },
  { key: "directionRequests", label: "Direction requests" },
  { key: "websiteClicks", label: "Website clicks" },
];

/** After this many days without a new number, the card says Google has nothing newer. */
const STALE_AFTER_DAYS = 10;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "6 November", with the year when it is not `today`'s. */
function dayLabel(key: string, today: Date): string {
  const [year, month, day] = key.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]}${year === today.getFullYear() ? "" : ` ${year}`}`;
}

/** Whole days from `key` (YYYY-MM-DD) to the viewer's calendar day `today`. */
function daysSince(key: string, today: Date): number {
  const [year, month, day] = key.split("-").map(Number);
  return Math.round(
    (Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.UTC(year, month - 1, day)) / 86_400_000,
  );
}

/**
 * Who looks at the Google connection, by the viewer's role: only an owner can.
 * Lead review (R35): with the role unknown (setup not read), a sentence true for both.
 */
const CHECK_LEAD: Record<WorkspaceRole | "unknown", string> = {
  owner: "Check",
  member: "The workspace owner can check",
  unknown: "An owner can check",
};

/** The card when a chosen listing's numbers aren't there: that, and what to do about it. */
function ListingMissingCard({ problem, role }: { problem: ListingProblem; role: WorkspaceRole | "unknown" }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Google listing</CardTitle>
        <CardDescription>
          {problem === "no-numbers" ? "Google has no recent numbers for this listing." : `${LISTING_NOT_LOADED} `}
          {problem === "connection" ? (
            <>
              {CHECK_LEAD[role]} Google Business Profile under{" "}
              <Link href={SETTINGS_CONNECTIONS_HREF} className="underline">
                Connections in Settings
              </Link>
              .
            </>
          ) : problem === "try-later" ? (
            LISTING_TRY_LATER
          ) : null}
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

/** The card itself, from the route's answer; nothing without a chosen listing. */
export function ListingMetricsCardView({
  listing,
  problem = null,
  today,
  viewerRole = null,
}: {
  listing: Listing | null;
  /** Why a chosen listing's numbers aren't there. */
  problem?: ListingProblem | null;
  today: Date;
  /** The viewer's role, or null when the dashboard could not read it. */
  viewerRole?: WorkspaceRole | null;
}) {
  if (problem) return <ListingMissingCard problem={problem} role={viewerRole ?? "unknown"} />;
  if (!listing) return null;
  const end = dayLabel(listing.endDay, today);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          Google listing, {listing.windowDays} {countWord(listing.windowDays, "day", "days")} to {end}
        </CardTitle>
        <CardDescription>
          From Google, for {listing.title}. Google&apos;s numbers arrive two to three days late.
        </CardDescription>
        {daysSince(listing.endDay, today) > STALE_AFTER_DAYS ? (
          <p className="text-sm text-warning-ontint">Google has sent no new numbers since {end}.</p>
        ) : null}
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-4">
          {NUMBERS.map(({ key, label }) => {
            const change = describeListingChange(listing.current[key], listing.previous?.[key] ?? null);
            return (
              <div key={key} className="space-y-0.5">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="text-2xl font-semibold tabular-nums tracking-tight text-foreground">
                  {listing.current[key].toLocaleString("en-US")}
                </dd>
                {change ? <dd className="text-xs text-muted-foreground">{change}</dd> : null}
              </div>
            );
          })}
        </dl>
      </CardContent>
    </Card>
  );
}

/**
 * Dashboard card with the Google listing's views, calls, direction requests and
 * website clicks, which the route reads from Google. Renders nothing without a
 * chosen listing; when Google didn't give its numbers, or has none, the card
 * says so. Nothing on a failed fetch of our own: like publish health, it is
 * supplementary. R32: it reads for the workspace the page was drawn for, so a
 * refusal (another tab switched) also renders nothing.
 */
export function ListingMetricsCard({
  workspaceId,
  viewerRole = null,
}: {
  workspaceId: string | null;
  viewerRole?: WorkspaceRole | null;
}) {
  const [answer, setAnswer] = useState<ListingMetricsResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(withWorkspaceId("/api/insights/listing-metrics", workspaceId));
        if (!response.ok) return;
        const payload: ListingMetricsResponse = await response.json();
        if (!cancelled) setAnswer(payload);
      } catch {
        // Supplementary card: stay silent and render nothing.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  return (
    <ListingMetricsCardView
      listing={answer?.listing ?? null}
      problem={answer?.problem ?? null}
      today={new Date()}
      viewerRole={viewerRole}
    />
  );
}
