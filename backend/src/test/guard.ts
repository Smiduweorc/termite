import { PasswordGuard, type PasswordGuardOptions } from "../lib/password-guard";

/**
 * A guard loose enough that no suite trips it by accident. Tests about throttling build
 * their own with the numbers they are testing.
 */
export function createTestGuard(overrides: Partial<PasswordGuardOptions> = {}): PasswordGuard {
	return new PasswordGuard({
		maxFailures: 1_000,
		windowMs: 60_000,
		maxConcurrentHashes: 64,
		...overrides,
	});
}
