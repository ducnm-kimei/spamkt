// S6-11c (invariants 1, 2, 7): campaign realtime fan-out. Part 1 is pure: the throttle, with an
// injected clock. Part 2 runs a real server over the Compose Postgres and Valkey: events are
// PUBLISHed in the relay's shape and the recipients are written by hand from the fixture grants
// (campaign.create / campaign.approve, scope all or branch), never by calling campaignViewWhere.
// Each test uses fresh campaigns, so the per-campaign throttle never coalesces across tests.
// "Not received" is proven with a barrier, never a sleep: a sentinel event for a fresh campaign is
// waited for on createAll (a tenant's events are handled in order by one fan-out), then a marker is
// emitted to each socket's own session (frames of one socket arrive in order).
import { REALTIME_EVENTS } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAMPAIGN_EMIT_WINDOW_MS,
  createThrottle,
  submitOnce,
  type ThrottleClock,
} from '../../src/modules/realtime/campaign-fanout.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import { eventChannel } from '../../src/platform/outbox/relay.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  buildWorld,
  type TenantWorld,
  type World,
} from '../support/permission-world.js';
import {
  bindRealtimeHost,
  connectSocket,
  type RealtimeHarness,
  type Socket,
  startRealtime,
} from '../support/realtime-client.js';
import { config, openSession, type SignedIn } from '../support/session-http.js';

