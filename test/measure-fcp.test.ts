// Pure parts of the customer-app FCP probe (S10-05g); the browser run itself needs the Docker stack.
import { describe, expect, it } from 'vitest';

interface Probe {
  PROFILE: Record<string, unknown>;
  parseArgs(argv: string[]): { path: string; runs: number; maxFcpMs: number; host: string };
  median(values: number[]): number | undefined;
  verdict(input: { fcps: (number | null)[]; max: number }): {
    ok: boolean;
    medianFcpMs: number | undefined;
  };
}
// A plain .mjs script (no declarations at the root): load it by URL and type the pure surface here.
const { PROFILE, median, parseArgs, verdict } = (await import(
  new URL('../scripts/ui-shots/measure-fcp.mjs', import.meta.url).href
)) as Probe;

describe('parseArgs', () => {
  it('defaults to five runs of /khach/ on the demo tenant with a 2 s budget', () => {
    expect(parseArgs([])).toEqual({
      path: '/khach/',
      runs: 5,
      maxFcpMs: 2000,
      host: 'demo.spa.localhost',
    });
  });
  it('reads every flag', () => {
    expect(
      parseArgs([
        '--path',
        '/khach/co-so',
        '--runs',
        '3',
        '--max-fcp-ms',
        '1500',
        '--host',
        'a.spa.localhost',
      ]),
    ).toEqual({ path: '/khach/co-so', runs: 3, maxFcpMs: 1500, host: 'a.spa.localhost' });
  });
  it.each([
    [['--runs', '0']],
    [['--runs', 'x']],
    [['--runs', '21']],
    [['--runs']],
    [['--max-fcp-ms', '-1']],
    [['--path', 'khach']],
    [['--host', 'a b']],
    [['--unknown']],
  ])('rejects %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });
});

describe('median', () => {
  it('takes the middle value or the mean of the two middle values', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
  it('is undefined for no samples', () => {
    expect(median([])).toBeUndefined();
  });
});

describe('verdict', () => {
  it('passes when the median FCP is under the budget', () => {
    expect(verdict({ fcps: [1999, 2100, 1500], max: 2000 })).toEqual({
      ok: true,
      medianFcpMs: 1999,
    });
  });
  it('fails at the budget, with no samples or with a missing sample', () => {
    expect(verdict({ fcps: [2000, 2000, 1], max: 2000 })).toEqual({
      ok: false,
      medianFcpMs: 2000,
    });
    expect(verdict({ fcps: [], max: 2000 }).ok).toBe(false);
    expect(verdict({ fcps: [1000, null, 900], max: 2000 }).ok).toBe(false);
    expect(verdict({ fcps: [1000, Number.NaN, 900], max: 2000 }).ok).toBe(false);
  });
});

it('emulates a slow 4G phone', () => {
  expect(PROFILE).toEqual({
    rttMs: 150,
    downKbps: 1600,
    upKbps: 750,
    cpuSlowdown: 4,
    viewport: '390x844',
  });
});
