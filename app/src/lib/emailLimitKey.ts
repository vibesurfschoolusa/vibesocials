import crypto from "node:crypto";

import { normalizeEmail } from "@/lib/email";

/**
 * R109-C item 5: a rate-limit row keyed by an email address kept the address
 * itself, after the account was deleted and for people who never had one. A
 * limit keyed by an address uses this instead: an HMAC-SHA256 of the
 * normalised address (trim + lowercase, as accounts are stored), so one
 * mailbox still maps to one row while no row holds an address, and the key
 * cannot be recomputed from a guessed address without the server secret.
 *
 * Its own module, not lib/rateLimit.ts: many tests replace that module with
 * only the limiter's functions, and every caller here must still get the key.
 * The key derived from NEXTAUTH_SECRET is used for nothing else.
 *
 * Without the secret (unit tests, CI's included, and a local copy) the hash is
 * keyed by the fixed label alone: the limits still work there and no row holds
 * an address. Production always has the secret, since sign-in cannot run
 * without it.
 */
export function emailLimitKey(email: string): string {
  return limitKeyHash(normalizeEmail(email));
}

/**
 * The same keyed hash of any value, as given (no normalising): for a stored
 * mark whose identity can carry an address, such as a held email's
 * (server/notifications/emailAllowance.ts).
 */
export function limitKeyHash(value: string): string {
  const secret = process.env.NEXTAUTH_SECRET ?? "";
  const key = crypto.createHmac("sha256", secret).update("vibesocials email rate-limit key v1").digest();
  return crypto.createHmac("sha256", key).update(value).digest("hex");
}
