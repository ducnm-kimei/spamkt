// S15-15c: the scheduled contact sync with a fake DB, a fake supervisor request and a fake clock.
import { describe, expect, it } from 'vitest';
import {
  collectContacts,
  type ContactGroup,
  type ContactSnapshot,
  type ContactUser,
} from '../channel/contacts.js';
import type { ContactsResult, GroupHistoryResult } from '../session/ipc.js';
import { ContactSync, GROUP_HISTORY_PER_RUN, type ContactQueries } from './contact-sync.js';

const TENANT = '0199c000-0000-7000-8000-000000000001';
const ACCOUNT = '0199c000-0000-7000-8000-0000000000a1';
const SCOPE = { tenantId: TENANT, channelAccountId: ACCOUNT };
const T0 = Date.UTC(2026, 11, 12, 3, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PRIVATE_NAME = 'Chị Lan Spa';
const PRIVATE_GLOBAL = 'PRIVATEGLOBAL99';
const PRIVATE_AVATAR = 'PRIVATEAVATAR77';

const user = (i: number): ContactUser => ({
  kind: 'user',
  externalId: `9${String(i).padStart(18, '0')}`,
  displayName: PRIVATE_NAME,
  globalId: `${PRIVATE_GLOBAL}${i}`,
  isFriend: true,
  avatarUrl: i % 2 === 1 ? `https://s120-ava-talk.zadn.vn/${PRIVATE_AVATAR}${i}.jpg` : null,
});
const group = (i: number): ContactGroup => ({
  kind: 'group',
  externalId: `7${String(i).padStart(18, '0')}`,
  displayName: PRIVATE_NAME,
  memberCount: 12,
  avatarUrl: null,
});
const snapshot = (o: Partial<ContactSnapshot> = {}): ContactSnapshot => ({
  users: [user(1), user(2)],
  groups: [group(1)],
  usersComplete: true,
  groupsComplete: true,
  dropped: 0,
  ...o,
});

function setup(
  o: {
    result?: ContactsResult;
    failChunk?: number;
    failEveryChunk?: number;
    /** S15-15d: group external ids never pulled; `history` answers each pull (default ok, 5). */
    toPull?: string[];
    history?: (groupId: string) => GroupHistoryResult;
    /** Orders the pending groups per groupsToPull call (the SQL picks at random); default as is. */
    pick?: (pending: string[], call: number) => string[];
    /** S26-01: the answer of `syncAvatars` per call (1-based); default: every row written. */
    avatarResult?: (call: number, rows: number) => number | null;
  } = {},
) {
  let now = T0;
  const timers: { due: number; fn: () => void; id: number }[] = [];
  let nextId = 0;
  const scheduler = {
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++nextId;
      timers.push({ due: now + ms, fn, id });
      return id;
    },
    clearTimeout: (handle: unknown) => {
      const i = timers.findIndex((t) => t.id === handle);
      if (i >= 0) timers.splice(i, 1);
    },
  };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.due - b.due);
      const next = timers[0];
      if (!next || next.due > end) break;
      timers.shift();
      now = next.due;
      next.fn();
      await settle();
    }
    now = end;
    await settle();
  };
  // The DB as last_synced_at per contact, plus every call.
  const rows = new Map<string, { kind: string; lastSyncedAt: number; goneAt: number | null }>();
  const upserts: number[] = [];
  const gone: string[] = [];
  let upsertCalls = 0;
  // S26-01: `<withTenant call>:<what>` in call order, and what syncAvatars received.
  let tenantCall = 0;
  const events: string[] = [];
  const avatarRows: { kind: string; externalId: string; avatarUrl: string | null }[][] = [];
  // S15-15d: the groups never pulled, by row id = `row-<externalId>`, and every history call.
  const unpulled = new Set(o.toPull ?? []);
  const marked: string[] = [];
  const pullLimits: number[] = [];
  const pulls: { groupId: string; at: number }[] = [];
  const queries: ContactQueries = {
    groupsToPull: async (_id, limit) => {
      pullLimits.push(limit);
      const pending = [...unpulled];
      return (o.pick ? o.pick(pending, pullLimits.length) : pending)
        .slice(0, limit)
        .map((externalId) => ({ id: `row-${externalId}`, externalId }));
    },
    markHistoryPulled: async (id) => {
      marked.push(id);
      return unpulled.delete(id.slice('row-'.length)) ? 1 : 0;
    },
    lastContactSync: async () => {
      const max = Math.max(...[...rows.values()].map((r) => r.lastSyncedAt));
      return Number.isFinite(max) ? new Date(max) : null;
    },
    upsertContacts: async (_id, syncAt, chunk) => {
      upsertCalls++;
      events.push(`${tenantCall}:upsert`);
      if (o.failChunk === upsertCalls || (o.failEveryChunk && upsertCalls % o.failEveryChunk === 0))
        throw new Error('DB_FAILED');
      upserts.push(chunk.length);
      for (const c of chunk)
        rows.set(`${c.kind}:${c.externalId}`, {
          kind: c.kind,
          lastSyncedAt: syncAt.getTime(),
          goneAt: null,
        });
      return chunk.length;
    },
    syncAvatars: async (_id, avatarChunk) => {
      events.push(`${tenantCall}:avatars`);
      avatarRows.push([...avatarChunk]);
      const result = o.avatarResult?.(avatarRows.length, avatarChunk.length);
      return result === undefined ? avatarChunk.length : result;
    },
    markContactsGone: async (_id, kind, syncAt) => {
      gone.push(kind);
      let n = 0;
      for (const r of rows.values())
        if (r.kind === kind && r.lastSyncedAt < syncAt.getTime() && r.goneAt === null) {
          r.goneAt = syncAt.getTime();
          n++;
        }
      return n;
    },
  };
  const tenants: string[] = [];
  const db = {
    withTenant: async <T>(tenantId: string, fn: (q: ContactQueries) => Promise<T>) => {
      tenants.push(tenantId);
      tenantCall++;
      return fn(queries);
    },
  };
  const requests: unknown[] = [];
  let pending: PromiseWithResolvers<ContactsResult> | null = null;
  const holdRequests = { on: false };
  const request = (scope: typeof SCOPE): Promise<ContactsResult> => {
    requests.push(scope);
    if (holdRequests.on) {
      pending = Promise.withResolvers<ContactsResult>();
      return pending.promise;
    }
    return Promise.resolve(o.result ?? { ok: true, snapshot: snapshot() });
  };
  const logs: { level: string; msg: string; fields: unknown }[] = [];
  const log = {
    info: (msg: string, fields?: unknown) => void logs.push({ level: 'info', msg, fields }),
    warn: (msg: string, fields?: unknown) => void logs.push({ level: 'warn', msg, fields }),
  };
  const groupHistory = async (scope: typeof SCOPE, groupId: string) => {
    expect(scope).toEqual(SCOPE);
    pulls.push({ groupId, at: now });
    return o.history?.(groupId) ?? { ok: true as const, count: 5 };
  };
  const sync = new ContactSync({
    db,
    request,
    groupHistory,
    log,
    now: () => now,
    timers: scheduler,
  });
  return {
    sync,
    advance,
    rows,
    upserts,
    events,
    avatarRows,
    gone,
    tenants,
    requests,
    logs,
    holdRequests,
    timers,
    resolve: (r: ContactsResult) => pending!.resolve(r),
    unpulled,
    marked,
    pullLimits,
    pulls,
  };
}
// A macrotask turn drains every microtask the fake DB and request chain queued.
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

