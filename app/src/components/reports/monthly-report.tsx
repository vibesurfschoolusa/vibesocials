import Link from "next/link";

import { ExternalLink, NEW_TAB_HINT } from "@/components/external-link";
import { MediaThumb } from "@/components/media-thumb";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import {
  LISTING_NOT_LOADED,
  LISTING_TRY_LATER,
  describeListingChange,
  type ListingMetricTotals,
  type ListingProblem,
} from "@/lib/listingMetrics";
import {
  REPORT_NUMBER_KEYS,
  REPORT_NUMBER_LABELS,
  REPORT_UTC_NOTE,
  failedLine,
  monthLabel,
  showingLine,
  type MonthlyReport,
  type PublicMonthlyReport,
  type ReportListing,
  type ReportPost,
} from "@/lib/monthlyReport";
import { formatNumber } from "@/lib/formatNumber";
import { SETTINGS_CONNECTIONS_HREF } from "@/lib/platforms";
import { labelName } from "@/lib/queueLabelName";
import { countWord } from "@/lib/plural";

import { LocalDay } from "./local-day";

/**
 * The monthly report (18a), as both pages show it: the workspace's /reports and
 * the client's /v/[token]/report. It renders the report object and nothing
 * else, so the two pages cannot differ in what they show. No hooks: it renders
 * on the server for the workspace and in the browser for the client.
 *
 * A post belongs to the month it was published in, counted in UTC; its date is
 * shown in the viewer's own time zone (LocalDay), as Activity shows it.
 */

/**
 * Print: the app's sidebar, top bar and drawer (aside, header, nav) and every
 * control go; the shell's sidebar gutter closes; dark text on white whatever
 * the theme. The variables are set on every selector globals.css themes with
 * (its system dark mode rule `:root:not(.light)` is more specific than
 * `:root`) and marked !important, and every text in the report is forced to
 * black, since browsers do not print backgrounds. A post never splits across pages; a link's address is printed
 * beside its label. Set as a string: React would escape characters in a
 * <style> child.
 */
const PRINT_CSS = `
@media print {
  @page { margin: 12mm; }
  :root, :root:not(.light), :root.dark, :root.light {
    color-scheme: light !important;
    --background: #ffffff !important;
    --foreground: #000000 !important;
    --card: #ffffff !important;
    --card-foreground: #000000 !important;
    --muted: #ffffff !important;
    --muted-foreground: #334155 !important;
    --border: #94a3b8 !important;
    --primary: #000000 !important;
  }
  html, body { background: #ffffff !important; color: #000000 !important; }
  [data-report], [data-report] * {
    color: #000000 !important;
    background: transparent !important;
    border-color: #94a3b8 !important;
  }
  aside, header, nav, [data-report-noprint] { display: none !important; }
  [class~="md:pl-64"] { padding-left: 0 !important; }
  [data-report-post], [data-report-block] { break-inside: avoid; page-break-inside: avoid; }
  [data-report-url] { display: inline !important; }
  [data-report] a { color: #000000 !important; }
  [data-report] img, [data-report] video { width: 2.5rem !important; height: 2.5rem !important; }
  [data-report] img[data-report-logo] { width: auto !important; height: auto !important; max-height: 48px !important; }
}
`;

function PostPicture({ post }: { post: ReportPost }) {
  // A post without a file (mediaCount 0) never had a picture to remove.
  if (post.mediaCount === 0) return null;
  if (!post.media) {
    return (
      <div
        className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[var(--radius)] border border-border bg-muted text-center text-[10px] leading-tight text-muted-foreground"
        role="img"
        aria-label="File removed"
      >
        File removed
      </div>
    );
  }
  // Eager: the report is the page people print (R82-T), and Ctrl+P leaves no time to load a lazy one.
  return <MediaThumb media={post.media} eager />;
}

/**
 * `position`: the post's place in the list, from 1. R58 client-journey L1: a
 * series shares one caption, so the links name it by that too. Not its day:
 * this renders on the server, whose UTC day can differ from the local date
 * LocalDay shows.
 */
