import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Double-submit CSRF, the stateless flavour.
 *
 * A cross-site page can make the browser *send* our cookies, but it cannot
 * *read* them - so a random value that must arrive twice, once as a cookie
 * and once as a header the page had to read the cookie to set, proves the
 * request came from our own origin. The server stores nothing and compares
 * the two copies, timing-safe.
 *
 * The token is minted alongside each session (see auth router) and lives in
 * the one deliberately non-httpOnly cookie, CSRF_COOKIE. SameSite is the
 * first line of defence; this is the second, for the browsers SameSite does
 * not cover.
 *
 * What it does not cover on its own is an attacker who can *write* our
 * cookies: a sibling subdomain can set a cookie for the parent domain, and an
 * unsigned double-submit pair is satisfied by any value the attacker both set
 * and echoes. Two things close that, in the default deployment: the cookie is
 * `__Host-csrf_token`, which no other host can set (lib/cookies.ts), and a
 * second cookie of the same name is refused rather than guessed between
 * (trpc/context.ts). With COOKIE_DOMAIN set, the prefix is impossible and
 * every subdomain of that domain can read and write the token: those hosts
 * are trusted, and env.ts says so where the setting lives.
 */
export function generateCsrfToken(): string {
	return randomBytes(32).toString("base64url");
}

export function csrfTokensMatch(cookie: string | undefined, header: string | undefined): boolean {
	if (!cookie || !header) return false;

	const a = Buffer.from(cookie);
	const b = Buffer.from(header);

	// Length leaks are fine - the length is not the secret.
	if (a.length !== b.length) return false;

	return timingSafeEqual(a, b);
}