describe('ContactSync', () => {
  it('syncs on the first connected: rows upserted, unseen rows of complete kinds marked gone', async () => {
    const s = setup();
    s.rows.set('user:old', { kind: 'user', lastSyncedAt: T0 - 2 * DAY, goneAt: null });
    s.rows.set('group:old', { kind: 'group', lastSyncedAt: T0 - 2 * DAY, goneAt: null });
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toEqual([SCOPE]);
    expect(s.upserts).toEqual([3]);
    expect(s.gone.sort()).toEqual(['group', 'user']);
    expect(s.rows.get('user:old')?.goneAt).toBe(T0);
    expect(s.rows.get('group:old')?.goneAt).toBe(T0);
    expect(new Set(s.tenants)).toEqual(new Set([TENANT]));
    expect(s.logs).toEqual([
      {
        level: 'info',
        msg: 'contacts.synced',
        fields: {
          tenantId: TENANT,
          channelAccountId: ACCOUNT,
          users: 2,
          groups: 1,
          dropped: 0,
          aliases: 0,
          withNumber: 0,
          aliasesIncomplete: false,
          usersComplete: true,
          groupsComplete: true,
          gone: 2,
          avatars: 3,
          avatarsFailed: 0,
        },
      },
    ]);
  });

  describe('avatars (S26-01)', () => {
    it('syncs each 500-row chunk right after its upsert, in the same withTenant call', async () => {
      const users = Array.from({ length: 1201 }, (_, i) => user(i));
      const s = setup({ result: { ok: true, snapshot: snapshot({ users, groups: [] }) } });
      await s.sync.onConnected(SCOPE);
      expect(s.upserts).toEqual([500, 500, 201]);
      expect(s.avatarRows.map((c) => c.length)).toEqual([500, 500, 201]);
      const writes = s.events.filter((e) => !e.endsWith('gone'));
      // Call 1 is the last-sync lookup; each chunk then gets its own withTenant call.
      expect(writes).toEqual([
        '2:upsert',
        '2:avatars',
        '3:upsert',
        '3:avatars',
        '4:upsert',
        '4:avatars',
      ]);
      expect(s.avatarRows[0]?.[1]).toEqual({
        kind: 'user',
        externalId: user(1).externalId,
        avatarUrl: user(1).avatarUrl,
      });
      expect(s.avatarRows[0]?.[0]?.avatarUrl).toBeNull();
    });

    it('treats a null result as best effort: counted, never a failure, same retry and lastRun', async () => {
      const s = setup({ avatarResult: () => null });
      await s.sync.onConnected(SCOPE);
      expect(s.gone.sort()).toEqual(['group', 'user']);
      expect(s.logs).toHaveLength(1);
      expect(s.logs[0]).toMatchObject({
        level: 'info',
        msg: 'contacts.synced',
        fields: { avatars: 0, avatarsFailed: 1 },
      });
      expect(s.logs.some((l) => l.msg === 'contacts.sync_failed')).toBe(false);
      await s.sync.onConnected(SCOPE);
      expect(s.requests).toHaveLength(1); // the normal interval guard holds: no retry
    });

    it('counts written rows and failed chunks across chunks', async () => {
      const users = Array.from({ length: 600 }, (_, i) => user(i));
      const s = setup({
        result: { ok: true, snapshot: snapshot({ users, groups: [] }) },
        avatarResult: (call, rows) => (call === 1 ? null : rows),
      });
      await s.sync.onConnected(SCOPE);
      expect(s.logs[0]).toMatchObject({ fields: { avatars: 100, avatarsFailed: 1 } });
    });

    it('logs counts only: no avatar URL', async () => {
      const s = setup();
      await s.sync.onConnected(SCOPE);
      const text = JSON.stringify(s.logs);
      for (const secret of [PRIVATE_AVATAR, 'zadn.vn', 'https://'])
        expect(text).not.toContain(secret);
    });
  });

  it('retries 10 min after busy (a phone sync holds the slot), not after a stop', async () => {
    const s = setup({ result: { ok: false, code: 'busy' } });
    void s.sync.onConnected(SCOPE);
    await s.advance(0);
    expect(s.requests).toHaveLength(1);
    await s.advance(10 * MIN);
    expect(s.requests).toHaveLength(2);
    s.sync.onStopped(SCOPE);
    await s.advance(HOUR);
    expect(s.requests).toHaveLength(2);
  });

  it('skips a connected 30 min after a sync, runs one 61 min after', async () => {
    const s = setup();
    await s.sync.onConnected(SCOPE);
    await s.advance(30 * MIN);
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toHaveLength(1);
    await s.advance(31 * MIN);
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toHaveLength(2);
  });

  it('runs one request for two connected events while one is in flight', async () => {
    const s = setup();
    s.holdRequests.on = true;
    const first = s.sync.onConnected(SCOPE);
    await settle();
    const second = s.sync.onConnected(SCOPE);
    await settle();
    expect(s.requests).toHaveLength(1);
    s.resolve({ ok: true, snapshot: snapshot() });
    await Promise.all([first, second]);
    expect(s.requests).toHaveLength(1);
    expect(s.upserts).toEqual([3]);
  });

  it('does not request a snapshot when the account stops during the last-sync read', async () => {
    const s = setup();
    const pending = s.sync.onConnected(SCOPE);
    s.sync.onStopped(SCOPE);
    await pending;
    expect(s.requests).toEqual([]);
    expect(s.timers).toEqual([]);
  });

  it('throttles empty snapshots in memory and isolates each account', async () => {
    const s = setup({ result: { ok: true, snapshot: snapshot({ users: [], groups: [] }) } });
    const other = { ...SCOPE, channelAccountId: '0199c000-0000-7000-8000-0000000000b2' };
    await s.sync.onConnected(SCOPE);
    await s.sync.onConnected(SCOPE);
    await s.sync.onConnected(other);
    expect(s.requests).toEqual([SCOPE, other]);
  });

  it('clears the last-run cache when an account stops', async () => {
    const s = setup({
      result: {
        ok: true,
        snapshot: snapshot({ users: [], groups: [], usersComplete: false, groupsComplete: false }),
      },
    });
    await s.sync.onConnected(SCOPE);
    s.sync.onStopped({ ...SCOPE, channelAccountId: ACCOUNT.toUpperCase() });
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toHaveLength(2);
  });

  it('clears retry bypasses when an account stops so a restart reads the stored timestamp', async () => {
    const s = setup({
      failChunk: 2,
      result: {
        ok: true,
        snapshot: snapshot({ users: Array.from({ length: 600 }, (_, i) => user(i)), groups: [] }),
      },
    });
    await s.sync.onConnected(SCOPE);
    s.sync.onStopped(SCOPE);
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toHaveLength(1);
  });

  it.each([false, true])(
    'does not restore stopped-account caches after a late run (write fails: %s)',
    async (writeFails) => {
      const s = setup(writeFails ? { failChunk: 2 } : {});
      s.holdRequests.on = true;
      const pending = s.sync.onConnected(SCOPE);
      await settle();
      s.sync.onStopped(SCOPE);
      s.holdRequests.on = false;
      s.resolve({
        ok: true,
        snapshot: snapshot({
          users: writeFails ? Array.from({ length: 600 }, (_, i) => user(i)) : [],
          groups: [],
          usersComplete: false,
          groupsComplete: false,
        }),
      });
      await pending;
      await s.sync.onConnected(SCOPE);
      expect(s.requests).toHaveLength(writeFails ? 1 : 2);
    },
  );

  it('marks no user gone when the user listing is incomplete; groups still', async () => {
    const s = setup({ result: { ok: true, snapshot: snapshot({ usersComplete: false }) } });
    await s.sync.onConnected(SCOPE);
    expect(s.gone).toEqual(['group']);
  });

  it.each([
    { label: 'empty', page: [] },
    { label: 'all invalid', page: [null, { userId: 'bad/id' }] },
    { label: 'partially invalid', page: [{ userId: 'valid-user', isFr: 1 }, null] },
  ])('preserves stored users and groups when the SDK returns $label listings', async ({ page }) => {
    const collected = await collectContacts(
      {
        friendsPage: async () => page,
        groupIds: async () => ({ gridVerMap: {} }),
        groupInfo: async () => ({ gridInfoMap: {} }),
      },
      { sleep: async () => undefined },
    );
    const s = setup({ result: { ok: true, snapshot: collected } });
    s.rows.set('user:old', { kind: 'user', lastSyncedAt: T0 - 2 * DAY, goneAt: null });
    s.rows.set('group:old', { kind: 'group', lastSyncedAt: T0 - 2 * DAY, goneAt: null });
    await s.sync.onConnected(SCOPE);
    expect(s.gone).toEqual([]);
    expect(s.rows.get('user:old')?.goneAt).toBeNull();
    expect(s.rows.get('group:old')?.goneAt).toBeNull();
  });

  it.each([1, 2])(
    'limits consecutive retry bypasses when every %i chunk fails',
    async (failEveryChunk) => {
      const users = Array.from({ length: 600 }, (_, i) => user(i));
      const s = setup({
        failEveryChunk,
        result: { ok: true, snapshot: snapshot({ users, groups: [] }) },
      });
      const reconnect = async () => {
        await s.sync.onConnected(SCOPE);
      };
      await s.sync.onConnected(SCOPE);
      for (let i = 0; i < 3; i++) await reconnect();
      expect(s.requests).toHaveLength(4); // initial attempt and three bounded retries
      for (let i = 0; i < 5; i++) await reconnect();
      expect(s.requests).toHaveLength(4);
      expect(s.gone).toEqual([]);
      await s.advance(HOUR - 1);
      await reconnect();
      expect(s.requests).toHaveLength(4);
      await s.advance(1);
      await reconnect();
      expect(s.requests).toHaveLength(5);
      for (let i = 0; i < 4; i++) await reconnect();
      expect(s.requests).toHaveLength(8); // a new hourly window has three more retries
    },
  );

  it('marks nothing gone and logs a failure when a chunk write fails; the next trigger retries', async () => {
    const users = Array.from({ length: 600 }, (_, i) => user(i));
    const s = setup({ failChunk: 2, result: { ok: true, snapshot: snapshot({ users }) } });
    await s.sync.onConnected(SCOPE);
    expect(s.gone).toEqual([]);
    expect(s.logs).toEqual([
      {
        level: 'warn',
        msg: 'contacts.sync_failed',
        fields: { tenantId: TENANT, channelAccountId: ACCOUNT, code: 'WRITE_FAILED' },
      },
    ]);
    await s.sync.onConnected(SCOPE); // chunk 1 committed, yet the failed run is retried
    expect(s.requests).toHaveLength(2);
    expect(s.gone.sort()).toEqual(['group', 'user']);
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toHaveLength(2); // successful retry returns to the normal interval guard
  });

  it.each(['not_connected', 'busy', 'contacts_failed'] as const)(
    'writes nothing for %s and logs the code only',
    async (code) => {
      const s = setup({ result: { ok: false, code } });
      await s.sync.onConnected(SCOPE);
      expect(s.upserts).toEqual([]);
      expect(s.gone).toEqual([]);
      expect(s.logs).toEqual([
        {
          level: 'warn',
          msg: 'contacts.sync_failed',
          fields: { tenantId: TENANT, channelAccountId: ACCOUNT, code },
        },
      ]);
    },
  );

  it('writes 1 201 users in chunks of 500, 500 and 201', async () => {
    const users = Array.from({ length: 1201 }, (_, i) => user(i));
    const s = setup({ result: { ok: true, snapshot: snapshot({ users, groups: [] }) } });
    await s.sync.onConnected(SCOPE);
    expect(s.upserts).toEqual([500, 500, 201]);
  });

  it('runs once per 24 h period while the account runs, never after it stopped', async () => {
    const s = setup();
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toHaveLength(1);
    await s.advance(DAY - MIN);
    expect(s.requests).toHaveLength(1);
    await s.advance(MIN);
    expect(s.requests).toHaveLength(2);
    await s.advance(DAY);
    expect(s.requests).toHaveLength(3);
    s.sync.onStopped(SCOPE);
    await s.advance(3 * DAY);
    expect(s.requests).toHaveLength(3);
    expect(s.timers).toHaveLength(0);
  });

  it('stop() clears every timer and refuses later triggers', async () => {
    const s = setup();
    await s.sync.onConnected(SCOPE);
    await s.sync.stop();
    expect(s.timers).toHaveLength(0);
    await s.advance(2 * DAY);
    await s.sync.onConnected(SCOPE);
    expect(s.requests).toHaveLength(1);
  });

  it('never logs a display name, external id or global id', async () => {
    const s = setup();
    await s.sync.onConnected(SCOPE);
    const text = JSON.stringify(s.logs);
    for (const secret of [PRIVATE_NAME, PRIVATE_GLOBAL, user(1).externalId, group(1).externalId])
      expect(text).not.toContain(secret);
  });

  it.each([
    [{ minIntervalMs: 60_000 }],
    [{ periodMs: HOUR }],
    [{ minIntervalMs: Number.NaN }],
    [{ periodMs: Number.POSITIVE_INFINITY }],
  ])('refuses options that loosen the bounds (%o)', (options) => {
    const deps = {
      db: { withTenant: async () => undefined as never },
      request: async () => ({ ok: false, code: 'busy' }) as const,
      groupHistory: async () => ({ ok: false, code: 'busy' }) as const,
      log: { info: () => undefined, warn: () => undefined },
    };
    expect(() => new ContactSync({ ...deps, ...options })).toThrow(RangeError);
  });

  it('allows intervals longer than the native timer range', async () => {
    const timers: number[] = [];
    const sync = new ContactSync({
      db: { withTenant: async () => null as never },
      request: async () => ({ ok: false, code: 'not_connected' }),
      groupHistory: async () => ({ ok: false, code: 'not_connected' }),
      log: { info: () => undefined, warn: () => undefined },
      minIntervalMs: 2 ** 32,
      periodMs: 2 ** 32,
      timers: { setTimeout: (_fn, ms) => timers.push(ms), clearTimeout: () => undefined },
    });
    await sync.onConnected(SCOPE);
    expect(timers).toEqual([2 ** 31 - 1]);
    await sync.stop();
  });
});

