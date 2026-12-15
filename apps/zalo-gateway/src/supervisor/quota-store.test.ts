// Development quota store: durable before `recorded`, fail closed on missing/corrupt state after
// initialization (transient IO only retryable), crash points of the first write, ceilings checked
// again on the supervisor side, terminal markers across restarts, serialized per account and
// isolated between accounts.
import * as fsp from 'node:fs/promises';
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
  createSendWindows,
  parseQuotaSnapshot,
  QuotaRefusedError,
  quotaWindowFull,
  resolveSendLimits,
} from '../channel/send-limits.js';
import { MAX_QUOTA_SKEW_MS } from '../session/ipc.js';
import {
  DevQuotaStore,
  type QuotaFs,
  type QuotaStoreCode,
  QuotaStoreError,
} from './quota-store.js';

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
let quotaDir: string;
let now: number;
const store = (fs?: QuotaFs) => new DevQuotaStore(dataDir, limits, { wallNow: () => now, fs });
const statePath = (id = A) => join(quotaDir, `${id}.json`);
const markerPath = (id = A) => join(quotaDir, `${id}.init`);
const blocked = (code: QuotaStoreCode) => ({ ok: false, code, retryable: false });
const unavailable = (code: QuotaStoreCode) => ({ outcome: 'unavailable', code });
const RECORDED = { outcome: 'recorded', overCeiling: false };

