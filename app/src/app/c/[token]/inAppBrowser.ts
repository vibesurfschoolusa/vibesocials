/**
 * R92-U safari L2: Google refuses to sign in inside an app's own browser
 * ("disallowed_useragent", Google's OAuth 2.0 policies), so a client who opens
 * /c from an Instagram or Facebook message can't connect YouTube or Google
 * Business Profile. These apps name themselves in the user agent.
 */
const IN_APP_BROWSERS: ReadonlyArray<readonly [name: string, pattern: RegExp]> = [
  // Before Facebook: Messenger's user agent carries Facebook's tokens too.
  ["Messenger", /MessengerForiOS|FBAN\/Messenger|Orca-Android/],
  ["Instagram", /\bInstagram\b/],
  ["Facebook", /FBAN|FBAV|FB_IAB/],
  ["TikTok", /musical_ly|BytedanceWebview|\btrill_/],
  ["LINE", /\bLine\//],
];

/** The app whose built-in browser sent `userAgent`, or null for a real browser. */
export function inAppBrowserName(userAgent: string | null): string | null {
  if (!userAgent) return null;
  return IN_APP_BROWSERS.find(([, pattern]) => pattern.test(userAgent))?.[0] ?? null;
}

export function inAppBrowserSentence(app: string): string {
  return `You opened this link inside ${app}. Google doesn't allow signing in here, so YouTube and Google Business Profile can't connect. Tap the ••• menu and choose Open in browser (Safari or Chrome), then connect.`;
}