describe('campaign emit throttle (pure, fake clock)', () => {
  function rig() {
    let t = 0;
    const timers: { at: number; fn: () => void; live: boolean }[] = [];
    const clock: ThrottleClock = {
      now: () => t,
      setTimeout: (fn, ms) => {
        const timer = { at: t + ms, fn, live: true };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (h) => {
        (h as { live: boolean }).live = false;
      },
    };
    const advance = (to: number) => {
      for (;;) {
        const next = timers.filter((x) => x.live && x.at <= to).sort((p, q) => p.at - q.at)[0];
        if (next === undefined) break;
        next.live = false;
        t = next.at;
        next.fn();
      }
      t = to;
    };
    const emits: string[] = [];
    const throttle = createThrottle(CAMPAIGN_EMIT_WINDOW_MS, clock, () => undefined);
    const send = (key: string, label: string) =>
      throttle.submit(key, async () => {
        emits.push(`${label}@${t}`);
      });
    return { advance, emits, throttle, send, timers };
  }

  it('a redelivered event inside the window does not replace the pending one', () => {
    const r = rig();
    // Like chat-fanout: an id already emitted is skipped.
    const fannedOut = new Set<string>();
    const fanOut = (id: string) => async () => {
      if (fannedOut.has(id)) return;
      fannedOut.add(id);
      r.emits.push(id);
    };
    const submit = submitOnce(r.throttle, 10);
    void submit('E1', 'c1', fanOut('E1'));
    r.advance(100);
    void submit('E2', 'c1', fanOut('E2'));
    r.advance(500);
    void submit('E1', 'c1', fanOut('E1')); // at-least-once relay redelivers E1
    r.advance(10_000);
    expect(r.emits).toEqual(['E1', 'E2']);
  });

  it('one event emits once at t=0', () => {
    const r = rig();
    void r.send('c1', 'a');
    r.advance(10_000);
    expect(r.emits).toEqual(['a@0']);
    expect(r.throttle.size()).toBe(0);
  });

  it('events at 0.1, 0.5 and 1.9 s: leading, then one trailing at 2.0 s with the latest', () => {
    const r = rig();
    void r.send('c1', 'e0');
    r.advance(100);
    void r.send('c1', 'e1');
    r.advance(500);
    void r.send('c1', 'e2');
    r.advance(1900);
    void r.send('c1', 'e3');
    r.advance(1999);
    expect(r.emits).toEqual(['e0@0']);
    r.advance(2000);
    expect(r.emits).toEqual(['e0@0', 'e3@2000']);
  });

  it('an event at 2.5 s after the trailing emit waits for the window end (4.0 s)', () => {
    const r = rig();
    void r.send('c1', 'e0');
    r.advance(100);
    void r.send('c1', 'e1');
    r.advance(2000);
    r.advance(2500);
    void r.send('c1', 'e2');
    r.advance(3999);
    expect(r.emits).toEqual(['e0@0', 'e1@2000']);
    r.advance(4000);
    expect(r.emits).toEqual(['e0@0', 'e1@2000', 'e2@4000']);
    r.advance(9000);
    expect(r.throttle.size()).toBe(0);
  });

  it('a leading emit is allowed again once the last emit is >= 2000 ms old', () => {
    const r = rig();
    void r.send('c1', 'e0');
    r.advance(2000);
    void r.send('c1', 'e1');
    expect(r.emits).toEqual(['e0@0', 'e1@2000']);
  });

  it('two campaigns throttle independently', () => {
    const r = rig();
    void r.send('c1', 'a0');
    void r.send('c2', 'b0');
    r.advance(100);
    void r.send('c1', 'a1');
    r.advance(2000);
    expect(r.emits).toEqual(['a0@0', 'b0@0', 'a1@2000']);
  });

  it('close() clears the timers and the map', () => {
    const r = rig();
    void r.send('c1', 'a0');
    void r.send('c1', 'a1');
    r.throttle.close();
    expect(r.throttle.size()).toBe(0);
    expect(r.timers.every((x) => !x.live)).toBe(true);
    r.advance(10_000);
    expect(r.emits).toEqual(['a0@0']);
  });
});

const redis = new Redis(redisOptions(config.redis));
let world: World;
let a: TenantWorld;
let b: TenantWorld;
let h: RealtimeHarness;
const users: Record<string, string> = {};
const sessions = new Map<string, SignedIn>();
type Got = { event: string; payload: Record<string, unknown> };
interface Conn {
  key: string;
  socket: Socket;
  sid: string;
  tenantId: string;
  got: Got[];
}
let conns: Conn[] = [];
let account = '';
let segment = '';
const CHANGED = REALTIME_EVENTS.campaignChanged;

async function publish(tenantId: string, type: string, data: unknown) {
  const message = { eventId: uuidv7(), tenantId, type, version: 1, data };
  await redis.publish(eventChannel(tenantId, type), JSON.stringify(message));
}
/** A draft campaign of branch q1 in tenant a. */
async function newCampaign(): Promise<string> {
  const id = uuidv7();
  await asOwnerTenant(a.tenantId, (c) =>
    c.query(
      `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by)
       VALUES ($1, $2, $3, $4, 'PRIVATE-NAME', $5, 'PRIVATE-TEXT', $6)`,
      [id, a.tenantId, a.q1, account, segment, users.createAll],
    ),
  );
  return id;
}
const ofCampaign = (key: string, id: string) => got(key).filter((g) => g.payload.campaignId === id);
async function until(check: () => boolean) {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error('not reached yet');
    },
    { timeout: 10_000, interval: 5 },
  );
}
/** Every earlier event of tenant a was handled, then every socket's frames before now arrived. */
async function settle() {
  const sentinel = await newCampaign();
  await publish(a.tenantId, 'campaign.status_changed', { campaignId: sentinel });
  await until(() => ofCampaign('createAll', sentinel).length === 1);
  for (const c of conns) {
    const seen = () => c.got.filter((g) => g.event === REALTIME_EVENTS.resync).length;
    const before = seen();
    h.server.emitToSessions(c.tenantId, [c.sid], REALTIME_EVENTS.resync, {});
    await until(() => seen() > before);
  }
}
const got = (key: string) =>
  conns.find((c) => c.key === key)!.got.filter((g) => g.event === CHANGED);

