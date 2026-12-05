import type { NextAuthOptions } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { getServerSession } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import bcrypt from "bcryptjs";

import { prisma } from "./db";
import { normalizeEmail } from "./email";
import { findOrCreateGoogleSsoUser, googleSsoConfig } from "./googleSso";
import { logger } from "./logger";
import { LOGIN_EMAIL_IP_LIMIT, loginEmailIpUserId, loginEmailUserId } from "./loginLimit";
import { GOOGLE_ADDRESS_HELD_ERROR, GOOGLE_PASSWORD_ACCOUNT_ERROR } from "./loginOAuthError";
import { checkRateLimit, peekRateLimit } from "./rateLimit";
import { SIGN_IN_UNCHECKED, signInLimitedCode } from "./signInErrorCodes";

// Login throttles (all fail-closed). Keyed per (email, IP) rather than per
// email so one IP guessing at a victim's address exhausts only ITS bucket —
// the victim, from their own IP, can still sign in. The per-IP limit caps
// spraying many addresses from one host, and the per-email hourly backstop
// caps a distributed attack on one account (one IP alone can reach at most
// 40/hour against it: 10 per 15-minute bucket). The per-(email, IP) limit
// lives in loginLimit.ts, because a password reset empties it.
const LOGIN_IP_LIMIT = {
  route: "auth/login-ip",
  limit: 30,
  windowMs: 15 * 60 * 1000,
} as const;
const LOGIN_EMAIL_LIMIT = {
  route: "auth/login-email",
  limit: 100,
  windowMs: 60 * 60 * 1000,
} as const;

// Evaluated once at module load (authOptions is a module-level const anyway);
// env vars are fixed for a deployment's lifetime.
const googleSso = googleSsoConfig();

type AuthorizeRequest =
  | { headers?: Headers | Record<string, string | string[] | undefined> }
  | undefined;

