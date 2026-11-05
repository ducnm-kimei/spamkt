// liveSessionIds (S2-15a), the batch form of isSessionActive, against the real schema as spa_app
// under RLS: for every row of the table, the set contains the session id exactly when
// isSessionActive accepts the same (sub, sid). Plus: malformed ids are dropped, empty input runs no
// query, more than 1 000 pairs is a RangeError. Fresh UUID v7 tenants and users; no table is
// assumed empty.
import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { users } from '../../src/db/schema/index.js';
import {
  createSession,
  isSessionActive,
  LIVE_SESSION_IDS_MAX,
  liveSessionIds,
  revokeSession,
} from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const LONG = { idleSeconds: 3600, absoluteSeconds: 7200 };
type Pair = { sub: string; sid: string };

async function addUser(tenantId: string): Promise<string> {
  const userId = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Lan',
      email: `${userId}@spa.vn`,
      status: 'active',
    }),
  );
  return userId;
}
async function addSession(tenantId: string, userId: string, lifetimes = LONG): Promise<string> {
  const s = await withTenant(tenantId, (tx) =>
    createSession(tx, { userId, refreshTokenDigest: generateRefreshToken().digest }, lifetimes),
  );
  return s.sessionId;
}

interface Row {
  readonly name: string;
  readonly tenantId: string;
  readonly pair: Pair;
  readonly expected: boolean;
}
const rows: Row[] = [];
let tenantA = '';

beforeAll(async () => {
  tenantA = await createTestTenant('Spa live ids A');
  const tenantB = await createTestTenant('Spa live ids B');
  const suspended = await createTestTenant('Spa live ids suspended');
  const cutOff = await createTestTenant('Spa live ids cutoff');
  const [u1, u2, disabled] = [
    await addUser(tenantA),
    await addUser(tenantA),
    await addUser(tenantA),
  ];
  const live = await addSession(tenantA, u1);
  const revoked = await addSession(tenantA, u1);
  await withTenant(tenantA, (tx) => revokeSession(tx, revoked, 'self'));
  const idle = await addSession(tenantA, u1, { idleSeconds: 1, absoluteSeconds: 3600 });
  const absolute = await addSession(tenantA, u1, { idleSeconds: 1, absoluteSeconds: 1 });
  const ofDisabled = await addSession(tenantA, disabled);
  await withTenant(tenantA, (tx) =>
    tx
      .update(users)
      .set({ status: 'disabled', disabledAt: new Date() })
      .where(eq(users.id, disabled)),
  );
  const uS = await addUser(suspended);
  const ofSuspended = await addSession(suspended, uS);
  await setTenantStatus(suspended, 'suspended');
  const uC = await addUser(cutOff);
  const beforeCutoff = await addSession(cutOff, uC);
  await sleep(5);
  await setTenantStatus(cutOff, 'suspended'); // the trigger sets session_cutoff_at
  await setTenantStatus(cutOff, 'active');
  const afterCutoff = await addSession(cutOff, uC);
  const uB = await addUser(tenantB);
  const ofB = await addSession(tenantB, uB);
  await sleep(1_200); // the 1-second lifetimes are over
  const row = (name: string, tenantId: string, sub: string, sid: string, expected: boolean) =>
    rows.push({ name, tenantId, pair: { sub, sid }, expected });
  row('live', tenantA, u1, live, true);
  row('revoked', tenantA, u1, revoked, false);
  row('idle expired', tenantA, u1, idle, false);
  row('absolute expired', tenantA, u1, absolute, false);
  row('user disabled', tenantA, disabled, ofDisabled, false);
  row('tenant suspended', suspended, uS, ofSuspended, false);
  row('created before the cutoff', cutOff, uC, beforeCutoff, false);
  row('created after the cutoff', cutOff, uC, afterCutoff, true);
  row("right sid, another user's sub", tenantA, u2, live, false);
  row("another tenant's session under RLS", tenantA, uB, ofB, false);
  row('the same session in its own tenant', tenantB, uB, ofB, true);
  row('malformed sid', tenantA, u1, 'not-a-uuid', false);
  row('malformed sub', tenantA, 'nobody', live, false);
});
afterAll(closeDatabase);

const activeOne = (tenantId: string, pair: Pair) =>
  withTenant(tenantId, (tx) => isSessionActive(tx, pair)).catch(() => false); // 22P02: not a uuid

describe('liveSessionIds', () => {
  it('agrees with isSessionActive on every row, one pair at a time', async () => {
    for (const row of rows) {
      const ids = await withTenant(row.tenantId, (tx) => liveSessionIds(tx, [row.pair]));
      const active = await activeOne(row.tenantId, row.pair);
      expect([row.name, ids.has(row.pair.sid)]).toEqual([row.name, row.expected]);
      expect([row.name, active]).toEqual([row.name, row.expected]);
    }
  });

  it('answers a batch of one tenant in one call, with the same verdicts', async () => {
    const mine = rows.filter((r) => r.tenantId === tenantA);
    const ids = await withTenant(tenantA, (tx) =>
      liveSessionIds(
        tx,
        mine.map((r) => r.pair),
      ),
    );
    const expected = mine.filter((r) => r.expected).map((r) => r.pair.sid);
    expect([...ids].sort()).toEqual([...new Set(expected)].sort());
  });

  it('runs no query for an empty input or one of malformed pairs only', async () => {
    let queries = 0;
    const counting = (tx: Tx) =>
      new Proxy(tx, {
        get(target, key, receiver) {
          if (key === 'select' || key === 'execute') queries++;
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
    await withTenant(tenantA, async (tx) => {
      expect(await liveSessionIds(counting(tx), [])).toEqual(new Set());
      expect(await liveSessionIds(counting(tx), [{ sub: 'x', sid: 'y' }])).toEqual(new Set());
    });
    expect(queries).toBe(0);
  });

  it(`refuses more than ${LIVE_SESSION_IDS_MAX} pairs with a RangeError`, async () => {
    const many = Array.from({ length: LIVE_SESSION_IDS_MAX + 1 }, () => ({
      sub: uuidv7(),
      sid: uuidv7(),
    }));
    await expect(withTenant(tenantA, (tx) => liveSessionIds(tx, many))).rejects.toBeInstanceOf(
      RangeError,
    );
    const ok = await withTenant(tenantA, (tx) => liveSessionIds(tx, many.slice(1)));
    expect(ok.size).toBe(0);
  });
});