beforeAll(async () => {
  world = await buildWorld(bindRealtimeHost);
  ({ a, b } = world);
  const roles = {
    createAll: [{ permission: 'campaign.create', scope: 'all' }],
    approveAll: [{ permission: 'campaign.approve', scope: 'all' }],
    approveQ1: [{ permission: 'campaign.approve', scope: 'branch' }],
    createQ3: [{ permission: 'campaign.create', scope: 'branch' }],
    none: [{ permission: 'customer.view', scope: 'assigned' }],
    downgraded: [{ permission: 'campaign.create', scope: 'all' }],
  } as const;
  const loc = { createQ3: 'q3' } as Record<string, 'q1' | 'q3'>;
  for (const [key, grants] of Object.entries(roles)) {
    const roleId = await addRoleWithGrants(a, [...grants]);
    users[key] = await addRoleHolder(a, roleId, loc[key] ?? 'q1');
  }
  users.foreign = await addStaff(b, [{ loc: 'chain', role: 'owner' }]);
  account = uuidv7();
  segment = uuidv7();
  await asOwnerTenant(a.tenantId, async (c) => {
    await c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, lifecycle, desired_state)
       VALUES ($1, $2, $3, 'zalo_personal', 'active', 'running')`,
      [account, a.tenantId, a.q1],
    );
    await c.query(
      `INSERT INTO segments (id, tenant_id, branch_id, name, filter, filter_version, created_by)
       VALUES ($1, $2, $3, 'S', '{}'::jsonb, 1, $4)`,
      [segment, a.tenantId, a.q1, users.createAll],
    );
  });
  for (const [key, id] of Object.entries(users))
    sessions.set(key, await openSession(key === 'foreign' ? b.tenantId : a.tenantId, id));
  h = await startRealtime({ realtime: { sweepMs: 3_600_000 } });
}, 120_000);
beforeEach(async () => {
  conns = [];
  for (const [key, s] of sessions) {
    const t = key === 'foreign' ? b : a;
    const socket = await connectSocket(h.port, t.host, s.token);
    const c: Conn = { key, socket, sid: s.sid, tenantId: t.tenantId, got: [] };
    socket.onAny((event: string, payload: Record<string, unknown>) =>
      c.got.push({ event, payload }),
    );
    conns.push(c);
  }
});
afterAll(async () => {
  await h?.app.close();
  redis.disconnect();
  await closeDatabase();
});

describe('campaign.changed recipients', () => {
  it.each(['campaign.status_changed', 'campaign.progress'])(
    '%s reaches create/approve in scope with { campaignId, status } only',
    async (type) => {
      const id = await newCampaign();
      await publish(a.tenantId, type, { campaignId: id, from: 'draft', to: 'draft' });
      const reached = ['createAll', 'approveAll', 'approveQ1', 'downgraded'];
      await until(() => reached.every((key) => ofCampaign(key, id).length > 0));
      await settle();
      for (const key of reached)
        expect(
          ofCampaign(key, id).map((g) => g.payload),
          key,
        ).toEqual([{ campaignId: id, status: 'draft' }]);
      for (const key of ['createQ3', 'none', 'foreign']) expect(got(key), key).toHaveLength(0);
      expect(JSON.stringify(conns.map((c) => c.got))).not.toContain('PRIVATE');
    },
  );

  it('a role downgraded just before the emit gets nothing', async () => {
    const roleId = await addRoleWithGrants(a, [{ permission: 'customer.view', scope: 'assigned' }]);
    await asOwnerTenant(a.tenantId, (c) =>
      c.query(`UPDATE user_branch_roles SET role_id = $2 WHERE user_id = $1`, [
        users.downgraded,
        roleId,
      ]),
    );
    const id = await newCampaign();
    await publish(a.tenantId, 'campaign.progress', { campaignId: uuidv7() });
    await publish(a.tenantId, 'campaign.progress', { campaignId: id });
    await until(() => ofCampaign('createAll', id).length === 1);
    await settle();
    expect(got('downgraded')).toHaveLength(0);
    expect(ofCampaign('createAll', id)).toHaveLength(1);
  });

  it('a campaign that is gone reaches nobody', async () => {
    const gone = uuidv7();
    await publish(a.tenantId, 'campaign.status_changed', { campaignId: gone });
    await settle();
    for (const c of conns) expect(ofCampaign(c.key, gone), c.key).toHaveLength(0);
  });
});
