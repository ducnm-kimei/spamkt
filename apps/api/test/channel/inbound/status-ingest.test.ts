import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { sessionStatusEventSchema, type SessionStatusEvent } from '@spamkt/shared';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { markChannelAccountRemoved } from '../../../src/modules/channel/channel-account.repository.js';
import { asOwnerTenant, setTenantStatus } from '../../support/bare-tenant-fixture.js';
import { events, harness, type IngestFixture } from '../../support/core-ingest.js';
import { platformHealthRow } from '../../support/platform-health.js';

const h = harness();
afterEach(() => h.stop());
afterAll(async () => {
  try {
    await h.cleanup();
  } finally {
    await closeDatabase();
  }
});
async function snapshot(f: IngestFixture) {
  return withTenant(f.tenantId, async (tx) => ({
    account: (
      await tx.execute<{
        session_state: string;
        self_uid: string | null;
        status_changed_at: string;
        last_connected_at: string | null;
        last_probe_at: string | null;
        last_event_at: string | null;
        last_status_at: string | null;
      }>(sql`
      SELECT session_state, self_uid, status_changed_at, last_connected_at, last_probe_at, last_event_at,
        last_status_at
      FROM channel_accounts WHERE id = ${f.channelAccountId}`)
    ).rows[0]!,
    history: (
      await tx.execute<{ to_state: string }>(sql`SELECT to_state FROM channel_account_status_events
      WHERE channel_account_id = ${f.channelAccountId} ORDER BY at`)
    ).rows,
  }));
}
function status(f: IngestFixture, at: string, state: SessionStatusEvent['state'] = 'connected') {
  return sessionStatusEventSchema.parse({ ...f, type: 'status', at, state, lastProbeAt: at });
}
describe('status ingest', () => {
  it.each(['connected', 'taken_over', 'blocked'] as const)(
    'accepts first %s from a slow gateway and orders subsequent events by gateway time',
    async (state) => {
      const f = await h.fixture();
      const at = '2000-01-01T00:00:00.000Z';
      const later = '2000-01-01T00:00:01.000Z';
      const o = h.consume(f);
      await f.fake.inject(status(f, at, state));
      await h.drained(f, o, 1);
      expect((await snapshot(f)).account.session_state).toBe(state);
      await f.fake.inject(status(f, later, 'disconnected'));
      await h.drained(f, o, 2);
      await f.fake.inject(status(f, at, 'connecting'));
      await h.drained(f, o, 3);
      const data = await snapshot(f);
      expect(data.history.map((r) => r.to_state)).toEqual([state, 'disconnected']);
      expect(data.account.session_state).toBe('disconnected');
      expect(Date.parse(data.account.status_changed_at)).toBe(Date.parse(later));
      const outbox = (await events(f)).filter(
        (e) => e.event_type === 'channel_account.status_changed',
      );
      expect(outbox).toHaveLength(2);
      expect(outbox.some((e) => e.payload.at === later)).toBe(true);
    },
  );

  it('records transitions, ignores equal/older timestamps and preserves the gateway uid', async () => {
    let clock = Date.now();
    const f = await h.fixture(() => new Date(clock));
    clock = Date.parse((await snapshot(f)).account.status_changed_at);
    const storedUid = `stored-${uuidv7()}`;
    const foreignUid = `foreign-${uuidv7()}`;
    await asOwnerTenant(f.tenantId, (c) =>
      c.query('UPDATE channel_accounts SET self_uid = $2 WHERE id = $1', [
        f.channelAccountId,
        storedUid,
      ]),
    );
    const outcomes = h.consume(f);
    // Advance from the database timestamp; FakeChannel's default clock is fixed in the past.
    let count = 0;
    for (const state of ['connecting', 'connected', 'disconnected'] as const) {
      clock += 1000;
      await f.fake.setState(state);
      await h.drained(f, outcomes, ++count);
    }
    const initial = await snapshot(f);
    expect(initial.history.map((r) => r.to_state)).toEqual([
      'connecting',
      'connected',
      'disconnected',
    ]);
    expect(Date.parse(initial.account.last_connected_at!)).toBe(clock - 1000);
    // Raw SQL timestamps use PostgreSQL's format; event contracts require zoned ISO instants.
    const previous = new Date(initial.account.status_changed_at).toISOString();
    const newer = new Date(Date.parse(previous) + 1000).toISOString();
    await f.fake.inject({ ...status(f, newer, 'disconnected'), selfUid: foreignUid });
    await h.drained(f, outcomes, 4);
    await f.fake.inject(status(f, previous, 'connected'));
    await h.drained(f, outcomes, 5);
    const data = await snapshot(f);
    expect(data.history).toHaveLength(3);
    expect(data.account.session_state).toBe('disconnected');
    // Same state (S2-21e): "since" stays; the guard is last_status_at (= newer), so the older
    // `connected` above lost.
    expect(Date.parse(data.account.status_changed_at)).toBe(Date.parse(previous));
    expect(Date.parse(data.account.last_status_at!)).toBe(Date.parse(newer));
    expect(Date.parse(data.account.last_probe_at!)).toBe(Date.parse(newer));
    expect(data.account.self_uid).toBe(storedUid);
    const probe = new Date(Date.parse(newer) + 1000).toISOString();
    await f.fake.inject({ ...status(f, newer, 'connected'), lastProbeAt: probe });
    await h.drained(f, outcomes, 6);
    const equal = await snapshot(f);
    expect(equal.account.session_state).toBe('disconnected');
    expect(Date.parse(equal.account.status_changed_at)).toBe(Date.parse(previous));
    expect(Date.parse(equal.account.last_probe_at!)).toBe(Date.parse(probe));
    expect(equal.history).toHaveLength(3);
    expect(
      (await events(f)).filter((e) => e.event_type === 'channel_account.status_changed'),
    ).toHaveLength(3);
    expect(h.logs.join('')).toContain('SELF_UID_MISMATCH');
    expect(h.logs.join('')).not.toContain(foreignUid);
    expect(h.logs.join('')).not.toContain(storedUid);
  });
  // S2-21e: the gateway streams a same-state status after every liveness probe (S2-21a).
  it('same-state probes keep "since" and "connected since"; older entries still lose', async () => {
    const f = await h.fixture();
    const base = Date.now() + 60_000;
    const at = (s: number) => new Date(base + s * 1000).toISOString();
    const o = h.consume(f);
    // First status equal to the default state and reason: applied, "since" stays the creation,
    // and the guard is initialized from it.
    const created = (await snapshot(f)).account.status_changed_at;
    await f.fake.inject({ ...status(f, at(0), 'qr_required'), reason: null });
    await h.drained(f, o, 1);
    let row = (await snapshot(f)).account;
    expect(row.status_changed_at).toBe(created);
    expect(Date.parse(row.last_status_at!)).toBe(Date.parse(at(0)));
    await f.fake.inject(status(f, at(-1), 'connecting')); // older than the applied one: dropped
    await h.drained(f, o, 2);
    expect((await snapshot(f)).account.session_state).toBe('qr_required');
    await f.fake.inject(status(f, at(1), 'connected'));
    await h.drained(f, o, 3);
    for (const [i, s] of [60, 120, 180].entries()) {
      await f.fake.inject(status(f, at(s), 'connected'));
      await h.drained(f, o, 4 + i);
    }
    row = (await snapshot(f)).account;
    expect(row.session_state).toBe('connected');
    expect(Date.parse(row.status_changed_at)).toBe(Date.parse(at(1)));
    expect(Date.parse(row.last_connected_at!)).toBe(Date.parse(at(1)));
    expect(Date.parse(row.last_probe_at!)).toBe(Date.parse(at(180)));
    expect(Date.parse(row.last_status_at!)).toBe(Date.parse(at(180)));
    // A drop between two probes arriving late (another writer, a replay) never wins.
    await f.fake.inject({ ...status(f, at(90), 'disconnected'), reason: 'listener_closed' });
    await h.drained(f, o, 7);
    row = (await snapshot(f)).account;
    expect(row.session_state).toBe('connected');
    expect(Date.parse(row.status_changed_at)).toBe(Date.parse(at(1)));
    // A real drop then a reconnect: both move again.
    await f.fake.inject({ ...status(f, at(181), 'disconnected'), reason: 'listener_closed' });
    await h.drained(f, o, 8);
    await f.fake.inject(status(f, at(200), 'connected'));
    await h.drained(f, o, 9);
    const data = await snapshot(f);
    expect(Date.parse(data.account.status_changed_at)).toBe(Date.parse(at(200)));
    expect(Date.parse(data.account.last_connected_at!)).toBe(Date.parse(at(200)));
    expect(data.history.map((r) => r.to_state)).toEqual(['connected', 'disconnected', 'connected']);
    expect(
      (await events(f)).filter((e) => e.event_type === 'channel_account.status_changed'),
    ).toHaveLength(3);
  });

  it('leaves removed account status untouched and processes suspended tenants', async () => {
    const removed = await h.fixture();
    await withTenant(removed.tenantId, (tx) =>
      tx.execute(sql`UPDATE channel_accounts
      SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now() WHERE id = ${removed.channelAccountId}`),
    );
    const before = await snapshot(removed);
    const o = h.consume(removed);
    await removed.fake.inject(status(removed, new Date(Date.now() + 1000).toISOString()));
    await h.drained(removed, o, 1);
    expect(await snapshot(removed)).toEqual(before);
    expect(await events(removed)).toHaveLength(0);
    expect(h.logs.join('')).toContain('ACCOUNT_REMOVED');
    const suspended = await h.fixture();
    await setTenantStatus(suspended.tenantId, 'suspended');
    const os = h.consume(suspended);
    await suspended.fake.inject(status(suspended, new Date(Date.now() + 1000).toISOString()));
    await h.drained(suspended, os, 1);
    expect((await snapshot(suspended)).account.session_state).toBe('connected');
  });
  it('only advances last_event_at, including invalid envelope timestamp fallback', async () => {
    const f = await h.fixture();
    const o = h.consume(f);
    const newer = new Date(Date.now() + 1000).toISOString();
    const older = new Date(Date.now() - 1000).toISOString();
    await f.streams.appendRaw(f, { listener: 'message', payload: {}, receivedAt: newer });
    await h.drained(f, o, 1);
    await f.streams.appendRaw(f, { listener: 'message', payload: {}, receivedAt: older });
    await h.drained(f, o, 2);
    expect(Date.parse((await snapshot(f)).account.last_event_at!)).toBe(Date.parse(newer));
    const other = await h.fixture();
    const oo = h.consume(other);
    const raw = await other.streams.appendRaw(other, {
      listener: 'message',
      payload: {},
      receivedAt: 'invalid',
    });
    await h.drained(other, oo, 1);
    expect(Date.parse((await snapshot(other)).account.last_event_at!)).toBe(
      Number(raw.id.split('-')[0]),
    );
  });
});

