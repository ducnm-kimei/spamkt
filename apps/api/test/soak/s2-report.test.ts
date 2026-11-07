// S2-19f: s2-report.mjs turns the S2-19 ledgers (fake ones here) into markdown tables: the HTTP
// matrix (routes, actors, cases by expected status), realtime (events x actors x conversations,
// received / not), one soak row per soak file, latency by level. It prints no fixture key or id,
// and fails (exit 1, every table still printed) when one of the four groups has no data.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('./s2-report.mjs', import.meta.url));
const ID = '0190f0e1-aaaa-7bbb-8ccc-0123456789ab'; // must never be printed
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dirWith(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 's2-report-'));
  dirs.push(dir);
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(join(dir, name), JSON.stringify(data));
  }
  return dir;
}
const run = (dir: string) => {
  const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const chat = [
  { route: 'GET /conversations/:id', who: 'owner', conv: ID, expected: '200', actual: '200' },
  {
    route: 'GET /conversations/:id',
    who: 'saleQ1',
    conv: 'q1-other',
    expected: '404 NOT_FOUND',
    actual: '404 NOT_FOUND',
  },
  {
    route: 'GET /conversations/:id',
    who: 'ktv',
    conv: 'q1-queue',
    expected: '404 NOT_FOUND',
    actual: '200',
  },
  {
    route: 'POST /conversations/:id/done',
    who: 'noChat',
    conv: '*',
    expected: '403 PERMISSION_DENIED',
    actual: '403 PERMISSION_DENIED',
  },
  {
    route: 'GET /conversations',
    who: 'owner',
    conv: '*',
    expected: 'q1-mine-a,q1-queue',
    actual: 'q1-mine-a,q1-queue',
  },
];
const realtime = [
  { event: 'message.received', who: 'owner', conv: 'q1-queue', expected: 1, actual: 1 },
  { event: 'message.received', who: 'ktv', conv: 'q1-queue', expected: 0, actual: 0 },
  { event: 'message.received', who: 'ktv', conv: ID, expected: 0, actual: 1 },
  { event: 'conversation.updated', who: 'owner', conv: 'q1-queue', expected: 1, actual: 1 },
];
const soak = {
  messages: 1000,
  injected: 2210,
  duplicates: 1210,
  kills: 2,
  outages: 1,
  rows: 1000,
  pending: 0,
  dead: 0,
  ms: 61234,
  appendRetries: 3,
};
const gateway = {
  messages: 1000,
  forks: 3,
  kills: 1,
  outages: 1,
  streamEvents: 1180,
  rows: 1000,
  pending: 0,
  dead: 0,
  ms: 45000,
};
const latency = [
  { level: 1, n: 200, samples: 200, p50: 41.2, p95: 88.4, max: 120.1, permissionLoadsPerEvent: 2 },
  {
    level: 20,
    n: 200,
    samples: 4000,
    p50: 140.5,
    p95: 610.9,
    max: 900,
    permissionLoadsPerEvent: 21,
  },
];
const all = {
  'chat-matrix.json': chat,
  'realtime-matrix.json': realtime,
  'ingest-soak.json': soak,
  'gateway-soak.json': gateway,
  'latency.json': latency,
};

describe('s2-report.mjs', () => {
  it('prints the four groups of tables from the ledgers, with no id or fixture key', () => {
    const { code, out } = run(dirWith(all));
    expect(code).toBe(0);
    for (const heading of [
      '## HTTP matrix',
      '## Realtime recipients',
      '## No-loss soaks',
      '## Latency',
    ])
      expect(out).toContain(heading);
    // HTTP: per route, its cases, actors, counts by expected status (2xx, 403, 404, other), mismatches.
    expect(out).toMatch(/\| GET \/conversations\/:id \| 3 \| 3 \| 1 \| 0 \| 2 \| 0 \| 1 \|/);
    expect(out).toMatch(/\| POST \/conversations\/:id\/done \| 1 \| 1 \| 0 \| 1 \| 0 \| 0 \| 0 \|/);
    expect(out).toMatch(/\| GET \/conversations \| 1 \| 1 \| 1 \| 0 \| 0 \| 0 \| 0 \|/);
    expect(out).toMatch(/\| total \| 5 \| 4 \| 2 \| 1 \| 2 \| 0 \| 1 \|/);
    // Realtime: per event, cells, actors, conversations, expected / actual received, deviations.
    expect(out).toMatch(/\| message\.received \| 3 \| 2 \| 2 \| 1 \| 2 \| 1 \|/);
    expect(out).toMatch(/\| conversation\.updated \| 1 \| 1 \| 1 \| 1 \| 1 \| 0 \|/);
    // Soak: one row per file.
    expect(out).toMatch(/\| ingest-soak \| 1000 \| 1000 \| 0 \| 0 \| 2 \| 1 \| - \| 61\.2 \|/);
    expect(out).toMatch(/\| gateway-soak \| 1000 \| 1000 \| 0 \| 0 \| 1 \| 1 \| 3 \| 45\.0 \|/);
    // Latency by level.
    expect(out).toMatch(/\| 20 \| 200 \| 4000 \| 140\.5 \| 610\.9 \| 900 \| 21 \|/);
    for (const secret of [ID, 'saleQ1', 'q1-other', 'q1-mine-a', 'noChat'])
      expect(out).not.toContain(secret);
  });

  it('a soak run with a real Redis restart is one more soak row', () => {
    const { code, out } = run(dirWith({ ...all, 'ingest-soak-restart.json': soak }));
    expect(code).toBe(0);
    expect(out).toMatch(
      /\| ingest-soak-restart \| 1000 \| 1000 \| 0 \| 0 \| 2 \| 1 \| - \| 61\.2 \|/,
    );
  });

  it('a missing group is reported and fails the run, the others are still printed', () => {
    const rest: Record<string, unknown> = { ...all };
    delete rest['latency.json'];
    const { code, out, err } = run(dirWith(rest));
    expect(code).toBe(1);
    expect(out).toContain('## HTTP matrix');
    expect(out).toContain('## Latency');
    expect(err).toContain('Latency');
  });

  it('an unreadable directory argument fails with a usage message', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage');
  });
});
