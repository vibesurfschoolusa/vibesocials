import type { Metadata } from "next";
import Link from "next/link";

import { ClientPageShell } from "@/components/client-page-header";
import { ReportMonthPicker } from "@/components/reports/monthly-report";
import { findClientPageLogo } from "@/lib/clientPageLogo";
import { prisma } from "@/lib/db";
import { parseReportMonth, reportMonths } from "@/lib/monthlyReport";
import { REVIEW_LINK_INACTIVE_MESSAGE } from "@/lib/reviewLink";
import { findActiveReviewLink } from "@/server/reviewLink";
import { CLIENT_LINK_PREVIEW } from "@/lib/linkPreview";

import { ClientReportView } from "./client-report-view";

/**
 * /v/[token]/report?month=YYYY-MM — the monthly report through a client review
 * link (18a), signed out, no app shell (/v is public in proxy.ts and nav.ts).
 * Built as /v/[token] is: an unknown and a revoked link get the same single
 * sentence, and the report itself comes from GET
 * /api/review-link/[token]/report, which is rate limited and takes the
 * workspace from the link alone. The view is given the token and the month.
 */

interface ClientReportPageProps {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const metadata: Metadata = {
  title: "Monthly report",
  description: CLIENT_LINK_PREVIEW.report,
  robots: { index: false, follow: false },
  // The token is in the address: never pass it on to another site.
  referrer: "no-referrer",
};

/** R73-T item 13: the not-active page links the Terms and Privacy, as /v and /u do. */
function LegalLinks() {
  return (
    <p className="mt-8 text-center text-xs text-muted-foreground">
      <Link href="/terms" className="underline underline-offset-2 hover:text-foreground">Terms</Link>
      {" · "}
      <Link href="/privacy" className="underline underline-offset-2 hover:text-foreground">Privacy Policy</Link>
    </p>
  );
}

export default async function ClientReportPage({ params, searchParams }: ClientReportPageProps) {
  const { token } = await params;
  const link = await findActiveReviewLink(token);

  if (!link) {
    return (
      <ClientPageShell workspace={null} title="This link is not active" width="2xl">
        <p className="text-base">{REVIEW_LINK_INACTIVE_MESSAGE}</p>
        <LegalLinks />
      </ClientPageShell>
    );
  }

  const logoUrl = await findClientPageLogo(link.workspaceId);
  const now = new Date();
  const { month } = await searchParams;
  // R5-new-customer L9: a workspace made this month opens on this month.
  const createdAt = month
    ? null
    : ((await prisma.workspace.findUnique({ where: { id: link.workspaceId }, select: { createdAt: true } }))
        ?.createdAt ?? null);
  const parsed = parseReportMonth(month, now, createdAt);
  const months = reportMonths(now);

  // No title in the header: the report carries its own, with the month, and
  // the view shows "Monthly report" until then. The header is a <header>,
  // which the print sheet hides.
  return (
    <ClientPageShell workspace={{ name: link.workspaceName, logoUrl }} width="2xl">
      <div className="space-y-6">
        <div data-report-noprint className="space-y-4">
          <Link href={`/v/${token}`} className="inline-flex min-h-10 items-center text-sm underline">
            Back to upcoming posts
          </Link>
          {/* R60 pages-a-2 L2: the view offers Print once the report has loaded. */}
          <div className="flex flex-wrap items-end justify-between gap-3">
            <ReportMonthPicker months={months} selected={parsed.ok ? parsed.month : months[1]} />
          </div>
        </div>
        {parsed.ok ? (
          <ClientReportView token={token} month={parsed.month} />
        ) : (
          // R12-pages L6: no report, so no report title; the page still has an h1.
          <div className="space-y-3">
            <h1 className="text-2xl font-bold tracking-tight">Monthly report</h1>
            <p className="text-sm">{parsed.error}</p>
          </div>
        )}
      </div>
    </ClientPageShell>
  );
}
