// Test-only: import it from '@spamkt/shared/testing/eventually' in test files, never from runtime
// code. Like fake-channel.ts it is exported only under the "@spamkt/source" condition and never
// built into dist/; eslint's spamkt/no-test-doubles keeps every @spamkt/shared/testing/* import out
// of runtime code.
import { vi } from 'vitest';

/**
 * How long `eventually` waits for a condition. Tests that wait on real IO (HTTP to a dev server,
 * Postgres, Valkey, fsync) answer well under a second when the machine is idle and take seconds
 * under load. vi.waitFor's 1 s default raced that (#202). This limit is generous but stays well
 * inside the test timeout of the slow projects (SLOW_TEST_MS in the root vitest.config.ts), so a
 * real failure still reports its own assertion, not a bare test timeout.
 */
export const EVENTUALLY_MS = 10_000;

/** vi.waitFor with the EVENTUALLY_MS limit: retries `check` until it stops throwing. */
export const eventually = <T>(check: () => T | Promise<T>): Promise<T> =>
  vi.waitFor(check, { timeout: EVENTUALLY_MS });
