/**
 * R118-P item 1: the rule for a person's name, the one sign-up applies
 * (api/auth/register): runs of spaces collapse, the ends are trimmed, empty
 * means no name, and at most 48 characters, because the personal workspace is
 * named "<name>'s workspace" and a workspace name may be 60. Settings, Account
 * saves by it (./route.ts) and its form shows the same limit.
 */

export const PERSON_NAME_MAX_LENGTH = 48;

/** Sign-up's own sentence for a longer name. */
export const PERSON_NAME_TOO_LONG = `Use a name of up to ${PERSON_NAME_MAX_LENGTH} characters, or leave it empty.`;

/** The name as it is stored: cleaned, null when empty. */
export function cleanPersonName(raw: string): string | null {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned === "" ? null : cleaned;
}
