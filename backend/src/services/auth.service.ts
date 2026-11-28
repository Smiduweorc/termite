import { type } from "arktype";
import { and, eq, gt, isNull } from "drizzle-orm";
import { env } from "../config/env";
import type { Database } from "../db";
import { type PublicUser, refreshTokens, toPublicUser, users } from "../db/schema";
import { type Actor, requireActor } from "../lib/actor";
import { canonicalEmail } from "../lib/email";
import { AppError, parseInput } from "../lib/errors";
import { signAccessToken } from "../lib/jwt";
import type { Logger } from "../lib/logger";
import { hashPassword, verifyPassword } from "../lib/password";
import type { PasswordGuard } from "../lib/password-guard";
import { generateRefreshToken, hashRefreshToken } from "../lib/tokens";

/**
 * There is no register input, and no register procedure.
 *
 * Accounts are created by a maintainer and picked up through an emailed invite - see
 * services/account.service.ts. Nothing on the public board needs an account, so
 * self-service signup would only ever have produced accounts nobody asked for.
 */
export const LoginInput = type({
	email: "string.email",
	password: "1 <= string <= 128",
});

export interface Session {
	user: PublicUser;
	accessToken: string;
	/** Opaque. The HTTP layer puts this in an httpOnly cookie; gRPC hands it back raw. */
	refreshToken: string;
}

/**
 * Issues an access token and records a fresh refresh token.
 *
 * Takes anything that can insert - the database itself, or a transaction - so `refresh`
 * can revoke the old token and mint the new one as a single atomic step.
 */
async function issueSession(tx: Pick<Database, "insert">, user: PublicUser): Promise<Session> {
	const accessToken = await signAccessToken({
		sub: user.id,
		email: user.email,
		role: user.role,
	});

	const refreshToken = generateRefreshToken();
	const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

	await tx.insert(refreshTokens).values({
		userId: user.id,
		tokenHash: hashRefreshToken(refreshToken),
		expiresAt,
	});

	return { user, accessToken, refreshToken };
}

/**
 * Checks a password, behind the guard in lib/password-guard.ts: an account that has used
 * up its failures is refused before anything is hashed, and no more than a fixed number
 * of hashes run at once whoever is asking.
 */
export async function login(
	db: Database,
	log: Logger,
	guard: PasswordGuard,
	input: unknown,
): Promise<Session> {
	const { email, password } = parseInput(LoginInput, input);

	// Looked up by mailbox, not by spelling: whichever form of their address someone
	// remembers typing, it finds the one account. See lib/email.ts. The throttle is keyed
	// on the same form, so respelling an address does not buy fresh attempts.
	const key = canonicalEmail(email);

	try {
		guard.assertCanAttempt(key);
	} catch (error) {
		log.info({ event: "auth.login.throttled" }, "login throttled");

		throw error;
	}

	const user = await db.query.users.findFirst({
		where: eq(users.emailCanonical, key),
	});

	// One message for "no such user" and "wrong password", on purpose: a different answer
	// for each would let anyone test which emails have accounts.
	const invalid = new AppError("UNAUTHORIZED", "Invalid email or password");

	if (!user) {
		// Spend the time a real comparison costs, so the response time does not answer the
		// question the error message refuses to. This is only affordable because the hash
		// runs off-thread - with bcryptjs it would have been a free DoS lever.
		await guard.withHashSlot(() => hashPassword(password));
		guard.recordFailure(key);

		log.info({ event: "auth.login.failed", reason: "unknown_email" }, "login rejected");

		throw invalid;
	}

	if (!(await guard.withHashSlot(() => verifyPassword(password, user.passwordHash)))) {
		guard.recordFailure(key);

		log.info(
			{ event: "auth.login.failed", reason: "bad_password", userId: user.id },
			"login rejected",
		);

		throw invalid;
	}

	guard.recordSuccess(key);

	log.info({ event: "auth.login", userId: user.id, role: user.role }, "login ok");

	return issueSession(db, toPublicUser(user));
}

/**
 * Trades a refresh token for a new session and rotates it: the old token is revoked in
 * the same breath, and in the same transaction - a crash between the two would otherwise
 * either strand the user with a dead token or leave the old one alive.
 *
 * The token is claimed with one conditional UPDATE, not a read followed by a write. Two
 * refreshes with the same token that arrive together would both pass a "still live?"
 * read and both mint a session. Here Postgres decides: the second UPDATE waits on the
 * first one's row lock, re-checks `revoked_at IS NULL` once it commits, matches
 * nothing, and is rejected. That holds whether the second use is concurrent or
 * later, so a stolen token gets one use at most. Whoever refreshes second is
 * rejected, which is the signal you would build reuse detection on (revoke the whole
 * family, force a re-login) if you need it.
 */
export async function refresh(
	db: Database,
	log: Logger,
	token: string | undefined,
): Promise<Session> {
	if (!token) {
		throw new AppError("UNAUTHORIZED", "No refresh token");
	}

	const tokenHash = hashRefreshToken(token);

	return db.transaction(async (tx) => {
		const now = new Date();
		const [claimed] = await tx
			.update(refreshTokens)
			.set({ revokedAt: now })
			.where(
				and(
					eq(refreshTokens.tokenHash, tokenHash),
					isNull(refreshTokens.revokedAt),
					gt(refreshTokens.expiresAt, now),
				),
			)
			.returning({ userId: refreshTokens.userId });

		if (!claimed) {
			log.info({ event: "auth.refresh.rejected" }, "refresh rejected");

			throw new AppError("UNAUTHORIZED", "Invalid or expired refresh token");
		}

		const user = await tx.query.users.findFirst({ where: eq(users.id, claimed.userId) });

		if (!user) {
			throw new AppError("UNAUTHORIZED", "Invalid or expired refresh token");
		}

		log.info({ event: "auth.refresh", userId: user.id }, "session refreshed");

		return issueSession(tx, toPublicUser(user));
	});
}

/** Revokes the one token. Logging out of this browser does not sign you out everywhere. */
export async function logout(
	db: Database,
	log: Logger,
	token: string | undefined,
): Promise<{ ok: true }> {
	if (token) {
		await db
			.update(refreshTokens)
			.set({ revokedAt: new Date() })
			.where(
				and(
					eq(refreshTokens.tokenHash, hashRefreshToken(token)),
					isNull(refreshTokens.revokedAt),
				),
			);

		log.info({ event: "auth.logout" }, "logged out");
	}

	return { ok: true };
}

/** Kills every session for a user. This is what "sign out everywhere" needs. */
export async function revokeAllSessions(db: Database, userId: string): Promise<void> {
	await db
		.update(refreshTokens)
		.set({ revokedAt: new Date() })
		.where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

export async function me(db: Database, actor: Actor | null): Promise<PublicUser> {
	const current = requireActor(actor);

	const user = await db.query.users.findFirst({ where: eq(users.id, current.id) });

	if (!user) {
		// The token is signed and unexpired, but the account is gone.
		throw new AppError("UNAUTHORIZED", "Account no longer exists");
	}

	return toPublicUser(user);
}