type Op = keyof QuotaFs;
const OPS: readonly Op[] = ['lstat', 'mkdir', 'open', 'readdir', 'rename', 'rm', 'writeFile'];
/** The real fs, except that `fault` (seeing every call) may fail one with an errno code. */
function faultyFs(fault: (op: Op, path: string, to: string) => string | undefined): QuotaFs {
  const fs: Record<string, unknown> = { ...fsp };
  for (const op of OPS) {
    const real = fsp[op] as (...args: unknown[]) => Promise<unknown>;
    fs[op] = async (...args: unknown[]) => {
      const code = fault(op, String(args[0]), String(args[1]));
      if (code) throw Object.assign(new Error(`injected ${op}`), { code });
      return await real(...args);
    };
  }
  return fs as unknown as QuotaFs;
}
/** Fails the calls `match` picks with `code`, at most `times` of them. */
const failOnce = (match: (op: Op, path: string, to: string) => boolean, code: string, times = 1) =>
  faultyFs((op, path, to) => (match(op, path, to) && times-- > 0 ? code : undefined));

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'quota-store-'));
  quotaDir = join(dataDir, 'quota');
  now = NOW;
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('DevQuotaStore', () => {
  it('starts a never-initialized account with no snapshot and creates nothing on load', async () => {
    await expect(store().load(ACC)).resolves.toEqual({ ok: true, snapshot: null, terminal: null });
    await expect(lstat(quotaDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('records durably before answering, so a restarted supervisor restores every reservation', async () => {
    const s = store();
    await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
    now += 1_000;
    await expect(s.reserve({ ...ACC, kind: 'zalo_personal' }, 'bulk', now)).resolves.toEqual(
      RECORDED,
    );
    await s.reserve(ACC, 'lookup', now);
    // A fresh instance (supervisor restart) reads only the disk.
    const state = await store().load(ACC);
    expect(state).toEqual({
      ok: true,
      // A16: no send window, so `sends` keeps its newest start only (the restart-gap anchor).
      snapshot: {
        sends: [NOW + 1_000],
        bulk: [NOW + 1_000],
        lookups: [NOW + 1_000],
        profiles: [],
      },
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
    expect((await stat(quotaDir)).mode & 0o777).toBe(0o700);
    expect((await stat(statePath())).mode & 0o777).toBe(0o600);
    expect((await stat(markerPath())).mode & 0o777).toBe(0o600);
    expect((await readdir(quotaDir)).sort()).toEqual([`${A}.init`, `${A}.json`]);
    const file = JSON.parse(await readFile(statePath(), 'utf8'));
    expect(file).toMatchObject({ version: 1, tenantId: T, channelAccountId: A, terminal: null });
  });

  it('records at the store clock when the given time is older, never pruning a stale one away', async () => {
    const s = store();
    await s.reserve(ACC, 'send', NOW - 2 * 24 * HOUR);
    await expect(s.load(ACC)).resolves.toMatchObject({ snapshot: { sends: [NOW] } });
  });

  it('refuses a time more than the IPC skew ahead, never storing a far-future start', async () => {
    const s = store();
    for (const at of [NOW + MAX_QUOTA_SKEW_MS + 1, NOW + 10 * 24 * HOUR]) {
      await expect(s.reserve(ACC, 'send', at)).resolves.toEqual(
        unavailable('QUOTA_REQUEST_INVALID'),
      );
    }
    await expect(s.reserve(ACC, 'send', NOW + MAX_QUOTA_SKEW_MS)).resolves.toEqual(RECORDED);
    await expect(s.load(ACC)).resolves.toMatchObject({
      snapshot: { sends: [NOW + MAX_QUOTA_SKEW_MS] },
    });
  });

  it('prunes each list to its window', async () => {
    const s = store();
    await s.reserve(ACC, 'bulk', NOW);
    now += 25 * HOUR;
    await s.reserve(ACC, 'lookup', now);
    await expect(s.load(ACC)).resolves.toMatchObject({
      ok: true,
      snapshot: { sends: [], bulk: [], lookups: [now] },
    });
  });

  describe('records over a stored ceiling and reports it; the child is the one enforcer', () => {
    // Re-imposed ceilings (A16 has none by default) keep the number of fsync'd writes small.
    const tight = resolveSendLimits({ sendsPerHour: 5, sendsPerDay: 6, lookupsPerHour: 2 });
    const tightStore = () => new DevQuotaStore(dataDir, tight, { wallNow: () => now });
    const OVER = { outcome: 'recorded', overCeiling: true };

    it('per kind and window, at the resolved limits (bulk and send in one window)', async () => {
      const s = tightStore();
      for (let i = 0; i < 5; i++) {
        await expect(s.reserve(ACC, i % 2 ? 'send' : 'bulk', now)).resolves.toEqual(RECORDED);
      }
      // No campaign share (A16): the full window refuses staff and bulk sends alike.
      await expect(s.reserve(ACC, 'send', now)).resolves.toEqual(OVER);
      await expect(s.reserve(ACC, 'bulk', now)).resolves.toEqual(OVER);
      for (let i = 0; i < tight.lookupsPerHour; i++) await s.reserve(ACC, 'lookup', now);
      await expect(s.reserve(ACC, 'lookup', now)).resolves.toEqual(OVER);
      // The hour frees up, the day (6) does not.
      now += HOUR;
      await expect(s.reserve(ACC, 'send', now)).resolves.toEqual(OVER);
      const state = await s.load(ACC);
      // Every reservation is kept (capped at the largest ceiling): never an under-count.
      expect(state.ok && state.snapshot?.sends).toHaveLength(6);
    });

    it('matches the window logic of send-limits', () => {
      const full = { sends: [NOW, NOW, NOW, NOW, NOW], bulk: [], lookups: [] };
      expect(quotaWindowFull(tight, full, 'send', NOW + 1)).toBe(true);
      expect(quotaWindowFull(tight, full, 'send', NOW + HOUR)).toBe(false);
      expect(quotaWindowFull(tight, full, 'lookup', NOW)).toBe(false);
      expect(quotaWindowFull(tight, null, 'send', NOW)).toBe(false);
      // An unusable list counts as full, as a restore would.
      const broken = { sends: 'x', bulk: [], lookups: [] } as unknown as typeof full;
      expect(quotaWindowFull(tight, broken, 'send', NOW)).toBe(true);
      // S15-09: a snapshot from before `profiles` has no profile call, never a full window.
      expect(quotaWindowFull(tight, full, 'profile', NOW)).toBe(false);
      const profiles = Array.from({ length: tight.profilesPerHour }, () => NOW);
      expect(quotaWindowFull(tight, { ...full, profiles }, 'profile', NOW + 1)).toBe(true);
      expect(quotaWindowFull(tight, { ...full, profiles }, 'lookup', NOW + 1)).toBe(false);
    });
  });

  it('keeps profile reservations (S15-09) across a restart, in their own list', async () => {
    const s = store();
    await s.reserve(ACC, 'send', NOW);
    for (let i = 0; i < 3; i++) await s.reserve(ACC, 'profile', NOW + i);
    const state = await store().load(ACC);
    expect(state).toMatchObject({
      ok: true,
      snapshot: { lookups: [], profiles: [NOW, NOW + 1, NOW + 2] },
    });
    // One more on the restarted store adds to them, never replaces them.
    await store().reserve(ACC, 'profile', NOW + 3);
    const after = await store().load(ACC);
    expect(after.ok && after.snapshot?.profiles).toHaveLength(4);
  });

  it('supports the documented downgrade by removing only profiles from the stored quota', async () => {
    await store().reserve(ACC, 'lookup', NOW);
    await store().reserve(ACC, 'profile', NOW);
    const file = JSON.parse(await readFile(statePath(), 'utf8'));
    delete file.quota.profiles; // before starting a gateway version from before S15-09
    await writeFile(statePath(), JSON.stringify(file), { mode: 0o600 });
    await expect(store().load(ACC)).resolves.toMatchObject({
      ok: true,
      snapshot: { lookups: [NOW] },
      terminal: null,
    });
    const restored = await store().load(ACC);
    expect(restored.ok && restored.snapshot).not.toHaveProperty('profiles');
    await store().reserve(ACC, 'profile', NOW + 1);
    await expect(store().load(ACC)).resolves.toMatchObject({
      snapshot: { lookups: [NOW], profiles: [NOW + 1] },
    });
  });

  it('serializes concurrent reservations of one account: none is lost', async () => {
    const s = store();
    // Lookups: the list A16 keeps in full (up to 30 an hour).
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => s.reserve(ACC, 'lookup', NOW + i)),
    );
    expect(results.every((r) => r.outcome === 'recorded')).toBe(true);
    const state = await store().load(ACC);
    expect(state.ok && state.snapshot?.lookups).toHaveLength(20);
  });

  it('keeps accounts isolated: concurrent writers, a corrupt file and a terminal marker', async () => {
    const s = store();
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => s.reserve(ACC, 'send', NOW + i)),
      ...Array.from({ length: 2 }, (_, i) => s.reserve(ACC_B, 'lookup', NOW + i)),
    ]);
    await writeFile(statePath(A), '{not json', { mode: 0o600 });
    await s.markTerminal(ACC_B, 'taken_over');
    await expect(s.load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_CORRUPT'));
    const b = await s.load(ACC_B);
    expect(b).toMatchObject({ ok: true, terminal: { reason: 'taken_over', at: NOW } });
    expect(b.ok && b.snapshot?.lookups).toHaveLength(2);
  });

  describe('fails closed instead of resetting a live quota', () => {
    beforeEach(async () => {
      await store().reserve(ACC, 'send', NOW);
    });

    const cases: [string, () => Promise<unknown>, QuotaStoreCode][] = [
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
        'larger than the bound',
        () => writeFile(statePath(), ' '.repeat(65 * 1024)),
        'QUOTA_STATE_UNSAFE',
      ],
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
        const mtime = () =>
          lstat(statePath()).then(
            (st) => st.mtimeMs,
            () => null,
          );
        const before = await mtime();
        const s = store();
        await expect(s.load(ACC)).resolves.toEqual(blocked(code));
        await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(unavailable(code));
        await expect(s.markTerminal(ACC, 'blocked')).rejects.toMatchObject({ code });
        await expect(s.load(ACC)).resolves.toEqual(blocked(code));
        expect(await mtime()).toBe(before);
      },
    );

    it('the quota directory replaced by a symlink → blocked', async () => {
      const moved = join(dataDir, 'moved');
      await mkdir(moved);
      await rm(quotaDir, { recursive: true });
      await symlink(moved, quotaDir);
      await expect(store().load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_UNSAFE'));
    });
  });

  describe('crash points of the first write', () => {
    it('a failed first state write leaves nothing: still never initialized', async () => {
      const fs = failOnce((op, _, to) => op === 'rename' && to.endsWith('.json'), 'EIO');
      await expect(store(fs).reserve(ACC, 'send', NOW)).resolves.toEqual(
        unavailable('QUOTA_STATE_IO'),
      );
      expect(await readdir(quotaDir)).toEqual([]);
      await expect(store().load(ACC)).resolves.toEqual({
        ok: true,
        snapshot: null,
        terminal: null,
      });
      await expect(store().reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
    });

    it('a state without its marker (crash in between) is kept, and the marker follows on load', async () => {
      const fs = failOnce((op, _, to) => op === 'rename' && to.endsWith('.init'), 'EIO');
      // The reservation is durable but answered unavailable: an over-count only.
      await expect(store(fs).reserve(ACC, 'send', NOW)).resolves.toEqual(
        unavailable('QUOTA_STATE_IO'),
      );
      expect(await readdir(quotaDir)).toEqual([`${A}.json`]);
      await expect(store().load(ACC)).resolves.toMatchObject({
        ok: true,
        snapshot: { sends: [NOW] },
      });
      expect((await readdir(quotaDir)).sort()).toEqual([`${A}.init`, `${A}.json`]);
      await rm(statePath());
      await expect(store().load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_MISSING'));
    });

    it('fsyncs the data directory after making quota/; failing that is unavailable', async () => {
      const opened: string[] = [];
      let fail = true;
      const fs = faultyFs((op, path) => {
        if (op === 'open') opened.push(path);
        if (op === 'open' && path === dataDir && fail) {
          fail = false;
          return 'EIO';
        }
        return undefined;
      });
      const s = store(fs);
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(unavailable('QUOTA_STATE_IO'));
      expect(await readdir(quotaDir)).toEqual([]); // nothing recorded before quota/ is durable
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
      expect(opened.filter((p) => p === dataDir)).toHaveLength(2);
      // Once per store: the next reservation does not fsync the data directory again.
      await s.reserve(ACC, 'send', NOW);
      expect(opened.filter((p) => p === dataDir)).toHaveLength(2);
    });
  });

  describe('transient IO is retryable, never a blocked account', () => {
    it.each(['EMFILE', 'ENFILE', 'EAGAIN', 'EIO', 'EACCES'])('load: %s', async (code) => {
      await store().reserve(ACC, 'send', NOW);
      const fs = failOnce((op, path) => op === 'open' && path === statePath(), code);
      const s = store(fs);
      await expect(s.load(ACC)).resolves.toEqual({
        ok: false,
        code: 'QUOTA_STATE_IO',
        retryable: true,
      });
      await expect(s.load(ACC)).resolves.toMatchObject({ ok: true, snapshot: { sends: [NOW] } });
    });

    it.each(['ENOSPC', 'EACCES', 'EIO'])('reserve: %s on write', async (code) => {
      const s = store(failOnce((op) => op === 'writeFile', code));
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(unavailable('QUOTA_STATE_IO'));
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
      await expect(s.load(ACC)).resolves.toMatchObject({ ok: true, snapshot: { sends: [NOW] } });
    });
  });

  it('a failing or broken clock is a stable code, never a raw error', async () => {
    for (const wallNow of [
      () => {
        throw new Error('clock');
      },
      () => Number.NaN,
    ]) {
      const s = new DevQuotaStore(dataDir, limits, { wallNow });
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(unavailable('QUOTA_CLOCK_FAILED'));
      const err = await s.markTerminal(ACC, 'blocked').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(QuotaStoreError);
      expect(err).toMatchObject({ code: 'QUOTA_CLOCK_FAILED' });
    }
  });

  it("names temp files after their account and removes only that account's stale ones on load", async () => {
    const temps: string[] = [];
    const fs = faultyFs((op, path) => {
      if (op === 'writeFile') temps.push(path);
      return undefined;
    });
    await store(fs).reserve(ACC, 'send', NOW);
    for (const t of temps)
      expect(t.slice(quotaDir.length + 1)).toMatch(new RegExp(`^\\.${A}\\.[0-9a-f-]{36}\\.tmp$`));
    // A crash between writeFile and rename leaves temps behind.
    await writeFile(join(quotaDir, `.${A}.stale.tmp`), 'x', { mode: 0o600 });
    await writeFile(join(quotaDir, `.${B}.stale.tmp`), 'x', { mode: 0o600 });
    await expect(store().load(ACC)).resolves.toMatchObject({ ok: true });
    expect((await readdir(quotaDir)).sort()).toEqual([`.${B}.stale.tmp`, `${A}.init`, `${A}.json`]);
  });

  it('checks quota/ once: later reservations do not lstat it again', async () => {
    const seen: string[] = [];
    const s = store(
      faultyFs((op, path) => {
        if (op === 'lstat' || op === 'mkdir') seen.push(path);
        return undefined;
      }),
    );
    await s.reserve(ACC, 'send', NOW);
    const first = seen.filter((p) => p === quotaDir).length;
    expect(first).toBeGreaterThan(0);
    await s.reserve(ACC, 'send', NOW);
    expect(seen.filter((p) => p === quotaDir)).toHaveLength(first);
  });

  it('answers unavailable for an invalid request without writing', async () => {
    const s = store();
    for (const at of [-1, 1.5, Number.NaN]) {
      await expect(s.reserve(ACC, 'send', at)).resolves.toEqual(
        unavailable('QUOTA_REQUEST_INVALID'),
      );
    }
    await expect(s.reserve(ACC, 'gift' as 'send', NOW)).resolves.toEqual(
      unavailable('QUOTA_REQUEST_INVALID'),
    );
    await expect(
      s.reserve({ tenantId: T, channelAccountId: '../x' }, 'send', NOW),
    ).resolves.toEqual(unavailable('QUOTA_SCOPE_INVALID'));
    await expect(s.load({ tenantId: 'x', channelAccountId: A })).rejects.toBeInstanceOf(
      QuotaStoreError,
    );
    await expect(s.markTerminal(ACC, 'nope' as 'blocked')).rejects.toMatchObject({
      code: 'QUOTA_REQUEST_INVALID',
    });
    await expect(lstat(quotaDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['taken_over', 'qr_declined', 'unknown_terminal'] as const)(
    'clears liftable marker %s across restarts while retaining quota',
    async (reason) => {
      const s = store();
      await s.reserve(ACC, 'send', NOW);
      await s.markTerminal(ACC, reason);
      const restarted = store();
      await expect(restarted.load(ACC)).resolves.toEqual({
        ok: true,
        snapshot: { sends: [NOW], bulk: [], lookups: [], profiles: [] },
        terminal: { reason, at: NOW },
      });
      await expect(restarted.reserve(ACC, 'send', NOW)).resolves.toEqual(
        unavailable('QUOTA_ACCOUNT_TERMINAL'),
      );
      await restarted.clearTerminal(ACC);
      await expect(store().load(ACC)).resolves.toMatchObject({ ok: true, terminal: null });
      await expect(restarted.reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
    },
  );

  it('refuses to clear blocked and leaves the durable state unchanged', async () => {
    await store().markTerminal(ACC, 'blocked');
    const before = await readFile(statePath());
    await expect(store().clearTerminal(ACC)).rejects.toMatchObject({
      code: 'QUOTA_ACCOUNT_TERMINAL',
    });
    expect(await readFile(statePath())).toEqual(before);
    await expect(store().load(ACC)).resolves.toMatchObject({
      ok: true,
      terminal: { reason: 'blocked' },
    });
  });

  it('marks a never-initialized account terminal, and later losing that file is not "fresh"', async () => {
    await store().markTerminal(ACC, 'taken_over');
    await expect(store().load(ACC)).resolves.toMatchObject({
      ok: true,
      terminal: { reason: 'taken_over' },
    });
    await rm(statePath());
    await expect(store().load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_MISSING'));
  });

  it('restores into the child windows: a full hour after restart is still full', async () => {
    const ceiling = resolveSendLimits({ sendsPerHour: 20 });
    const ceilingStore = () => new DevQuotaStore(dataDir, ceiling, { wallNow: () => now });
    const s = ceilingStore();
    for (let i = 0; i < 20; i++) {
      now = NOW + i * 60_000;
      await expect(s.reserve(ACC, 'send', now)).resolves.toEqual(RECORDED);
    }
    const state = await ceilingStore().load(ACC);
    if (!state.ok) throw new Error('blocked');
    const wall = NOW + 30 * 60_000;
    const windows = createSendWindows(
      ceiling,
      state.snapshot,
      { now: () => 0, wall: () => wall },
      0,
    );
    expect(windows.wait('send')).toBeGreaterThan(0);
  });

  it('restores 30 lookups into the child windows: the 31st of the hour is still refused', async () => {
    const s = store();
    for (let i = 0; i < 30; i++) {
      now = NOW + i * 60_000;
      await expect(s.reserve(ACC, 'lookup', now)).resolves.toEqual(RECORDED);
    }
    const state = await store().load(ACC);
    if (!state.ok) throw new Error('blocked');
    expect(state.snapshot?.lookups).toHaveLength(30);
    const wall = NOW + 30 * 60_000;
    const windows = createSendWindows(
      limits,
      state.snapshot,
      { now: () => 0, wall: () => wall },
      0,
    );
    expect(windows.wait('lookup')).toBeGreaterThan(0);
    expect(() => windows.start('lookup')).toThrow(QuotaRefusedError);
  });

  describe('state written before A16 (S15-13) still loads', () => {
    // A v1 file at the old limits: 150 sends over the last day, 105 of them bulk, 10 lookups.
    const sends = Array.from({ length: 150 }, (_, i) => NOW - (149 - i) * 9 * 60_000);
    const bulk = sends.slice(-105);
    const lookups = Array.from({ length: 10 }, (_, i) => NOW - (9 - i) * 60_000);
    const writeOld = async (terminal: { reason: string; at: number } | null) => {
      // A real first write makes the directory, the marker and the modes; then the old content.
      await store().reserve(ACC, 'send', NOW);
      const old = { version: 1, tenantId: T, channelAccountId: A, terminal };
      await writeFile(statePath(), JSON.stringify({ ...old, quota: { sends, bulk, lookups } }));
    };

    it('loads, records a send, and cuts sends and bulk to the newest start', async () => {
      await writeOld(null);
      await expect(store().load(ACC)).resolves.toMatchObject({ ok: true, terminal: null });
      now = NOW + 1_000;
      await expect(store().reserve(ACC, 'send', now)).resolves.toEqual(RECORDED);
      const state = await store().load(ACC);
      if (!state.ok) throw new Error('blocked');
      expect(state.snapshot?.sends).toHaveLength(1);
      expect(state.snapshot?.bulk).toHaveLength(1);
      expect(state.snapshot?.lookups).toEqual(lookups);
    });

    it('keeps its terminal marker and refuses a reservation without touching the file', async () => {
      await writeOld({ reason: 'taken_over', at: NOW - HOUR });
      await expect(store().load(ACC)).resolves.toMatchObject({
        ok: true,
        terminal: { reason: 'taken_over', at: NOW - HOUR },
      });
      const before = await readFile(statePath(), 'utf8');
      await expect(store().reserve(ACC, 'send', NOW)).resolves.toEqual(
        unavailable('QUOTA_ACCOUNT_TERMINAL'),
      );
      expect(await readFile(statePath(), 'utf8')).toBe(before);
    });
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

  describe('fix round 2', () => {
    /** The real fs, with every opened handle changed by `patch`. */
    const patchHandles = (patch: (h: fsp.FileHandle) => void): QuotaFs =>
      ({
        ...fsp,
        open: async (...args: Parameters<typeof fsp.open>) => {
          const handle = await fsp.open(...args);
          patch(handle);
          return handle;
        },
      }) as QuotaFs;
    const injected = () => Object.assign(new Error('injected'), { code: 'EIO' });

    it('a clock stepped back an hour: future starts count as now and prune with the windows', async () => {
      const s = store();
      await s.reserve(ACC, 'lookup', NOW);
      await s.reserve(ACC, 'lookup', NOW + 1);
      now = NOW - HOUR;
      await expect(s.reserve(ACC, 'send', now)).resolves.toMatchObject({ outcome: 'recorded' });
      await expect(s.load(ACC)).resolves.toMatchObject({
        snapshot: { sends: [now], lookups: [now, now] },
      });
      // An hour after the step (the old clock's NOW) they have expired, not an hour later.
      now = NOW;
      await s.reserve(ACC, 'lookup', now);
      await expect(s.load(ACC)).resolves.toMatchObject({ snapshot: { lookups: [now] } });
    });

    it('load clamps stored future starts in the snapshot it returns', async () => {
      await store().reserve(ACC, 'send', NOW);
      now = NOW - HOUR;
      await expect(store().load(ACC)).resolves.toMatchObject({ snapshot: { sends: [now] } });
    });

    it('fsyncs the parent of every directory mkdir made, up to the first that existed', async () => {
      const opened: string[] = [];
      const fs = faultyFs((op, path) => {
        if (op === 'open') opened.push(path);
        return undefined;
      });
      const deep = join(dataDir, 'a', 'b');
      const s = new DevQuotaStore(deep, limits, { wallNow: () => now, fs });
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
      expect(opened).toEqual(expect.arrayContaining([deep, join(dataDir, 'a'), dataDir]));
    });

    it('makes quota/ again when it disappears while running', async () => {
      const s = store();
      await s.reserve(ACC, 'send', NOW);
      await rm(quotaDir, { recursive: true });
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(unavailable('QUOTA_STATE_IO'));
      await expect(s.reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
      expect((await readdir(quotaDir)).sort()).toEqual([`${A}.init`, `${A}.json`]);
    });

    it('a failing close() never replaces the first error (or fails a good write)', async () => {
      const fs = patchHandles((h) => {
        const close = h.close.bind(h);
        h.close = async () => {
          await close();
          throw injected();
        };
      });
      await expect(store(fs).reserve(ACC, 'send', NOW)).resolves.toEqual(RECORDED);
      await chmod(statePath(), 0o640);
      await expect(store(fs).load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_UNSAFE'));
    });

    it.each([0o777, 0o720, 0o702])('quota/ writable by others (%o) → blocked', async (mode) => {
      await store().reserve(ACC, 'send', NOW);
      await chmod(quotaDir, mode);
      await expect(store().load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_UNSAFE'));
      await expect(store().reserve(ACC, 'send', NOW)).resolves.toEqual(
        unavailable('QUOTA_STATE_UNSAFE'),
      );
    });

    it.runIf(process.getuid !== undefined)(
      'quota/ or a state of another user → blocked',
      async () => {
        await store().reserve(ACC, 'send', NOW);
        const otherDir = {
          ...fsp,
          lstat: (async (path: string) => {
            const st = await fsp.lstat(path);
            if (path === quotaDir) st.uid += 1;
            return st;
          }) as typeof fsp.lstat,
        } as QuotaFs;
        await expect(store(otherDir).load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_UNSAFE'));
        const otherFile = patchHandles((h) => {
          const stat = h.stat.bind(h);
          h.stat = (async () => {
            const st = await stat();
            st.uid += 1;
            return st;
          }) as typeof h.stat;
        });
        await expect(store(otherFile).load(ACC)).resolves.toEqual(blocked('QUOTA_STATE_UNSAFE'));
      },
    );
  });
});
