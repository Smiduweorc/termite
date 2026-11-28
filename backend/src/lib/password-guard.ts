import { AppError } from "./errors";

export interface PasswordGuardOptions {
	/**
	 * Failed logins one account may take inside a window before further attempts are
	 * refused without being checked. Counted per canonical email, known or not, so the
	 * refusal itself says nothing about whether the account exists.
	 */
	maxFailures: number;
	/**
	 * How long a window lasts, in milliseconds. It opens at the first failure and the
	 * count resets when it closes; a success clears it early.
	 */
	windowMs: number;
	/**
	 * argon2 hashes allowed in flight at once, across every caller. Each one holds about
	 * 19 MiB and a worker thread, so this is what bounds the memory and CPU an
	 * unauthenticated flood can take. Past it, a request is refused rather than queued:
	 * a queue only moves the unbounded part somewhere else.
	 */
	maxConcurrentHashes: number;
	/** Injected so tests drive time instead of sleeping. Defaults to `Date.now`. */
	now?: () => number;
}

/**
 * Accounts tracked at once. Each entry is a canonical email and two numbers, so this is a
 * few megabytes at most. When it fills, the oldest entry is dropped: the alternative,
 * refusing new keys, would let anyone who sprays random addresses lock everybody out.
 */
const MAX_TRACKED = 50_000;

interface Window {
	failures: number;
	openedAt: number;
}

/**
 * Throttling for the endpoints that take a password, in this process only.
 *
 * Two separate limits, because they stop two separate things:
 *
 * - Per account, a fixed window of failures. This is what stops online guessing against
 *   one person. A locked account is refused before any hash runs, so a lockout costs
 *   nothing to serve, and a correct password is refused too while it lasts (otherwise
 *   the lockout would only slow the guessing, not stop it).
 * - Across everything, a cap on concurrent argon2 hashes. Unknown emails hash too (see
 *   auth.service.ts), so without this cap anyone can use the login form to burn CPU and
 *   memory without an account.
 *
 * Neither is keyed on the client's address. Behind a reverse proxy the socket address
 * is the proxy's, and trusting X-Forwarded-For is a configuration problem this app does
 * not try to guess at. Per-address limits belong at the proxy; the README says so.
 *
 * The state lives in memory: two backend replicas means two separate counts, and a
 * restart clears them.
 */
export class PasswordGuard {
	readonly #maxFailures: number;
	readonly #windowMs: number;
	readonly #maxConcurrentHashes: number;
	readonly #now: () => number;
	readonly #windows = new Map<string, Window>();
	#hashing = 0;

	constructor(options: PasswordGuardOptions) {
		for (const key of ["maxFailures", "windowMs", "maxConcurrentHashes"] as const) {
			const value = options[key];

			if (!Number.isSafeInteger(value) || value < 1) {
				throw new TypeError(
					`PasswordGuard: ${key} must be a positive integer, got ${value}`,
				);
			}
		}

		this.#maxFailures = options.maxFailures;
		this.#windowMs = options.windowMs;
		this.#maxConcurrentHashes = options.maxConcurrentHashes;
		this.#now = options.now ?? Date.now;
	}

	/** Throws TOO_MANY_REQUESTS if this account has used up its failures for the window. */
	assertCanAttempt(key: string): void {
		const window = this.#current(key);

		if (window && window.failures >= this.#maxFailures) {
			throw new AppError("TOO_MANY_REQUESTS", "Too many attempts, try again later");
		}
	}

	recordFailure(key: string): void {
		const window = this.#current(key);

		if (window) {
			window.failures++;
			return;
		}

		if (this.#windows.size >= MAX_TRACKED) {
			const oldest = this.#windows.keys().next().value;

			if (oldest !== undefined) this.#windows.delete(oldest);
		}

		this.#windows.set(key, { failures: 1, openedAt: this.#now() });
	}

	recordSuccess(key: string): void {
		this.#windows.delete(key);
	}

	/**
	 * Runs `hash` if a slot is free, and throws TOO_MANY_REQUESTS if not. The slot is
	 * released however `hash` ends, and its own error comes back unchanged.
	 */
	async withHashSlot<T>(hash: () => Promise<T>): Promise<T> {
		if (this.#hashing >= this.#maxConcurrentHashes) {
			throw new AppError("TOO_MANY_REQUESTS", "Too many attempts, try again later");
		}

		this.#hashing++;

		try {
			return await hash();
		} finally {
			this.#hashing--;
		}
	}

	/** The window for `key` if it is still open, dropping it if it has closed. */
	#current(key: string): Window | undefined {
		const window = this.#windows.get(key);

		if (!window) return undefined;

		// The window covers [openedAt, openedAt + windowMs); at the closing instant it is gone.
		if (this.#now() - window.openedAt >= this.#windowMs) {
			this.#windows.delete(key);
			return undefined;
		}

		return window;
	}
}