function PostRow({ post, position }: { post: ReportPost; position: number }) {
  const name = labelName(post.caption);
  return (
    <li data-report-post className="rounded-[var(--radius)] border border-border bg-card p-3 text-card-foreground">
      <div className="flex gap-3">
        <PostPicture post={post} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">
            <LocalDay iso={post.publishedAt} />
            {post.mediaCount > 1 ? (
              <span className="ml-2 font-normal text-muted-foreground">{`${formatNumber(post.mediaCount)} photos`}</span>
            ) : null}
            {/* F6: the builder sets it from the pair link when both halves went out. */}
            {post.feedAndStory ? (
              <span className="ml-2 font-normal text-muted-foreground">Feed and Story</span>
            ) : null}
          </p>
          {post.caption ? <p className="mt-1 whitespace-pre-wrap break-words text-sm">{post.caption}</p> : null}
        </div>
      </div>
      <ul className="mt-3 space-y-2">
        {post.platforms.map((p) => {
          const numbers = REPORT_NUMBER_KEYS.filter((key) => typeof p.numbers[key] === "number");
          return (
            // A Feed and Story post lists a platform twice, once as its Story.
            <li key={`${p.platform}${p.story ? ":story" : ""}`} className="text-sm">
              <span className="font-medium">{p.platform}</span>
              {p.story ? (
                <span className="ml-2 rounded-full border border-border px-1.5 text-xs text-muted-foreground">Story</span>
              ) : null}
              {p.url ? (
                <>
                  {" "}
                  <ExternalLink
                    href={p.url}
                    aria-label={`View post ${position} on ${p.platform}${p.story ? " Story" : ""} "${name}" ${NEW_TAB_HINT}`}
                    className="text-primary underline"
                  >
                    View post
                  </ExternalLink>
                  <span data-report-url className="ml-1 hidden break-all text-xs">
                    {p.url}
                  </span>
                </>
              ) : null}
              {numbers.length > 0 ? (
                <span className="mt-0.5 block text-muted-foreground">
                  {numbers.map((key) => `${REPORT_NUMBER_LABELS[key]} ${formatNumber(p.numbers[key] ?? 0)}`).join(" · ")}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </li>
  );
}

/** One Totals number, in the listing cards' look; `covers` is "across N posts". */
function TotalCard({ label, value, covers }: { label: string; value: number; covers?: string }) {
  return (
    <li className="min-w-0 rounded-[var(--radius)] border border-border p-3 text-sm">
      <span className="block text-muted-foreground">{label}</span>
      <span className="block break-words text-lg font-semibold">{formatNumber(value)}</span>
      {covers ? <span className="block text-muted-foreground">{covers}</span> : null}
    </li>
  );
}

const LISTING_LINES:{ key: keyof ListingMetricTotals; label: string }[] = [
  { key: "views", label: "Views (Search and Maps)" },
  { key: "calls", label: "Calls" },
  { key: "directionRequests", label: "Direction requests" },
  { key: "websiteClicks", label: "Website clicks" },
];

function ListingSection({ listing }: { listing: ReportListing }) {
  return (
    <section data-report-block className="space-y-2">
      <h2 className="text-lg font-semibold">Google listing</h2>
      <p className="text-sm text-muted-foreground">
        {listing.title ? `From Google, for ${listing.title}. ` : null}
        {`Numbers for ${formatNumber(listing.daysCovered)} of ${formatNumber(listing.daysCounted)} ${countWord(listing.daysCounted, "day", "days")}${listing.partial ? " so far" : ""}.`}
        {listing.partial ? " This month is not over yet, so these numbers are partial." : null}
        {!listing.partial && !listing.previous ? " No comparison with the month before: one of the two months has days without numbers." : null}
      </p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {LISTING_LINES.map(({ key, label }) => {
          const change = describeListingChange(listing.totals[key], listing.previous ? listing.previous[key] : null);
          return (
            <li key={key} className="rounded-[var(--radius)] border border-border p-3 text-sm">
              <span className="block text-muted-foreground">{label}</span>
              <span className="text-lg font-semibold">{formatNumber(listing.totals[key])}</span>
              {change ? <span className="ml-2 text-muted-foreground">{`${change} on the month before`}</span> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * A chosen listing's numbers that aren't there. `advise` is the workspace's own
 * page: what to do about it is never printed, nor told to a client.
 */
function ListingMissing({ problem, inProgress, advise }: { problem: ListingProblem; inProgress: boolean; advise: boolean }) {
  const none = problem === "no-numbers";
  return (
    <section data-report-block className="space-y-2">
      <h2 className="text-lg font-semibold">Google listing</h2>
      <p className="text-sm text-muted-foreground">
        {none ? `Google has no numbers for this month${inProgress ? " yet" : ""}.` : LISTING_NOT_LOADED}
        {advise && !none ? (
          <span data-report-noprint>
            {" "}
            {problem === "connection" ? (
              <>
                An owner can check Google Business Profile under{" "}
                <Link href={SETTINGS_CONNECTIONS_HREF} className="underline">
                  Connections in Settings
                </Link>
                .
              </>
            ) : (
              LISTING_TRY_LATER
            )}
          </span>
        ) : null}
      </p>
    </section>
  );
}

export function MonthlyReportView({
  report,
  activityHref,
  titleAs: Title = "h1",
  logoPrintOnly = false,
}: {
  /** The client's page gets the public report, which has no `failed`. */
  report: MonthlyReport | PublicMonthlyReport;
  /**
   * The workspace's own page: its failures are listed, linked to Activity, and
   * it says what to do when the listing's numbers didn't load. The client's page
   * passes none, and leaves both out (they are the workspace's to fix, not the
   * client's to read).
   */
  activityHref?: string;
  /** The workspace page has its own Reports h1 above; the client page has no other, so it keeps h1. */
  titleAs?: "h1" | "h2";
  /**
   * The client's page shows the logo in its header, which printing hides; there
   * the report's own logo appears on paper only, so the screen shows it once.
   */
  logoPrintOnly?: boolean;
}) {
  const showing = showingLine(report.posts.length, report.postCount);
  return (
    <article data-report className="space-y-6">
      <style dangerouslySetInnerHTML={{ __html: PRINT_CSS }} />
      {/* A div, not a header: the print sheet hides the app's header elements. */}
      <div data-report-block className="space-y-1">
        <div className="flex items-center gap-3">
          {report.logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- the logo's public storage address, as media-thumb.tsx; alt is empty because the name is beside it
            <img data-report-logo src={report.logoUrl} alt="" className={`max-h-12 w-auto max-w-[12rem] shrink-0 rounded-md bg-white p-1 object-contain print:p-0${logoPrintOnly ? " hidden print:block" : ""}`} />
          ) : null}
          <Title className="min-w-0 break-words text-2xl font-bold tracking-tight">
            {`${report.workspaceName}: ${monthLabel(report.month)}`}
          </Title>
        </div>
        <p className="text-sm text-muted-foreground">
          {REPORT_UTC_NOTE}
          {report.inProgress ? " This month is not over yet: the report shows it so far." : null}
        </p>
      </div>

      <section data-report-block className="space-y-2 text-sm">
        <h2 className="text-lg font-semibold">Totals</h2>
        {/* The listing's cards, two to a row even on a phone: the labels are short. */}
        <ul data-report-totals className="grid grid-cols-2 gap-2">
          <TotalCard label="Posts published" value={report.postCount} />
          {report.totals.numbers.map((total) => (
            <TotalCard
              key={total.key}
              label={total.label}
              value={total.sum}
              covers={`across ${formatNumber(total.posts)} ${countWord(total.posts, "post", "posts")}`}
            />
          ))}
        </ul>
        {report.totals.resultsByPlatform.length > 0 ? (
          <p>{`Posts per platform: ${report.totals.resultsByPlatform.map((r) => `${r.platform}: ${formatNumber(r.count)}`).join(" · ")}`}</p>
        ) : null}
        {showing && report.totals.numbers.length > 0 ? (
          <p className="text-muted-foreground">The numbers cover the posts listed below.</p>
        ) : null}
      </section>

      {report.listing ? <ListingSection listing={report.listing} /> : null}
      {report.listingProblem ? (
        <ListingMissing
          problem={report.listingProblem}
          inProgress={report.inProgress}
          advise={activityHref !== undefined}
        />
      ) : null}

      {activityHref && "failed" in report && report.failed.length > 0 ? (
        <section data-report-block className="space-y-1 text-sm">
          <h2 className="text-lg font-semibold">Did not publish</h2>
          <ul>
            {report.failed.map((entry) => (
              <li key={entry.platform}>
                <Link href={activityHref} className="underline">
                  {failedLine(entry)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Posts</h2>
        {showing ? <p className="text-sm text-muted-foreground">{showing}</p> : null}
        {report.posts.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing was published this month.</p>
        ) : (
          <ul className="space-y-3">
            {report.posts.map((post, i) => (
              <PostRow key={`${post.publishedAt}-${i}`} post={post} position={i + 1} />
            ))}
          </ul>
        )}
      </section>
    </article>
  );
}

/**
 * The month list as a plain GET form, so it works without script on both
 * pages and the choice lands in the address (?month=YYYY-MM).
 */
export function ReportMonthPicker({ months, selected }: { months: string[]; selected: string }) {
  return (
    <form method="get" data-report-noprint className="flex flex-wrap items-end gap-2">
      <label className="text-sm">
        <span className="mb-1 block font-medium">Month</span>
        <Select name="month" defaultValue={selected} className="w-56">
          {months.map((month, i) => (
            <option key={month} value={month}>
              {i === 0 ? `${monthLabel(month)} (so far)` : monthLabel(month)}
            </option>
          ))}
        </Select>
      </label>
      <Button type="submit" variant="outline">
        Show
      </Button>
    </form>
  );
}
