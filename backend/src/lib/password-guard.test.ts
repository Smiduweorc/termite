import { describe, expect, it } from "vitest";
import { AppError } from "./errors";
import { PasswordGuard, type PasswordGuardOptions } from "./password-guard";

function clock(start = 1_000_000) {
	let t = start;

	return {
		now: () => t,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

function build(overrides: Partial<PasswordGuardOptions> = {}) {
	const time = clock();
	const guard = new PasswordGuard({
		maxFailures: 3,
		windowMs: 60_000,
		maxConcurrentHashes: 2,
		now: time.now,
		...overrides,
	});

	return { guard, time };
}

/** A promise that settles only when the test says so. */
function gate() {
	let open!: () => void;
	let fail!: (error: unknown) => void;
	const promise = new Promise<void>((resolve, reject) => {
		open = resolve;
		fail = reject;
	});

	return { promise, open, fail };
}

function failTimes(guard: PasswordGuard, key: string, n: number) {
	for (let i = 0; i < n; i++) guard.recordFailure(key);
}

const throttled = { code: "TOO_MANY_REQUESTS", message: "Too many attempts, try again later" };

describe("PasswordGuard", () => {
	describe("options", () => {
		for (const key of ["maxFailures", "windowMs", "maxConcurrentHashes"] as const) {
			for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
				it(`refuses ${key} = ${bad}`, () => {
					expect(() => build({ [key]: bad })).toThrow(
						`PasswordGuard: ${key} must be a positive integer, got ${bad}`,
					);
				});
			}

			it(`accepts ${key} = 1`, () => {
				expect(() => build({ [key]: 1 })).not.toThrow();
			});
		}

		it("uses the real clock when none is given", () => {
			const guard = new PasswordGuard({
				maxFailures: 1,
				windowMs: 60_000,
				maxConcurrentHashes: 1,
			});

			guard.recordFailure("a");

			// Locked now, by Date.now: a clock stuck at 0 would read the window as long closed.
			expect(() => guard.assertCanAttempt("a")).toThrow(AppError);
		});
	});

	describe("failures per account", () => {
		it("lets an account with no failures through", () => {
			const { guard } = build();

			expect(() => guard.assertCanAttempt("a")).not.toThrow();
		});

		it("allows one failure under the limit and refuses at the limit", () => {
			const { guard } = build();

			failTimes(guard, "a", 2);
			expect(() => guard.assertCanAttempt("a")).not.toThrow();

			guard.recordFailure("a");
			expect(() => guard.assertCanAttempt("a")).toThrow(expect.objectContaining(throttled));
		});

		it("keeps counting failures past the limit without reopening", () => {
			const { guard } = build();

			failTimes(guard, "a", 10);

			expect(() => guard.assertCanAttempt("a")).toThrow(expect.objectContaining(throttled));
		});

		it("counts each account on its own", () => {
			const { guard } = build();

			failTimes(guard, "a", 3);

			expect(() => guard.assertCanAttempt("b")).not.toThrow();
		});

		it("stays locked until the last millisecond of the window and opens at its end", () => {
			const { guard, time } = build();

			failTimes(guard, "a", 3);

			time.advance(59_999);
			expect(() => guard.assertCanAttempt("a")).toThrow(expect.objectContaining(throttled));

			time.advance(1);
			expect(() => guard.assertCanAttempt("a")).not.toThrow();
		});

		it("dates the window from the first failure, not the latest", () => {
			const { guard, time } = build();

			guard.recordFailure("a");
			time.advance(59_000);
			failTimes(guard, "a", 2);
			time.advance(1_000);

			expect(() => guard.assertCanAttempt("a")).not.toThrow();
		});

		it("starts a fresh count after a window closes", () => {
			const { guard, time } = build();

			failTimes(guard, "a", 2);
			time.advance(60_000);
			failTimes(guard, "a", 2);

			expect(() => guard.assertCanAttempt("a")).not.toThrow();
		});

		it("treats a clock that goes backwards as still inside the window", () => {
			const { guard, time } = build();

			failTimes(guard, "a", 3);
			time.advance(-5_000);

			expect(() => guard.assertCanAttempt("a")).toThrow(expect.objectContaining(throttled));
		});

		it("clears the count on a success", () => {
			const { guard } = build();

			failTimes(guard, "a", 2);
			guard.recordSuccess("a");
			failTimes(guard, "a", 2);

			expect(() => guard.assertCanAttempt("a")).not.toThrow();
		});

		it("drops the oldest account once 50,000 are tracked, rather than refusing new ones", () => {
			const { guard } = build({ maxFailures: 1 });

			for (let i = 0; i < 50_000; i++) guard.recordFailure(`k${i}`);
			expect(() => guard.assertCanAttempt("k0")).toThrow(expect.objectContaining(throttled));

			guard.recordFailure("newcomer");

			expect(() => guard.assertCanAttempt("newcomer")).toThrow(
				expect.objectContaining(throttled),
			);
			expect(() => guard.assertCanAttempt("k0")).not.toThrow();
			expect(() => guard.assertCanAttempt("k1")).toThrow(expect.objectContaining(throttled));
		});
	});

	describe("hash slots", () => {
		it("returns what the hash returns", async () => {
			const { guard } = build();

			await expect(guard.withHashSlot(async () => "digest")).resolves.toBe("digest");
		});

		it("refuses a hash once every slot is busy, without running it", async () => {
			const { guard } = build();
			const a = gate();
			const b = gate();
			let ran = false;

			const first = guard.withHashSlot(() => a.promise);
			const second = guard.withHashSlot(() => b.promise);

			await expect(
				guard.withHashSlot(async () => {
					ran = true;
				}),
			).rejects.toMatchObject(throttled);
			expect(ran).toBe(false);

			a.open();
			b.open();
			await Promise.all([first, second]);
		});

		it("frees the slot when the hash resolves", async () => {
			const { guard } = build({ maxConcurrentHashes: 1 });
			const a = gate();

			const first = guard.withHashSlot(() => a.promise);
			a.open();
			await first;

			await expect(guard.withHashSlot(async () => "next")).resolves.toBe("next");
		});

		it("frees the slot when the hash throws, and rethrows the hash's own error", async () => {
			const { guard } = build({ maxConcurrentHashes: 1 });
			const a = gate();
			const own = new Error("argon2 exploded");

			const first = guard.withHashSlot(() => a.promise);
			a.fail(own);
			await expect(first).rejects.toBe(own);

			await expect(guard.withHashSlot(async () => "next")).resolves.toBe("next");
		});

		it("does not count a refused hash against the slots", async () => {
			const { guard } = build({ maxConcurrentHashes: 1 });
			const a = gate();

			const first = guard.withHashSlot(() => a.promise);
			await expect(guard.withHashSlot(async () => 1)).rejects.toMatchObject(throttled);
			await expect(guard.withHashSlot(async () => 1)).rejects.toMatchObject(throttled);
			a.open();
			await first;

			await expect(guard.withHashSlot(async () => 1)).resolves.toBe(1);
		});
	});
});
