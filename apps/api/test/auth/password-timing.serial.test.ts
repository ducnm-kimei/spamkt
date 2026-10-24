// Container benchmark of the argon2id parameters (S1-07b; task S1-07: hashing within 300 ms in the
// dev container). Serial project: alone, after every other suite, so other workers do not skew it.
// Warm-up first, then sequential samples; reports min/median/p95/max of each path.
import { describe, expect, it } from 'vitest';
import { PasswordService } from '../../src/modules/auth/password.service.js';

const SAMPLES = 25;
const BUDGET_MS = 300;
/** Wrong password against a real hash vs. the dummy hash (unknown user): medians this close. */
const SPREAD_MS = 50;

async function sample(run: () => Promise<unknown>): Promise<number[]> {
  const times: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b);
}
const at = (sorted: number[], q: number) => sorted[Math.ceil(q * sorted.length) - 1]!;
const stats = (sorted: number[]) => ({
  min: Math.round(sorted[0]!),
  median: Math.round(at(sorted, 0.5)),
  p95: Math.round(at(sorted, 0.95)),
  max: Math.round(sorted.at(-1)!),
});

describe('argon2id timing in the container', () => {
  it(`hash and verify p95 stay within ${BUDGET_MS} ms; failure paths take the same time`, async () => {
    const passwords = new PasswordService();
    await passwords.onModuleInit();
    const stored = await passwords.hash('benchmark password');
    for (let i = 0; i < 3; i++) await passwords.verify(stored, 'warm-up');

    const hash = await sample(() => passwords.hash('benchmark password'));
    const correct = await sample(() => passwords.verify(stored, 'benchmark password'));
    const wrong = await sample(() => passwords.verify(stored, 'wrong password'));
    const unknown = await sample(() => passwords.verify(undefined, 'wrong password'));
    const report = { hash, correct, wrong, unknown };
    console.info(
      'argon2id ms',
      JSON.stringify(
        Object.fromEntries(Object.entries(report).map(([name, times]) => [name, stats(times)])),
      ),
    );

    for (const times of Object.values(report))
      expect(at(times, 0.95)).toBeLessThanOrEqual(BUDGET_MS);
    expect(Math.abs(at(wrong, 0.5) - at(unknown, 0.5))).toBeLessThanOrEqual(SPREAD_MS);
  }, 120_000);
});
