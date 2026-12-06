"use client";

import {
  Bookmark,
  Eye,
  MessageCircle,
  MousePointerClick,
  Share2,
  ThumbsUp,
  type LucideIcon,
} from "lucide-react";

import { useState } from "react";
import type { Platform } from "@prisma/client";

import { formatNumber } from "@/lib/formatNumber";
import { IMPRESSION_PLATFORMS } from "@/lib/monthlyReport";
import { platformLabel } from "@/lib/platforms";
import { countWord } from "@/lib/plural";
import type { PostJobResultDTO, PostMetricDTO } from "@/lib/postsDto";

/**
 * Platforms whose numbers socialMetricsSync.ts reads: daily for a post's first
 * 7 days, then about weekly until it is 60 days old.
 * Kept here, not imported from postsDto.ts: client code takes only types from it.
 */
const DAILY_METRIC_PLATFORMS: readonly Platform[] = ["instagram", "facebook_page", "linkedin", "pinterest"];

/**
 * Format a count for display: thousands-separated in the app's one format
 * (formatNumber, not the browser's locale), or "—" when null (never 0).
 */
function formatCount(value: number | null): string {
  return value == null ? "—" : formatNumber(value);
}

interface StatProps {
  icon: LucideIcon;
  /** The word for 1, e.g. "view". */
  one: string;
  /** The word for every other count, e.g. "views". */
  label: string;
  value: number | null;
}

function Stat({ icon: Icon, one, label, value }: StatProps) {
  return (
    <span className="flex items-center gap-1.5">
      <Icon aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
      <span className="font-medium tabular-nums text-foreground">{formatCount(value)}</span>
      <span className="text-muted-foreground">{countWord(value, one, label)}</span>
    </span>
  );
}

/**
 * Roadmap Phase 8 — per-post engagement stats for a successful YouTube result.
 * Views / likes / comments, with "—" for any count not yet fetched (or hidden by
 * the creator). Purely presentational; the parent decides when to render it
 * (only for successful YouTube results).
 */
/** The numbers the daily platforms can carry, in the order they are shown. */
const DAILY_STATS: Array<{
  key: keyof Omit<PostMetricDTO, "fetchedAt">;
  one: string;
  label: string;
  icon: LucideIcon;
}> = [
  { key: "views", one: "view", label: "views", icon: Eye },
  { key: "likes", one: "like", label: "likes", icon: ThumbsUp },
  { key: "comments", one: "comment", label: "comments", icon: MessageCircle },
  { key: "shares", one: "share", label: "shares", icon: Share2 },
  { key: "clicks", one: "click", label: "clicks", icon: MousePointerClick },
  { key: "saves", one: "save", label: "saves", icon: Bookmark },
];

type DailyResult = PostJobResultDTO & { metric: PostMetricDTO };

/**
 * The results whose numbers the card shows for the daily platforms
 * (Instagram, Facebook, LinkedIn, Pinterest): successful, with an id, and with
 * at least one stored number. A platform the post went to as a Story
 * (`storyPlatforms`, the job's PostJobDTO.storyPlatforms) shows none: a Story
 * is not read.
 */
export function dailyMetricResults(
  results: PostJobResultDTO[],
  storyPlatforms: readonly Platform[] = [],
): DailyResult[] {
  return results.filter(
    (result): result is DailyResult =>
      DAILY_METRIC_PLATFORMS.includes(result.platform) &&
      !storyPlatforms.includes(result.platform) &&
      result.status === "success" &&
      Boolean(result.externalPostId) &&
      result.metric !== null &&
      DAILY_STATS.some(({ key }) => result.metric?.[key] != null),
  );
}

/** Numbers read within this long count as kept up to date by the sync's schedule. */
const FRESH_FOR_MS = 2 * 24 * 60 * 60 * 1000;

function formatReadDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/**
 * R43 pages-b L3: the sync reads only posts from the last 60 days and keeps
 * old numbers when a read fails, so the schedule is said only while every
 * shown platform was read within two days. R118-S: the schedule is daily for
 * a post's first 7 days, then about weekly, so an older post mostly shows its
 * last read's day. Otherwise the last read's day:
 * one line when every platform shares it, else each platform's own, so no
 * date is claimed for a platform it doesn't belong to.
 */
export function freshnessLine(shown: DailyResult[], now: number): string {
  const stale = shown.some((result) => {
    const read = Date.parse(result.metric.fetchedAt);
    return Number.isNaN(read) || now - read > FRESH_FOR_MS;
  });
  if (!stale) return "Updated once a day for a post's first 7 days, then about once a week until it is 60 days old.";
  const days = shown.map((result) => formatReadDay(result.metric.fetchedAt));
  // One line when every platform was last read on the same local day.
  if (days.every((day) => day === days[0])) return `Last updated ${days[0]}.`;
  return shown.map((result, i) => `${platformLabel(result.platform)} last updated ${days[i]}.`).join(" ");
}

/**
 * 2026-11-10: the numbers of the daily platforms, one row per platform, each
 * number only when the platform gave it, then one line saying how fresh they
 * are (freshnessLine). Renders nothing when there is nothing to show.
 */
export function DailyMetricStats({
  results,
  storyPlatforms = [],
}: {
  results: PostJobResultDTO[];
  storyPlatforms?: readonly Platform[];
}) {
  // Read once, when the card first appears: a two-day line needs no ticking clock.
  const [openedAt] = useState(() => Date.now());
  const shown = dailyMetricResults(results, storyPlatforms);
  if (shown.length === 0) return null;
  return (
    <div className="mt-3 space-y-1 text-xs">
      {shown.map((result) => (
        <div
          key={result.platform}
          role="group"
          aria-label={`${platformLabel(result.platform)} numbers`}
          className="flex flex-wrap items-center gap-x-4 gap-y-1"
        >
          <span className="font-medium text-foreground">{platformLabel(result.platform)}</span>
          {DAILY_STATS.filter(({ key }) => result.metric[key] != null).map(({ key, one, label, icon }) =>
            // R85: LinkedIn's and Pinterest's stored views are impressions.
            key === "views" && IMPRESSION_PLATFORMS.includes(result.platform) ? (
              <Stat key={key} icon={icon} one="impression" label="impressions" value={result.metric[key]} />
            ) : (
              <Stat key={key} icon={icon} one={one} label={label} value={result.metric[key]} />
            ),
          )}
        </div>
      ))}
      <p className="text-muted-foreground">{freshnessLine(shown, openedAt)}</p>
    </div>
  );
}

export function PostMetricStats({ metric }: { metric: PostMetricDTO | null }) {
  return (
    <div
      role="group"
      aria-label="YouTube engagement"
      className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
    >
      <Stat icon={Eye} one="view" label="views" value={metric?.views ?? null} />
      <Stat icon={ThumbsUp} one="like" label="likes" value={metric?.likes ?? null} />
      <Stat icon={MessageCircle} one="comment" label="comments" value={metric?.comments ?? null} />
    </div>
  );
}
