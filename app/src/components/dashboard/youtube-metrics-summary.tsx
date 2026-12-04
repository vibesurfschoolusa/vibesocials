"use client";

import { Eye, MessageCircle, ThumbsUp, type LucideIcon } from "lucide-react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { summarizeYouTubeMetrics } from "@/lib/metricsSummary";
import type { Platform } from "@prisma/client";

import { formatNumber } from "@/lib/formatNumber";
import { metricsMaturityNote } from "@/lib/platforms";
import type { UsePostJobsResult } from "@/hooks/usePostJobs";

interface SummaryStatProps {
  icon: LucideIcon;
  label: string;
  value: number;
}

function SummaryStat({ icon: Icon, label, value }: SummaryStatProps) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon aria-hidden className="h-3.5 w-3.5" />
        {label}
      </dt>
      <dd className="whitespace-nowrap text-2xl font-semibold tabular-nums tracking-tight text-foreground">
        {formatNumber(value)}
      </dd>
    </div>
  );
}

/**
 * Roadmap Phase 8 — dashboard YouTube performance summary. Reuses the same
 * `GET /api/posts` payload the recent-activity feed loads and aggregates it
 * with the pure `summarizeYouTubeMetrics`, so it needs no new endpoint.
 * Renders nothing until there is at least one YouTube video with a fetched
 * metric — so users who don't post to YouTube (or whose first sync hasn't run
 * yet) never see an empty "0 views" card.
 *
 * Task 8 — takes `jobs` as a prop instead of calling `usePostJobs()` itself:
 * `Dashboard` (src/app/page.tsx) is the single fetch/poll owner, shared with
 * `RecentActivity` beside it.
 */
export function YouTubeMetricsSummary({
  jobs,
  availablePlatforms,
}: Pick<UsePostJobsResult, "jobs"> & {
  /** The platforms this site offers (advertisedPlatforms, read on the server). */
  availablePlatforms: readonly Platform[];
}) {
  if (!jobs) {
    return null;
  }

  const summary = summarizeYouTubeMetrics(jobs);
  if (summary.trackedVideos === 0) {
    return null;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">YouTube performance</CardTitle>
        <CardDescription className="text-xs">{metricsMaturityNote(availablePlatforms)}</CardDescription>
        <CardDescription>
          {/* "recent" is honest: the aggregate covers the recent jobs the
              activity feed loads, not the user's entire history (review Minor #4). */}
          Across {summary.trackedVideos} recent{" "}
          {summary.trackedVideos === 1 ? "video" : "videos"}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {/* R78-W: three fixed columns were about 82 px each on a 360 px phone, too
            narrow for 9,999,999; a column too narrow for one wraps to a new row. */}
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-4">
          <SummaryStat icon={Eye} label="Views" value={summary.totalViews} />
          <SummaryStat icon={ThumbsUp} label="Likes" value={summary.totalLikes} />
          <SummaryStat
            icon={MessageCircle}
            label="Comments"
            value={summary.totalComments}
          />
        </dl>
      </CardContent>
    </Card>
  );
}