function clientIpFromAuthReq(req: AuthorizeRequest): string {
  if (!req?.headers) return "unknown";
  const headers = req.headers;
  const raw =
    typeof (headers as Headers).get === "function"
      ? (headers as Headers).get("x-forwarded-for")
      : (headers as Record<string, string | string[] | undefined>)["x-forwarded-for"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return (value ?? "unknown").split(",")[0].trim() || "unknown";
}

/**
 * A fixed bcrypt hash (cost 10, same as register/reset) of a random string
 * nobody knows. Compared against when the email has no account or the account
 * has no password, so every login attempt pays one bcrypt.compare and the
 * response time doesn't reveal which emails are registered.
 */
export const LOGIN_DUMMY_PASSWORD_HASH =
  "$2b$10$q6MrNNSuZd96xoBcyDM4fOwEYlaaK9ofCxe.2kWdoXNQQJ1jGtipW";

/**
 * R32 lead review: the wait Log in states is the longest among the limits the
 * person is over, so a 15-minute bucket that tripped first can't hide the
 * hourly one. The others are only read (peekRateLimit), never counted, so an
 * attacker's tries past their own bucket still stay out of the backstop.
 * undefined (no number) when any wait is unknown or a read fails.
 */
async function longestLoginWait(
  trippedWait: number | undefined,
  others: { userId: string; route: string; limit: number; windowMs: number }[],
): Promise<number | undefined> {
  if (trippedWait === undefined) return undefined;
  let longest = trippedWait;
  try {
    for (const other of others) {
      const peek = await peekRateLimit(other);
      if (!peek.blocked) continue;
      if (peek.retryAfterSeconds === undefined) return undefined;
      longest = Math.max(longest, peek.retryAfterSeconds);
    }
  } catch (error) {
    logger.warn("[auth] couldn't read the other sign-in limits for the wait", { error });
    return undefined;
  }
  return longest;
}

/** The Credentials provider's `authorize` (exported for tests). */
export async function authorizeCredentials(
  credentials: Record<"email" | "password", string> | undefined,
  req: AuthorizeRequest,
) {
  if (!credentials?.email || !credentials?.password) {
    return null;
  }

  const email = normalizeEmail(credentials.email);
  const ip = clientIpFromAuthReq(req);

  // Fail-closed throttles: online password guessing + cost amplification.
  // Checked in order and short-circuited, so attempts an IP makes after its
  // own buckets are exhausted never count toward the per-email backstop.
  // R32 new-customer L1: an exhausted limit throws its own code, so Log in
  // says so instead of "Invalid email or password." No oracle: every bucket
  // counts every try for any address, account or not. The code carries the
  // limiter's own wait (the hourly backstop's is not 15 minutes). A store
  // that can't answer is "couldn't check", not a used-up limit.
  const limits = [
    { userId: loginEmailIpUserId(email, ip), ...LOGIN_EMAIL_IP_LIMIT },
    { userId: `ip:${ip}`, ...LOGIN_IP_LIMIT },
    { userId: loginEmailUserId(email), ...LOGIN_EMAIL_LIMIT },
  ];
  for (const limit of limits) {
    const result = await checkRateLimit({ ...limit, failClosed: true });
    if (!result.allowed) {
      if (result.unavailable) throw new Error(SIGN_IN_UNCHECKED);
      throw new Error(signInLimitedCode(await longestLoginWait(result.retryAfterSeconds, limits.filter((other) => other !== limit))));
    }
  }

  // R32 new-customer L1: next-auth sends a thrown Error's message to the
  // browser (?error=), so a database failure becomes the fixed code here.
  let user: Awaited<ReturnType<typeof prisma.user.findUnique>>;
  let isValid: boolean;
  try {
    user = await prisma.user.findUnique({
      where: { email },
    });

    // Always exactly one bcrypt.compare — see LOGIN_DUMMY_PASSWORD_HASH.
    isValid = await bcrypt.compare(
      credentials.password,
      user?.passwordHash || LOGIN_DUMMY_PASSWORD_HASH,
    );
  } catch (error) {
    logger.error("[auth] password sign-in could not be checked", { error });
    throw new Error(SIGN_IN_UNCHECKED);
  }
  if (!user || !user.passwordHash || !isValid) {
    return null;
  }

  return {
    id: user.id,
    email: user.email,
    name: user.name ?? undefined,
    // Carried into the JWT so getCurrentUser / jwt re-check can reject
    // sessions issued before a password reset (sessionVersion bump).
    sessionVersion: user.sessionVersion,
  };
}

/**
 * Sign-in branch of the jwt callback: mints the token claims from the user
 * object NextAuth hands over (id + sessionVersion). Shared by `authOptions`
 * and `serverSessionAuthOptions` so the token shape cannot drift between them.
 */
function stampSignInClaims(token: JWT, user: unknown): JWT {
  token.id = (user as { id: string }).id;
  token.sessionVersion = (user as { sessionVersion?: number }).sessionVersion ?? 0;
  return token;
}

export const authOptions: NextAuthOptions = {
  session: {
    strategy: "jwt",
    // Bound stolen-session lifetime; password reset also bumps sessionVersion
    // so outstanding JWTs are rejected by getCurrentUser / jwt re-check before maxAge.
    maxAge: 30 * 24 * 60 * 60,
  },
  providers: [
    CredentialsProvider({
      name: "Credentials",
      credentials: {
        email: { label: "Email", type: "text" },
        password: { label: "Password", type: "password" },
      },
      authorize: (credentials, req) => authorizeCredentials(credentials, req),
    }),
    // Env-gated (like RESEND_API_KEY): registered only when the owner has
    // configured a Google OAuth client — see lib/googleSso.ts. With it absent
    // (the default today) /api/auth/providers reports credentials only and the
    // login/register pages render no Google button.
    ...(googleSso
      ? [
          GoogleProvider({
            clientId: googleSso.clientId,
            clientSecret: googleSso.clientSecret,
          }),
        ]
      : []),
  ],
  pages: {
    signIn: "/login",
    // Also route NextAuth's error redirects to /login: a refused signIn
    // callback raises AccessDenied, which v4 does NOT forward to pages.signIn
    // (only OAuthSignin/OAuthCallback/... are) — without this, a refused
    // Google sign-in lands on the unbranded /api/auth/error page. The login
    // page maps ?error= codes to copy (lib/loginOAuthError.ts).
    error: "/login",
  },
  callbacks: {
    // Google sign-ins resolve to OUR User row (created on first sign-in) or
    // are refused — see lib/googleSso.ts for the verified-email linking
    // rules. A refusal to link into a password account redirects to the
    // login page's specific copy (a signIn callback may return a URL); any
    // other refusal returns false (AccessDenied → generic copy).
    // On success the resolved row's id/sessionVersion are
    // stamped ONTO `user`: NextAuth v4 hands this same object to the jwt
    // callback below, so the one generic `if (user)` branch mints the token
    // from OUR prisma id (raw OAuth `user.id` is Google's subject, and the
    // sessionVersion-revocation design depends on token.id being a prisma
    // User id). Single resolution, no second lookup, no divergence.
    // Credentials sign-ins pass straight through (authorize() did the work).
    async signIn({ user, account, profile }) {
      if (account?.provider !== "google") return true;
      const oidc = profile as
        | { email?: string; name?: string; email_verified?: boolean }
        | undefined;
      const result = await findOrCreateGoogleSsoUser({
        email: oidc?.email,
        name: oidc?.name,
        emailVerified: oidc?.email_verified,
      });
      if (!result.ok) {
        if (result.reason === "password_account") return `/login?error=${GOOGLE_PASSWORD_ACCOUNT_ERROR}`;
        if (result.reason === "address_held") return `/login?error=${GOOGLE_ADDRESS_HELD_ERROR}`;
        return false;
      }
      const mutable = user as { id?: string; sessionVersion?: number };
      mutable.id = result.user.id;
      mutable.sessionVersion = result.user.sessionVersion;
      return true;
    },
    async jwt({ token, user }) {
      if (user) {
        return stampSignInClaims(token, user);
      }

      // Re-check sessionVersion on every JWT access through the NextAuth route
      // handler (/api/auth/session, i.e. client useSession / getSession).
      // Password reset increments the DB value; returning null clears the cookie
      // so client useSession flips to unauthenticated (not only API 401s).
      // Server-side reads via getCurrentUser use serverSessionAuthOptions
      // below, which skips this lookup (it enforces sessionVersion itself).
      if (typeof token.id === "string") {
        try {
          const dbUser = await prisma.user.findUnique({
            where: { id: token.id },
            select: { sessionVersion: true },
          });
          const claimed =
            typeof token.sessionVersion === "number" ? token.sessionVersion : 0;
          if (!dbUser || dbUser.sessionVersion !== claimed) {
            return null as unknown as typeof token;
          }
        } catch {
          // DB blip: keep the token; getCurrentUser still enforces on API/page paths.
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (!token?.id) {
        // Cleared JWT / invalid sessionVersion. Expire immediately so the
        // client SessionProvider treats this as unauthenticated (a bare
        // `user: undefined` with a future `expires` can still look signed-in).
        return {
          ...session,
          user: undefined as unknown as typeof session.user,
          expires: new Date(0).toISOString(),
        };
      }
      if (session.user) {
        (session.user as { id?: string; sessionVersion?: number }).id =
          token.id as string;
        (session.user as { id?: string; sessionVersion?: number }).sessionVersion =
          typeof token.sessionVersion === "number" ? token.sessionVersion : 0;
      }
      return session;
    },
  },
};

/**
 * `authOptions` for server-side session reads (`getCurrentUser`): identical
 * in every respect — secret, session strategy/maxAge, cookies, pages,
 * providers, signIn/session callbacks, and the sign-in branch of `jwt` that
 * stamps `id` + `sessionVersion` — except that the `jwt` callback does NOT
 * query the DB on a token read.
 *
 * 2026-11-01 scale audit (W3): `authOptions.callbacks.jwt` looked up
 * `User.sessionVersion` on every token read, and `getCurrentUser` then loaded
 * the full user row anyway — two sequential user queries per authenticated
 * request. Dropping the first is safe because `getCurrentUser` compares the
 * session's `sessionVersion` against the row it loads and returns null on a
 * mismatch, so a password reset elsewhere still revokes API access on the very
 * next request. The NextAuth route handler keeps `authOptions`, so
 * /api/auth/session (client useSession) still clears a revoked cookie.
 *
 * Use ONLY where the caller enforces sessionVersion itself (getCurrentUser).
 */
export const serverSessionAuthOptions: NextAuthOptions = {
  ...authOptions,
  callbacks: {
    ...authOptions.callbacks,
    async jwt({ token, user }) {
      if (user) {
        return stampSignInClaims(token, user);
      }
      return token;
    },
  },
};

export async function getCurrentUser() {
  const session = await getServerSession(serverSessionAuthOptions);
  if (!session?.user || !(session.user as { id?: string }).id) {
    return null;
  }

  const userId = (session.user as { id?: string }).id as string;
  const sessionVersion =
    (session.user as { sessionVersion?: number }).sessionVersion ?? 0;

  const user = await prisma.user.findUnique({
    where: { id: userId },
  });

  if (!user) {
    return null;
  }

  // Password reset (and any future force-logout) increments sessionVersion.
  // JWTs issued before the bump still pass NextAuth's signature check but
  // fail here, so getServerSession alone is not enough — every API/page path
  // that uses getCurrentUser / getWorkspaceContext is covered. This is also why
  // serverSessionAuthOptions can skip the jwt callback's own DB check
  // (2026-11-01 scale audit, W3): this comparison is the enforcement.
  if (user.sessionVersion !== sessionVersion) {
    return null;
  }

  return user;
}