// S2-18b, Q-25 (b), erd.md decision 15: every status write syncs the platform copy in its
// transaction; the copy is read back as spa_platform.
describe('status ingest platform health copy', () => {
  it('follows state changes, probe-only replays and same-state reasons, per tenant', async () => {
    const f = await h.fixture();
    const other = await h.fixture();
    const otherBefore = await platformHealthRow(other.channelAccountId);
    expect(otherBefore).toMatchObject({ accountTenantId: other.tenantId });
    // Recent instants: recent_drops only keeps drops of the last 24 hours (of now()).
    const base = Date.now() - 60_000;
    const at = (s: number) => new Date(base + s * 1000).toISOString();
    const o = h.consume(f);
    await f.fake.inject(status(f, at(1), 'connecting'));
    await h.drained(f, o, 1);
    expect((await platformHealthRow(f.channelAccountId))?.sessionState).toBe('connecting');
    await f.fake.inject(status(f, at(2), 'connected'));
    await h.drained(f, o, 2);
    await f.fake.inject({
      ...status(f, at(3), 'disconnected'),
      reason: 'listener_closed',
      closeCode: 1006,
    });
    await h.drained(f, o, 3);
    expect(await platformHealthRow(f.channelAccountId)).toMatchObject({
      accountTenantId: f.tenantId,
      kind: 'zalo_personal',
      sessionState: 'disconnected',
      statusReason: 'listener_closed',
      closeCode: 1006,
      statusChangedAt: Date.parse(at(3)),
      lastProbeAt: Date.parse(at(3)),
      recentDrops: [Date.parse(at(3))],
    });
    // Older event: the probe-only branch advances last_probe_at on both tables, nothing else.
    await f.fake.inject({ ...status(f, at(2), 'connected'), lastProbeAt: at(10) });
    await h.drained(f, o, 4);
    expect(Date.parse((await snapshot(f)).account.last_probe_at!)).toBe(Date.parse(at(10)));
    expect(await platformHealthRow(f.channelAccountId)).toMatchObject({
      sessionState: 'disconnected',
      statusReason: 'listener_closed',
      statusChangedAt: Date.parse(at(3)),
      lastProbeAt: Date.parse(at(10)),
    });
    // Same state, newer instant, NEW reason: a change (S2-21e): history row, outbox event and
    // "since" move, so owner alerts come back; not a drop.
    await f.fake.inject({
      ...status(f, at(11), 'disconnected'),
      reason: 'probe_timeout',
      closeCode: null,
    });
    await h.drained(f, o, 5);
    expect(await platformHealthRow(f.channelAccountId)).toMatchObject({
      sessionState: 'disconnected',
      statusReason: 'probe_timeout',
      closeCode: null,
      statusChangedAt: Date.parse(at(11)),
      lastProbeAt: Date.parse(at(11)),
      recentDrops: [Date.parse(at(3))],
    });
    expect((await snapshot(f)).history.map((r) => r.to_state)).toEqual([
      'connecting',
      'connected',
      'disconnected',
      'disconnected',
    ]);
    // The same state and reason again (the next probe): nothing new, "since" stays.
    await f.fake.inject({
      ...status(f, at(12), 'disconnected'),
      reason: 'probe_timeout',
      closeCode: null,
    });
    await h.drained(f, o, 6);
    expect(await platformHealthRow(f.channelAccountId)).toMatchObject({
      statusChangedAt: Date.parse(at(11)),
      lastProbeAt: Date.parse(at(12)),
    });
    expect(
      (await events(f)).filter((e) => e.event_type === 'channel_account.status_changed'),
    ).toHaveLength(4);
    expect(await platformHealthRow(other.channelAccountId)).toEqual(otherBefore);
  });

  it('keeps no row for a removed account, even when a status event arrives', async () => {
    const f = await h.fixture();
    expect(await platformHealthRow(f.channelAccountId)).toMatchObject({
      sessionState: 'qr_required',
    });
    expect(
      await withTenant(f.tenantId, (tx) => markChannelAccountRemoved(tx, f.channelAccountId)),
    ).toBe(1);
    expect(await platformHealthRow(f.channelAccountId)).toBeUndefined();
    const o = h.consume(f);
    await f.fake.inject(status(f, new Date(Date.now() + 1000).toISOString()));
    await h.drained(f, o, 1);
    expect(h.logs.join('')).toContain('ACCOUNT_REMOVED');
    expect(await platformHealthRow(f.channelAccountId)).toBeUndefined();
  });
});
