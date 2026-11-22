// Test-only probe: counts the SQL statements matching a pattern while fn runs.
import pg from 'pg';
import { vi } from 'vitest';

export async function countStatements(pattern: RegExp, fn: () => Promise<void>): Promise<number> {
  const original = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, 'query');
  let seen = 0;
  spy.mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const first = args[0];
    const text = typeof first === 'string' ? first : ((first as { text?: string })?.text ?? '');
    if (pattern.test(text)) seen++;
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as never);
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return seen;
}
