import { NextResponse } from "next/server";

import { summarizeListingMetrics, type ListingMetricTotals, type ListingProblem } from "@/lib/listingMetrics";
import { getWorkspaceContext } from "@/lib/workspace";
import { signedOutResponse } from "@/lib/signedOutResponse";
import { renderedWorkspaceRefusal, sentWorkspaceId } from "@/lib/workspaceChanged";
import { listingMetricsRange, readListingNumbers } from "@/server/listingNumbers";

export const dynamic = "force-dynamic";

/** Days in each window the dashboard card compares. */
export const LISTING_METRICS_WINDOW_DAYS = 28;

/**
 * Days asked of Google: both windows, and more than a month behind them, since
 * the current window ends on the last day Google has counted, not on today.
 */
const LISTING_METRICS_READ_DAYS = 90;

export interface ListingMetricsResponse {
  /** Null when no Google listing is chosen, or its numbers aren't there. */
  listing: {
    title: string;
    windowDays: number;
    /** The newest day Google has counted (YYYY-MM-DD), the end of the current window. */
    endDay: string;
    current: ListingMetricTotals;
    /** Null when Google has no days for the whole window before the current one. */
    previous: ListingMetricTotals | null;
  } | null;
  /** Only when a chosen listing's numbers aren't there. */
  problem?: ListingProblem;
}

/**
 * GET /api/insights/listing-metrics: the active workspace's Google listing
 * numbers over the last 28 days Google has counted and the 28 before, read from
 * Google now and kept nowhere (server/listingNumbers.ts, which also holds the
 * limit on reads). Any member may read it, like publish health.
 */
export async function GET(request: Request) {
  const context = await getWorkspaceContext();
  if (!context) {
    return signedOutResponse();
  }

  // R32 publishing L1: the page's workspace, so a dashboard left on another one never shows this listing.
  const workspaceRefusal = renderedWorkspaceRefusal(sentWorkspaceId(request), context);
  if (workspaceRefusal) return workspaceRefusal;

  const numbers = await readListingNumbers(
    context.workspace.id,
    listingMetricsRange(new Date(), LISTING_METRICS_READ_DAYS),
  );
  if (numbers.state === "none") {
    return NextResponse.json({ listing: null } satisfies ListingMetricsResponse);
  }
  if (numbers.state === "problem") {
    return NextResponse.json({ listing: null, problem: numbers.problem } satisfies ListingMetricsResponse);
  }

  const summary = summarizeListingMetrics(numbers.days, LISTING_METRICS_WINDOW_DAYS);
  if (!summary.endDay || !summary.current) {
    return NextResponse.json({ listing: null, problem: "no-numbers" } satisfies ListingMetricsResponse);
  }

  const payload: ListingMetricsResponse = {
    listing: {
      title: numbers.title ?? context.workspace.name,
      windowDays: LISTING_METRICS_WINDOW_DAYS,
      endDay: summary.endDay,
      current: summary.current,
      previous: summary.previous,
    },
  };
  return NextResponse.json(payload);
}
