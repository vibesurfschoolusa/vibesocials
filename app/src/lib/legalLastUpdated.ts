import { BILLING_TERMS_LAST_UPDATED } from "./billingTerms";
import { LEGAL_LAST_UPDATED } from "./siteInfo";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** "November 12, 2026", the way the legal pages write their date, as UTC milliseconds; NaN for anything else. */
export function legalDateValue(label: string): number {
  const match = /^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/.exec(label);
  if (!match) return NaN;
  const month = MONTHS.indexOf(match[1] as (typeof MONTHS)[number]);
  const day = Number(match[2]);
  const year = Number(match[3]);
  if (month < 0) return NaN;
  const value = Date.UTC(year, month, day);
  // Date.UTC rolls "November 32" into December; refuse it instead.
  return new Date(value).getUTCDate() === day ? value : NaN;
}

/**
 * The Terms' and Privacy's "Last updated" with billing on. Those pages carry
 * the billing text and the rest of the page, so the date is the later of the
 * two. A date that cannot be read leaves the billing text's own date, so the
 * page still renders.
 */
export function billingOnLastUpdated(
  billing: string = BILLING_TERMS_LAST_UPDATED,
  legal: string = LEGAL_LAST_UPDATED,
): string {
  const billingValue = legalDateValue(billing);
  const legalValue = legalDateValue(legal);
  if (Number.isNaN(billingValue) || Number.isNaN(legalValue)) return billing;
  return legalValue > billingValue ? legal : billing;
}

/**
 * The privacy policy's own text date (F7, 2026-11-14: it now names every
 * number the app reads back, what clients send through links and what goes to
 * the AI provider). The Terms did not change, so they keep the shared date.
 * 2026-11-15 (R9-pages L3): it says how long the limits' post counts are kept.
 * 2026-11-15 (FF2 review): place search and Google Maps Platform are gone with the Location field.
 * 2026-11-16 (R36 pages note): a LinkedIn page name is read again regularly, not every day.
 * 2026-11-20 (R46 pages-a L7): TikTok names only video.publish, the scope the app asks for.
 * 2026-11-20 (R52 pages-a L6): section 1 lists the time zone the browser sends, for times in the app and emails.
 * 2026-12-03 (R73-T item 6): Pinterest's paragraph says when a board is made and when Pin numbers are read.
 * 2026-12-05 (R85-S): cookies and browser storage are disclosed (sections 1 and 6), and section 7
 * gives a person who connected through a business's link a route to deletion.
 * 2026-12-06 (R100-P): Pinterest's permissions include reading Pins, section 5 names ImprovMX
 * and Sentry, and IP addresses are said to be kept briefly as rate-limit counters.
 * 2026-12-06 (R118-S): post numbers are read daily for a post's first 7 days, then about weekly to 60 days.
 * 2026-12-06 (R124-K): section 2 says whom its promise is about, section 7 gives a person shown in a
 * file a route to removal, and section 9 covers photos of children.
 * 2026-12-16: Pinterest granted Standard access and test mode was switched off, so Pinterest's
 * paragraph no longer describes the test area and says the Pins' numbers are read.
 * 2026-12-18 (R19, released that day): section 2 says what weekly auto-fill sends to the AI provider each week and
 * why, and section 6 says a video's stills are stored with it and deleted with it. Section 2 also
 * counts auto-fill's posts among what we post, and section 5 names its choice of files; the
 * recent-captions clause names weekly auto-fill and the captions it already wrote in the same fill.
 * 2026-12-28: section 2 says what the AI is told about the business (its name, website and About
 * your business) and which of its own captions and replies show it the language; section 6 says
 * the Google listing's numbers are read when shown and not stored (the copies kept until then are
 * deleted). Section 2 also says what Read my website sends to the AI provider, what the pictures
 * weekly auto-fill makes send to it, and that the words on those pictures are kept. Section 1 says
 * which customers' first names Ask for a review keeps, for which location and for how long, that
 * the browser keeps the location it opens on, and that the week's new reviews are counted for the
 * Monday email.
 */
export const PRIVACY_LAST_UPDATED = "December 28, 2026";

/**
 * The Terms' own text date. 2026-12-03 (R73-T item 5): section 1 names Pinterest.
 * 2026-12-06 (R124-K): section 3 asks for the permission of the people shown, a parent's for a child.
 * 2026-12-18: section 3 says weekly auto-fill, once an owner turns it on, schedules posts too.
 */
export const TERMS_LAST_UPDATED = "December 18, 2026";

/**
 * The privacy policy's "Last updated": the latest of its own date, the shared
 * legal date and, with billing on, the billing text's date (the page carries
 * that text then). An unreadable date is skipped, so the page still renders one.
 */
export function privacyLastUpdated(
  billing: boolean,
  privacy: string = PRIVACY_LAST_UPDATED,
  legal: string = LEGAL_LAST_UPDATED,
  billingText: string = BILLING_TERMS_LAST_UPDATED,
): string {
  const candidates = billing ? [privacy, legal, billingText] : [privacy, legal];
  let latest = legal;
  let latestValue = legalDateValue(legal);
  for (const label of candidates) {
    const value = legalDateValue(label);
    if (Number.isNaN(value)) continue;
    if (Number.isNaN(latestValue) || value > latestValue) {
      latest = label;
      latestValue = value;
    }
  }
  return latest;
}

/** The Terms' "Last updated": the same rule as the privacy policy's, with the Terms' own date. */
export function termsLastUpdated(
  billing: boolean,
  terms: string = TERMS_LAST_UPDATED,
  legal: string = LEGAL_LAST_UPDATED,
  billingText: string = BILLING_TERMS_LAST_UPDATED,
): string {
  return privacyLastUpdated(billing, terms, legal, billingText);
}
