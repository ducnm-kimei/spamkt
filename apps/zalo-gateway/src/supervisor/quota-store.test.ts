// Development quota store: durable before `recorded`, fail closed on missing/corrupt state after
// initialization, terminal markers across restarts, serialized per account, isolated between them.
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bulkCeiling,
  createSendWindows,
  DEFAULT_SEND_LIMITS,
  parseQuotaSnapshot,
  resolveSendLimits,
} from '../channel/send-limits.js';
import { DevQuotaStore, QuotaStoreError } from './quota-store.js';

const T = '0199f000-0000-7000-8000-000000000001';
const T2 = '0199f000-0000-7000-8000-000000000002';
const A = '0199f000-0000-7000-8000-0000000000a1';
const B = '0199f000-0000-7000-8000-0000000000b2';
const ACC = { tenantId: T, channelAccountId: A };
const ACC_B = { tenantId: T, channelAccountId: B };
const NOW = Date.UTC(2026, 9, 23, 3, 0, 0);
const HOUR = 60 * 60 * 1000;
const limits = resolveSendLimits();

let dataDir: string;
let now: number;
const store = () => new DevQuotaStore(dataDir, limits, () => now);
const statePath = (id = A) => join(dataDir, 'quota', `${id}.json`);
const markerPath = (id = A) => join(dataDir, 'quota', `${id}.init`);

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'quota-store-'));
  now = NOW;
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('DevQuotaStore', () => {
  it('starts a never-initialized account with no snapshot and creates nothing on load', async () => {
    await expect(store().load(ACC)).resolves.toEqual({ ok: true, snapshot: null, terminal: null });
    await expect(lstat(join(dataDir, 'quota'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('records durably before answering, so a restarted supervisor restores every reservation', async () => {
    const s = store();
    await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual({ outcome: 'recorded' });
    now += 1_000;
    await expect(s.reserve({ ...ACC, kind: 'zalo_personal' }, 'bulk', now)).resolves.toEqual({
      outcome: 'recorded',
    });
    await s.reserve(ACC, 'lookup', now);
    // A fresh instance (supervisor restart) reads only the disk.
    const state = await store().load(ACC);
    expect(state).toEqual({
      ok: true,
      snapshot: { sends: [NOW, NOW + 1_000], bulk: [NOW + 1_000], lookups: [NOW + 1_000] },
      terminal: null,
    });
    // What load() returns is exactly what the start message accepts.
    expect(state.ok && parseQuotaSnapshot(state.snapshot)).toEqual({
      ok: true,
      snapshot: state.ok ? state.snapshot : null,
    });
  });

  it('writes owner-only files in an owner-only directory, without temp files left', async () => {
    await store().reserve(ACC, 'send', NOW);
    expect((await stat(join(dataDir, 'quota'))).mode & 0o777).toBe(0o700);
    expect((await stat(statePath())).mode & 0o777).toBe(0o600);
    expect((await stat(markerPath())).mode & 0o777).toBe(0o600);
    expect((await readdir(join(dataDir, 'quota'))).sort()).toEqual([`${A}.init`, `${A}.json`]);
    const file = JSON.parse(await readFile(statePath(), 'utf8'));
    expect(file).toMatchObject({ version: 1, tenantId: T, channelAccountId: A, terminal: null });
  });

  it('records at the store clock when the given time is older, never pruning a stale one away', async () => {
    const s = store();
    await s.reserve(ACC, 'send', NOW - 2 * 24 * HOUR);
    await expect(s.load(ACC)).resolves.toMatchObject({ snapshot: { sends: [NOW] } });
  });

  it('prunes to the window and caps each list at its ceiling (bounded file)', async () => {
    // Tighter limits (only lowering is allowed) keep the number of fsync'd writes small.
    const tight = resolveSendLimits({ sendsPerHour: 5, sendsPerDay: 10, lookupsPerHour: 2 });
    const s = new DevQuotaStore(dataDir, tight, () => now);
    for (let i = 0; i < tight.sendsPerDay + 5; i++) await s.reserve(ACC, 'bulk', NOW + i);
    const capped = await s.load(ACC);
    expect(capped.ok && capped.snapshot?.sends.length).toBe(tight.sendsPerDay);
    expect(capped.ok && capped.snapshot?.bulk.length).toBe(bulkCeiling(tight.sendsPerDay));
    // Kept newest first: the oldest starts are the ones dropped.
    expect(capped.ok && capped.snapshot?.sends[0]).toBe(NOW + 5);
    now += 25 * HOUR;
    await s.reserve(ACC, 'lookup', now);
    await expect(s.load(ACC)).resolves.toMatchObject({
      ok: true,
      snapshot: { sends: [], bulk: [], lookups: [now] },
    });
  });

  it('serializes concurrent reservations of one account: none is lost', async () => {
    const s = store();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => s.reserve(ACC, 'send', NOW + i)),
    );
    expect(results.every((r) => r.outcome === 'recorded')).toBe(true);
    const state = await store().load(ACC);
    expect(state.ok && state.snapshot?.sends).toHaveLength(20);
  });

  it('keeps accounts isolated: concurrent writers, a corrupt file and a terminal marker', async () => {
    const s = store();
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => s.reserve(ACC, 'send', NOW + i)),
      ...Array.from({ length: 5 }, (_, i) => s.reserve(ACC_B, 'lookup', NOW + i)),
    ]);
    await writeFile(statePath(A), '{not json', { mode: 0o600 });
    await s.markTerminal(ACC_B, 'taken_over');
    await expect(s.load(ACC)).resolves.toEqual({ ok: false, code: 'QUOTA_STATE_CORRUPT' });
    const b = await s.load(ACC_B);
    expect(b).toMatchObject({ ok: true, terminal: { reason: 'taken_over', at: NOW } });
    expect(b.ok && b.snapshot?.lookups).toHaveLength(5);
  });

  describe('fails closed instead of resetting a live quota', () => {
    beforeEach(async () => {
      await store().reserve(ACC, 'send', NOW);
    });

    const cases: [string, () => Promise<unknown>, string][] = [
      ['state deleted after init', () => rm(statePath()), 'QUOTA_STATE_MISSING'],
      ['truncated', () => writeFile(statePath(), ''), 'QUOTA_STATE_CORRUPT'],
      ['not JSON', () => writeFile(statePath(), '{"version":1,'), 'QUOTA_STATE_CORRUPT'],
      [
        'unknown version',
        async () => {
          const f = JSON.parse(await readFile(statePath(), 'utf8'));
          await writeFile(statePath(), JSON.stringify({ ...f, version: 2 }));
        },
        'QUOTA_STATE_CORRUPT',
      ],
      [
        'another tenant',
        async () => {
          const f = JSON.parse(await readFile(statePath(), 'utf8'));
          await writeFile(statePath(), JSON.stringify({ ...f, tenantId: T2 }));
        },
        'QUOTA_STATE_SCOPE_MISMATCH',
      ],
      [
        'malformed snapshot',
        async () => {
          const f = JSON.parse(await readFile(statePath(), 'utf8'));
          await writeFile(statePath(), JSON.stringify({ ...f, quota: { sends: [-1] } }));
        },
        'QUOTA_SNAPSHOT_MALFORMED',
      ],
      ['group-readable', () => chmod(statePath(), 0o640), 'QUOTA_STATE_UNSAFE'],
      [
        'a symlink',
        async () => {
          const real = join(dataDir, 'real.json');
          await writeFile(real, await readFile(statePath()), { mode: 0o600 });
          await rm(statePath());
          await symlink(real, statePath());
        },
        'QUOTA_STATE_UNSAFE',
      ],
      [
        'a directory',
        async () => {
          await rm(statePath());
          await mkdir(statePath());
        },
        'QUOTA_STATE_UNSAFE',
      ],
    ];

    it.each(cases)(
      '%s → blocked, reservations unavailable, file untouched',
      async (_, damage, code) => {
        await damage();
        const before = await lstat(statePath()).then(
          (st) => st.mtimeMs,
          () => null,
        );
        const s = store();
        await expect(s.load(ACC)).resolves.toEqual({ ok: false, code });
        await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual({
          outcome: 'unavailable',
          code,
        });
        await expect(s.markTerminal(ACC, 'blocked')).rejects.toMatchObject({ code });
        await expect(s.load(ACC)).resolves.toEqual({ ok: false, code });
        expect(
          await lstat(statePath()).then(
            (st) => st.mtimeMs,
            () => null,
          ),
        ).toBe(before);
      },
    );

    it('the quota directory replaced by a symlink → blocked', async () => {
      const moved = join(dataDir, 'moved');
      await mkdir(moved);
      await rm(join(dataDir, 'quota'), { recursive: true });
      await symlink(moved, join(dataDir, 'quota'));
      await expect(store().load(ACC)).resolves.toEqual({ ok: false, code: 'QUOTA_STATE_UNSAFE' });
    });
  });

  it('answers unavailable when the write cannot be made durable (refused call)', async () => {
    await writeFile(join(dataDir, 'quota'), 'not a dir');
    const r = await store().reserve(ACC, 'send', NOW);
    expect(r.outcome).toBe('unavailable');
  });

  it('answers unavailable for an invalid request without writing', async () => {
    const s = store();
    for (const at of [-1, 1.5, Number.NaN]) {
      await expect(s.reserve(ACC, 'send', at)).resolves.toEqual({
        outcome: 'unavailable',
        code: 'QUOTA_REQUEST_INVALID',
      });
    }
    await expect(s.reserve(ACC, 'gift' as 'send', NOW)).resolves.toMatchObject({
      code: 'QUOTA_REQUEST_INVALID',
    });
    await expect(
      s.reserve({ tenantId: T, channelAccountId: '../x' }, 'send', NOW),
    ).resolves.toEqual({ outcome: 'unavailable', code: 'QUOTA_SCOPE_INVALID' });
    await expect(s.load({ tenantId: 'x', channelAccountId: A })).rejects.toBeInstanceOf(
      QuotaStoreError,
    );
    await expect(lstat(join(dataDir, 'quota'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a terminal marker across restarts, refuses reservations, and clears it', async () => {
    const s = store();
    await s.reserve(ACC, 'send', NOW);
    await s.markTerminal(ACC, 'qr_declined');
    const restarted = store();
    await expect(restarted.load(ACC)).resolves.toEqual({
      ok: true,
      snapshot: { sends: [NOW], bulk: [], lookups: [] },
      terminal: { reason: 'qr_declined', at: NOW },
    });
    await expect(restarted.reserve(ACC, 'send', NOW)).resolves.toEqual({
      outcome: 'unavailable',
      code: 'QUOTA_ACCOUNT_TERMINAL',
    });
    await restarted.clearTerminal(ACC);
    await expect(store().load(ACC)).resolves.toMatchObject({ ok: true, terminal: null });
    await expect(restarted.reserve(ACC, 'send', NOW)).resolves.toEqual({ outcome: 'recorded' });
  });

  it('marks a never-initialized account terminal, and later losing that file is not "fresh"', async () => {
    await store().markTerminal(ACC, 'taken_over');
    await expect(store().load(ACC)).resolves.toMatchObject({
      ok: true,
      terminal: { reason: 'taken_over' },
    });
    await rm(statePath());
    await expect(store().load(ACC)).resolves.toEqual({ ok: false, code: 'QUOTA_STATE_MISSING' });
  });

  it('restores into the child windows: a full hour after restart is still full', async () => {
    const s = store();
    for (let i = 0; i < DEFAULT_SEND_LIMITS.sendsPerHour; i++) {
      await s.reserve(ACC, 'send', NOW + i * 60_000);
    }
    const state = await store().load(ACC);
    if (!state.ok) throw new Error('blocked');
    const wall = NOW + 30 * 60_000;
    const windows = createSendWindows(
      limits,
      state.snapshot,
      { now: () => 0, wall: () => wall },
      0,
    );
    expect(windows.wait('send')).toBeGreaterThan(0);
  });

  it('never puts quota contents in its errors', async () => {
    await store().reserve(ACC, 'send', NOW);
    await writeFile(statePath(), '{"secret-ish": 0912345678');
    const err = await store()
      .markTerminal(ACC, 'blocked')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaStoreError);
    expect(String((err as Error).message)).not.toContain('0912345678');
  });
});