describe('ContactSync group history (S15-15d)', () => {
  const groups = (n: number) => Array.from({ length: n }, (_, i) => group(i + 1).externalId);
  // Each history pull after the first waits 2 s on the fake clock: drive it, then await the run.
  const runWithGaps = async (s: ReturnType<typeof setup>) => {
    const run = s.sync.onConnected(SCOPE);
    for (let i = 0; i < GROUP_HISTORY_PER_RUN; i++) await s.advance(2_000);
    await run;
  };
  const historyLogs = (s: ReturnType<typeof setup>) =>
    s.logs.filter((l) => l.msg === 'contacts.history_pulled');

  it('pulls 3 groups after the snapshot is written, marks each, 2 s apart', async () => {
    const ids = groups(3);
    const s = setup({ toPull: ids });
    await runWithGaps(s);
    expect(s.pulls.map((p) => p.groupId)).toEqual(ids);
    expect(s.pulls.map((p) => p.at - s.pulls[0]!.at)).toEqual([0, 2_000, 4_000]);
    expect(s.marked).toEqual(ids.map((id) => `row-${id}`));
    expect(s.unpulled.size).toBe(0);
    expect(s.pullLimits).toEqual([GROUP_HISTORY_PER_RUN]);
    expect(s.upserts).toEqual([3]); // the snapshot was written before any pull
    expect(historyLogs(s)).toEqual([
      {
        level: 'info',
        msg: 'contacts.history_pulled',
        fields: { tenantId: TENANT, channelAccountId: ACCOUNT, groups: 3, messages: 15, failed: 0 },
      },
    ]);
  });

  it('pulls at most 10 groups per run; the rest wait for the next run', async () => {
    const ids = groups(12);
    const s = setup({ toPull: ids });
    await runWithGaps(s);
    expect(s.pulls.map((p) => p.groupId)).toEqual(ids.slice(0, 10));
    expect([...s.unpulled]).toEqual(ids.slice(10));
  });

  it('pulls nothing on a later run once every group is marked', async () => {
    const s = setup({ toPull: groups(2) });
    await runWithGaps(s);
    expect(s.pulls).toHaveLength(2);
    await s.advance(2 * HOUR);
    await runWithGaps(s);
    expect(s.requests).toHaveLength(2); // the snapshot ran again
    expect(s.pulls).toHaveLength(2); // groupsToPull was empty: no request
    expect(historyLogs(s)).toHaveLength(1); // nothing to pull: nothing logged
  });

  it('marks the others when one group fails; the failed one is retried by the next run', async () => {
    const ids = groups(3);
    const s = setup({
      toPull: ids,
      history: (id) =>
        id === ids[1] ? { ok: false, code: 'group_history_failed' } : { ok: true, count: 2 },
    });
    await runWithGaps(s);
    expect(s.pulls.map((p) => p.groupId)).toEqual(ids);
    expect(s.marked).toEqual([`row-${ids[0]}`, `row-${ids[2]}`]);
    expect([...s.unpulled]).toEqual([ids[1]]);
    expect(historyLogs(s)[0]?.fields).toMatchObject({ groups: 2, messages: 4, failed: 1 });
  });

  it('stops the loop on not_connected: the remaining groups are neither pulled nor marked', async () => {
    const ids = groups(4);
    const s = setup({
      toPull: ids,
      history: (id) =>
        id === ids[1] ? { ok: false, code: 'not_connected' } : { ok: true, count: 1 },
    });
    await runWithGaps(s);
    expect(s.pulls.map((p) => p.groupId)).toEqual(ids.slice(0, 2));
    expect(s.marked).toEqual([`row-${ids[0]}`]);
    expect([...s.unpulled]).toEqual(ids.slice(1));
  });

  // A resync rewrites updated_at of every group and a restart forgets memory, so only the random
  // pick of groupsToPull keeps 10 always-failing groups from starving the 11th (deterministic
  // rotation here instead of real randomness).
  it('does not starve: with 10 always-failing groups the 11th is pulled within a few runs', async () => {
    const ids = groups(11);
    const failing = new Set(ids.slice(0, 10));
    const s = setup({
      toPull: ids,
      history: (id) =>
        failing.has(id) ? { ok: false, code: 'group_history_failed' } : { ok: true, count: 1 },
      // Run 1 draws the 10 failing groups first; run 2 draws another order.
      pick: (pending, call) => (call % 2 === 1 ? pending : [...pending].reverse()),
    });
    await runWithGaps(s);
    expect(s.pulls.map((p) => p.groupId)).toEqual(ids.slice(0, 10));
    expect(s.marked).toEqual([]);
    s.sync.onStopped(SCOPE); // a restart: nothing in memory may be needed to reach the 11th
    await s.advance(2 * HOUR);
    await runWithGaps(s);
    expect(s.pulls.map((p) => p.groupId)).toContain(ids[10]);
    expect(s.marked).toEqual([`row-${ids[10]}`]);
    expect([...s.unpulled]).toEqual(ids.slice(0, 10));
    expect(s.pullLimits.every((l) => l === GROUP_HISTORY_PER_RUN)).toBe(true);
  });

  it('stops before the next pull when the account stops during the gap', async () => {
    const ids = groups(3);
    const s = setup({ toPull: ids });
    const run = s.sync.onConnected(SCOPE);
    await settle();
    expect(s.pulls).toHaveLength(1);
    s.sync.onStopped(SCOPE);
    await s.advance(10_000);
    await run;
    expect(s.pulls).toHaveLength(1);
  });

  it.each([
    { ok: false, code: 'not_connected' },
    { ok: false, code: 'busy' },
    { ok: false, code: 'contacts_failed' },
  ] as const)('pulls no history when the snapshot failed ($code)', async (result) => {
    const s = setup({ result, toPull: groups(2) });
    await runWithGaps(s);
    expect(s.pullLimits).toEqual([]);
    expect(s.pulls).toEqual([]);
  });

  it('pulls no history when the snapshot write failed', async () => {
    const users = Array.from({ length: 600 }, (_, i) => user(i));
    const s = setup({
      failChunk: 2,
      result: { ok: true, snapshot: snapshot({ users }) },
      toPull: groups(2),
    });
    await runWithGaps(s);
    expect(s.pulls).toEqual([]);
  });

  it('logs counts only: no group id, name or row id', async () => {
    const ids = groups(2);
    const s = setup({ toPull: ids });
    await runWithGaps(s);
    const text = JSON.stringify(historyLogs(s));
    for (const secret of [...ids, 'row-', PRIVATE_NAME]) expect(text).not.toContain(secret);
    expect(Object.keys(historyLogs(s)[0]!.fields as object).sort()).toEqual(
      ['channelAccountId', 'failed', 'groups', 'messages', 'tenantId'].sort(),
    );
  });
});
