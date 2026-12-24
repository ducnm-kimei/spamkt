// S11-02b: real spa_app/RLS, synthetic envelopes and digests; no external services.
import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  findReusableLookup,
  VERIFIED_UID_MAX_AGE_DAYS,
} from '../../src/modules/portal/auth/customer-proof.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);
const tables = ['customer_verification_codes', 'customer_verification_tickets'] as const;
async function world() {
  const tenantId = await createTestTenant(`Proofs ${uuidv7()}`);
  const [customerId, userId, senderId, branchId, accountId] = [
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
    uuidv7(),
  ];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO customers (id,tenant_id,source) VALUES (${customerId},${tenantId},'manual')`,
    );
    await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email,status)
      VALUES (${userId},${tenantId},'Synthetic owner',${`${userId}@example.test`},'active')`);
    await tx.execute(
      sql`INSERT INTO branches (id,tenant_id,name) VALUES (${branchId},${tenantId},'Synthetic branch')`,
    );
    expect(
      await createChannelAccount(
        tx,
        { id: senderId, tenantId, branchId, kind: 'zalo_personal', createdBy: userId },
        1,
      ),
    ).toEqual({ ok: true, id: senderId });
    await tx.execute(sql`INSERT INTO customer_accounts (id,tenant_id,phone_enc,phone_bidx,key_version,
      phone_verified_at,customer_id,terms_accepted_at,terms_version)
      VALUES (${accountId},${tenantId},${randomBytes(33)},${randomBytes(32)},1,now(),${customerId},now(),'v1')`);
  });
  return { tenantId, customerId, userId, senderId, branchId, accountId };
}
type World = Awaited<ReturnType<typeof world>>;
type Values = Record<string, SQL>;
const insert = (tx: Tx, table: string, values: Values) =>
  tx.execute(sql`INSERT INTO ${sql.identifier(table)}
  (${sql.join(
    Object.keys(values).map((c) => sql.identifier(c)),
    sql`, `,
  )})
  VALUES (${sql.join(Object.values(values), sql`, `)}) RETURNING id`);
function code(w: World, over: Values = {}): Values {
  return {
    id: sql`${uuidv7()}`,
    tenant_id: sql`${w.tenantId}`,
    phone_enc: sql`${randomBytes(33)}`,
    phone_bidx: sql`${randomBytes(32)}`,
    key_version: sql`1`,
    purpose: sql`'register'`,
    source: sql`'remote'`,
    sender_channel_account_id: sql`${w.senderId}`,
    lookup_uid: sql`'synthetic-uid'`,
    code_digest: sql`${randomBytes(32)}`,
    digest_key_version: sql`1`,
    expires_at: sql`now() + interval '5 minutes'`,
    resend_after: sql`now()`,
    ...over,
  };
}
const counter = (w: World): Values => ({
  source: sql`'counter'`,
  issued_by: sql`${w.userId}`,
  customer_id: sql`${w.customerId}`,
  sender_channel_account_id: sql`NULL`,
  lookup_uid: sql`NULL`,
});
function ticket(w: World, c: Values, over: Values = {}): Values {
  return {
    id: sql`${uuidv7()}`,
    tenant_id: sql`${w.tenantId}`,
    verification_code_id: c.id!,
    purpose: c.purpose!,
    phone_bidx: c.phone_bidx!,
    token_digest: sql`${randomBytes(32)}`,
    expires_at: sql`now() + interval '15 minutes'`,
    ...over,
  };
}
const exec = (w: World, query: SQL) => withTenant(w.tenantId, (tx) => tx.execute(query));
const addCode = (w: World, c: Values) => withTenant(w.tenantId, (tx) => insert(tx, tables[0], c));
async function proofs() {
  const w = await world();
  const c = code(w);
  const t = ticket(w, c);
  await withTenant(w.tenantId, async (tx) => {
    await insert(tx, tables[0], c);
    await insert(tx, tables[1], t);
  });
  return { w, c, t };
}

describe('S11-02b customer proofs', () => {
  it('accepts remote register, counter and reset bound to an account with server defaults', async () => {
    const w = await world();
    for (const over of [
      {},
      counter(w),
      { purpose: sql`'reset'`, customer_account_id: sql`${w.accountId}` },
    ])
      await addCode(w, code(w, over));
    expect(
      (
        await exec(
          w,
          sql`SELECT failed_count,consumed_at,invalidated_at,created_at=updated_at AS defaults FROM customer_verification_codes`,
        )
      ).rows,
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        failed_count: 0,
        consumed_at: null,
        invalidated_at: null,
        defaults: true,
      })),
    );
  });

  it.each<[string, (w: World) => Values, string | undefined]>([
    ['remote without sender', () => ({ sender_channel_account_id: sql`NULL` }), '23514'],
    ['remote without uid', () => ({ lookup_uid: sql`NULL` }), '23514'],
    ['remote with issuer', (w) => ({ issued_by: sql`${w.userId}` }), '23514'],
    [
      'counter with sender',
      (w) => ({ ...counter(w), sender_channel_account_id: sql`${w.senderId}` }),
      '23514',
    ],
    ['counter with uid', (w) => ({ ...counter(w), lookup_uid: sql`'uid'` }), '23514'],
    ['counter with globalId', (w) => ({ ...counter(w), lookup_global_id: sql`'gid'` }), '23514'],
    ['counter without issuer', (w) => ({ ...counter(w), issued_by: sql`NULL` }), '23514'],
    ['counter without customer', (w) => ({ ...counter(w), customer_id: sql`NULL` }), '23514'],
    ['reset without account', () => ({ purpose: sql`'reset'` }), '23514'],
    ['remote 5m', () => ({}), undefined],
    ['remote 5m+1s', () => ({ expires_at: sql`now()+interval '5 minutes 1 second'` }), '23514'],
    [
      'counter 15m',
      (w) => ({ ...counter(w), expires_at: sql`now()+interval '15 minutes'` }),
      undefined,
    ],
    [
      'counter 15m+1s',
      (w) => ({ ...counter(w), expires_at: sql`now()+interval '15 minutes 1 second'` }),
      '23514',
    ],
    ['zero lifetime', () => ({ expires_at: sql`now()` }), '23514'],
    ['resend before creation', () => ({ resend_after: sql`now()-interval '1 second'` }), '23514'],
    ['resend after expiry', () => ({ resend_after: sql`now()+interval '6 minutes'` }), '23514'],
    ['uid 128', () => ({ lookup_uid: sql`${'x'.repeat(128)}` }), undefined],
    ['uid 129', () => ({ lookup_uid: sql`${'x'.repeat(129)}` }), '23514'],
    ['uid empty', () => ({ lookup_uid: sql`''` }), '23514'],
    ['globalId 128', () => ({ lookup_global_id: sql`${'x'.repeat(128)}` }), undefined],
    ['globalId 129', () => ({ lookup_global_id: sql`${'x'.repeat(129)}` }), '23514'],
    ['globalId empty', () => ({ lookup_global_id: sql`''` }), '23514'],
    ['digest 31', () => ({ code_digest: sql`${randomBytes(31)}` }), '23514'],
    ['phone envelope 32', () => ({ phone_enc: sql`${randomBytes(32)}` }), '23514'],
    ['phone index 31', () => ({ phone_bidx: sql`${randomBytes(31)}` }), '23514'],
    ['key version zero', () => ({ key_version: sql`0` }), '23514'],
    ['digest version zero', () => ({ digest_key_version: sql`0` }), '23514'],
    ['unknown purpose', () => ({ purpose: sql`'other'` }), '23514'],
    ['unknown source', () => ({ source: sql`'other'` }), '23514'],
    ['lookup_at now', () => ({ lookup_at: sql`now()` }), undefined],
    ['lookup_at 90d old', () => ({ lookup_at: sql`now()-interval '90 days'` }), undefined],
    ['lookup_at NULL', () => ({ lookup_at: sql`NULL` }), undefined],
    [
      'lookup_at 90d+1s old',
      () => ({ lookup_at: sql`now()-interval '90 days 1 second'` }),
      '23514',
    ],
    ['lookup_at after creation', () => ({ lookup_at: sql`now()+interval '1 second'` }), '23514'],
    ['counter with lookup_at', (w) => ({ ...counter(w), lookup_at: sql`now()` }), '23514'],
  ])('checks %s', async (_name, over, expected) => {
    const w = await world();
    const pending = addCode(w, code(w, over(w)));
    if (expected) expect(await sqlState(pending)).toBe(expected);
    else await pending;
  });

  it('allows only one live code per phone, purpose and source, even when expired', async () => {
    const w = await world();
    const c = code(w);
    await addCode(w, c);
    const same = () => code(w, { phone_bidx: c.phone_bidx! });
    expect(await sqlState(addCode(w, same()))).toBe('23505');
    await addCode(w, { ...same(), ...counter(w) });
    await addCode(w, {
      ...same(),
      purpose: sql`'reset'`,
      customer_account_id: sql`${w.accountId}`,
    });
    await exec(
      w,
      sql`UPDATE customer_verification_codes SET invalidated_at=now() WHERE id=${c.id!}`,
    );
    await addCode(w, same());
    const expired = code(w);
    const id = uuidv7();
    await asOwnerTenant(w.tenantId, (client) =>
      client.query(
        `INSERT INTO customer_verification_codes
      (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,sender_channel_account_id,lookup_uid,
       code_digest,digest_key_version,created_at,expires_at,resend_after)
      VALUES ($1,$2,$3,$4,1,'register','remote',$5,'uid',$6,1,now()-interval '1 hour',
       now()-interval '55 minutes',now()-interval '1 hour')`,
        [id, w.tenantId, randomBytes(33), randomBytes(32), w.senderId, randomBytes(32)],
      ),
    );
    await withTenant(w.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ phone_bidx: Buffer }>(
        sql`SELECT phone_bidx FROM customer_verification_codes WHERE id=${id}`,
      );
      expired.phone_bidx = sql`${rows[0]!.phone_bidx}`;
    });
    expect(await sqlState(addCode(w, expired))).toBe('23505');
    expect(
      await sqlState(
        exec(w, sql`UPDATE customer_verification_codes SET consumed_at=now() WHERE id=${id}`),
      ),
    ).toBe('23514');
  });

  it('counts monotonically and invalidates the fifth failed attempt', async () => {
    const { w, c } = await proofs();
    const set = (n: number) =>
      exec(w, sql`UPDATE customer_verification_codes SET failed_count=${n} WHERE id=${c.id!}`);
    expect(await sqlState(set(-1))).toBe('23514');
    await set(4);
    expect(
      (await exec(w, sql`SELECT invalidated_at FROM customer_verification_codes`)).rows,
    ).toEqual([{ invalidated_at: null }]);
    expect(await sqlState(set(3))).toBe('23514');
    expect(await sqlState(set(6))).toBe('23514');
    await set(5);
    expect(
      (
        await exec(
          w,
          sql`SELECT invalidated_at IS NOT NULL AS ended FROM customer_verification_codes`,
        )
      ).rows,
    ).toEqual([{ ended: true }]);
  });

  it.each(tables)('rejects backdated finalisation and preserves retention on %s', async (table) => {
    for (const outcome of ['consumed_at', 'invalidated_at']) {
      const { w, c, t } = await proofs();
      const id = (table === tables[0] ? c : t).id!;
      expect(
        await sqlState(
          exec(
            w,
            sql`UPDATE ${sql.identifier(table)}
            SET ${sql.identifier(outcome)}=now()-interval '31 days' WHERE id=${id}`,
          ),
        ),
      ).toBe('23514');
      expect(
        (
          await exec(
            w,
            sql`SELECT consumed_at,invalidated_at FROM ${sql.identifier(table)} WHERE id=${id}`,
          )
        ).rows,
      ).toEqual([{ consumed_at: null, invalidated_at: null }]);
      expect(
        await sqlState(exec(w, sql`DELETE FROM ${sql.identifier(table)} WHERE id=${id}`)),
      ).toBe('42501');
    }
  });

  it.each(tables)('keeps both terminal outcomes final on %s', async (table) => {
    for (const outcome of ['consumed_at', 'invalidated_at']) {
      const { w } = await proofs();
      await exec(w, sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(outcome)}=now()`);
      for (const assignment of [
        `${outcome}=now()+interval '1 second'`,
        `${outcome}=NULL`,
        `${outcome === 'consumed_at' ? 'invalidated_at' : 'consumed_at'}=now()`,
        ...(table === tables[0] ? ['failed_count=1'] : []),
      ])
        expect(
          await sqlState(exec(w, sql`UPDATE ${sql.identifier(table)} SET ${sql.raw(assignment)}`)),
        ).toBe('23514');
      await exec(w, sql`UPDATE ${sql.identifier(table)} SET updated_at=now()+interval '1 second'`);
    }
  });

  it.each(tables)('refuses protected INSERT and binding UPDATE on %s', async (table) => {
    const { w } = await proofs();
    const bindings =
      table === tables[0]
        ? [
            'id',
            'tenant_id',
            'phone_enc',
            'phone_bidx',
            'key_version',
            'purpose',
            'source',
            'issued_by',
            'sender_channel_account_id',
            'lookup_uid',
            'lookup_global_id',
            'customer_account_id',
            'customer_id',
            'code_digest',
            'digest_key_version',
            'expires_at',
            'resend_after',
            'lookup_at',
            'created_at',
          ]
        : [
            'id',
            'tenant_id',
            'verification_code_id',
            'purpose',
            'phone_bidx',
            'token_digest',
            'expires_at',
            'created_at',
          ];
    for (const column of bindings)
      expect(
        await sqlState(
          exec(
            w,
            sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(column)}=${sql.identifier(column)}`,
          ),
        ),
      ).toBe('42501');
    for (const column of [
      'created_at',
      'updated_at',
      'consumed_at',
      'invalidated_at',
      ...(table === tables[0] ? ['failed_count'] : []),
    ])
      expect(
        await sqlState(
          exec(
            w,
            sql`INSERT INTO ${sql.identifier(table)} (${sql.identifier(column)}) VALUES (DEFAULT)`,
          ),
        ),
      ).toBe('42501');
    expect(await sqlState(exec(w, sql`DELETE FROM ${sql.identifier(table)}`))).toBe('42501');
  });

  it.each<[Values, string | undefined]>([
    [{}, undefined],
    [{ expires_at: sql`now()+interval '15 minutes 1 second'` }, '23514'],
    [{ expires_at: sql`now()` }, '23514'],
    [{ token_digest: sql`${randomBytes(31)}` }, '23514'],
    [{ purpose: sql`'reset'` }, '23503'],
    [{ phone_bidx: sql`${randomBytes(32)}` }, '23503'],
  ])('checks ticket bindings and lifetime %#', async (over, expected) => {
    const w = await world();
    const c = code(w);
    await addCode(w, c);
    const pending = withTenant(w.tenantId, (tx) => insert(tx, tables[1], ticket(w, c, over)));
    if (expected) expect(await sqlState(pending)).toBe(expected);
    else await pending;
  });

  it('enforces one ticket per code and unique token digest', async () => {
    const { w, c, t } = await proofs();
    const second = code(w);
    await addCode(w, second);
    expect(
      await sqlState(withTenant(w.tenantId, (tx) => insert(tx, tables[1], ticket(w, c)))),
    ).toBe('23505');
    expect(
      await sqlState(
        withTenant(w.tenantId, (tx) =>
          insert(tx, tables[1], ticket(w, second, { token_digest: t.token_digest! })),
        ),
      ),
    ).toBe('23505');
  });

  it.each([29, 31])('enforces %i-day retention under spa_app grants', async (days) => {
    const w = await world();
    const codeId = uuidv7();
    const ticketId = uuidv7();
    await asOwnerTenant(w.tenantId, async (client) => {
      await client.query(
        `INSERT INTO customer_verification_codes
        (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,customer_id,
         code_digest,digest_key_version,created_at,expires_at,resend_after,consumed_at)
        VALUES ($1,$2,$3,$4,1,'register','counter',$5,$6,$7,1,
         now()-$8::int*interval '1 day'-interval '15 minutes',now()-$8::int*interval '1 day',
         now()-$8::int*interval '1 day'-interval '15 minutes',now()-$8::int*interval '1 day')`,
        [
          codeId,
          w.tenantId,
          randomBytes(33),
          randomBytes(32),
          w.userId,
          w.customerId,
          randomBytes(32),
          days,
        ],
      );
      await client.query(
        `INSERT INTO customer_verification_tickets
        (id,tenant_id,verification_code_id,purpose,phone_bidx,token_digest,created_at,expires_at,consumed_at)
        SELECT $1,tenant_id,id,purpose,phone_bidx,$2,created_at,expires_at,consumed_at
        FROM customer_verification_codes WHERE id=$3`,
        [ticketId, randomBytes(32), codeId],
      );
    });
    expect(
      await sqlState(exec(w, sql`DELETE FROM customer_verification_codes WHERE id=${codeId}`)),
    ).toBe(days === 29 ? '42501' : '23503');
    for (const [table, id] of [
      [tables[1], ticketId],
      [tables[0], codeId],
    ] as const) {
      const pending = exec(
        w,
        sql`DELETE FROM ${sql.identifier(table)} WHERE id=${id} RETURNING id`,
      );
      if (days === 29) expect(await sqlState(pending)).toBe('42501');
      else expect((await pending).rows).toEqual([{ id }]);
    }
  });

  it('isolates reads, writes, deletes and all composite references across tenants', async () => {
    const { w: a, c } = await proofs();
    const b = await world();
    for (const table of tables) {
      for (const q of [
        sql`SELECT id FROM ${sql.identifier(table)} WHERE tenant_id=${a.tenantId}`,
        sql`UPDATE ${sql.identifier(table)} SET updated_at=now() WHERE tenant_id=${a.tenantId} RETURNING id`,
        sql`DELETE FROM ${sql.identifier(table)} WHERE tenant_id=${a.tenantId} RETURNING id`,
      ])
        expect((await exec(b, q)).rows).toEqual([]);
    }
    const foreignBindings: Values[] = [
      { ...counter(b), issued_by: sql`${a.userId}` },
      { sender_channel_account_id: sql`${a.senderId}` },
      { customer_account_id: sql`${a.accountId}` },
      { ...counter(b), customer_id: sql`${a.customerId}` },
    ];
    for (const over of foreignBindings)
      expect(await sqlState(addCode(b, code(b, over)))).toBe('23503');
    expect(
      await sqlState(withTenant(b.tenantId, (tx) => insert(tx, tables[1], ticket(b, c)))),
    ).toBe('23503');
    expect(await sqlState(withTenant(b.tenantId, (tx) => insert(tx, tables[0], code(a))))).toBe(
      '42501',
    );
    expect(
      await sqlState(withTenant(b.tenantId, (tx) => insert(tx, tables[1], ticket(a, c)))),
    ).toBe('42501');
  });

  it.each(tables)('lets exactly one competing transaction consume %s', async (table) => {
    const { w, c, t } = await proofs();
    const id = (table === tables[0] ? c : t).id!;
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const consume = () =>
      withTenant(w.tenantId, async (tx) => {
        if (++arrived === 2) release();
        await barrier;
        return (
          await tx.execute(sql`UPDATE ${sql.identifier(table)} SET consumed_at=now()
        WHERE id=${id} AND consumed_at IS NULL AND invalidated_at IS NULL RETURNING id`)
        ).rows.length;
      });
    expect((await Promise.all([consume(), consume()])).sort()).toEqual([0, 1]);
  });

  it('serializes invalidate-and-reissue transactions through the live unique key', async () => {
    const { w, c } = await proofs();
    const invalidate = (tx: Tx) =>
      tx.execute(sql`UPDATE customer_verification_codes SET invalidated_at=now()
      WHERE phone_bidx=${c.phone_bidx!} AND consumed_at IS NULL AND invalidated_at IS NULL`);
    let ready!: (pid: number) => void;
    let release!: () => void;
    const held = new Promise<number>((r) => {
      ready = r;
    });
    const released = new Promise<void>((r) => {
      release = r;
    });
    const first = withTenant(w.tenantId, async (tx) => {
      await invalidate(tx);
      ready((await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);
      await released;
      await insert(tx, tables[0], code(w, { phone_bidx: c.phone_bidx! }));
    });
    const pid = await Promise.race([
      held,
      first.then(() => {
        throw new Error('First did not reach barrier');
      }),
    ]);
    // The second UPDATE must be blocked on the first's row lock before the first inserts.
    const second = withTenant(w.tenantId, async (tx) => {
      await invalidate(tx);
      await insert(tx, tables[0], code(w, { phone_bidx: c.phone_bidx! }));
    });
    const settled = Promise.allSettled([first, second]);
    try {
      await vi.waitFor(
        async () => {
          // A new transaction per probe: pg_stat_activity is cached within a transaction.
          const waiting = await withTenant(w.tenantId, async (tx) => {
            const { rows } = await tx.execute<{ n: number }>(sql`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE usename=current_user AND wait_event_type='Lock'
                AND ${pid}::int = ANY(pg_blocking_pids(pid))`);
            return rows[0]!.n;
          });
          expect(waiting).toBeGreaterThan(0);
        },
        { timeout: 5000, interval: 20 },
      );
    } finally {
      release();
      await settled;
    }
    const results = await settled;
    expect(results[0]!.status).toBe('fulfilled');
    expect(results[1]!.status).toBe('rejected');
    if (results[1]!.status === 'rejected')
      expect(await sqlState(Promise.reject(results[1]!.reason))).toBe('23505');
    expect(
      (
        await exec(
          w,
          sql`SELECT id FROM customer_verification_codes WHERE consumed_at IS NULL AND invalidated_at IS NULL`,
        )
      ).rows,
    ).toHaveLength(1);
  });

  it.each(tables)('fails without tenant context on %s', async (table) => {
    expect(['42704', '22P02']).toContain(
      await sqlState(onFreshConnection((query) => query(`SELECT count(*) FROM ${table}`))),
    );
  });
});

describe('S24-01 lookup_at and findReusableLookup', () => {
  it('pins the 90-day window in the shape CHECK', async () => {
    const w = await world();
    const { rows } = await exec(
      w,
      sql`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname='customer_verification_codes_lookup_at_shape'`,
    );
    expect((rows[0] as { def: string }).def).toContain(`'${VERIFIED_UID_MAX_AGE_DAYS} days'`);
  });

  async function addSender(w: World): Promise<string> {
    const id = uuidv7();
    await withTenant(w.tenantId, async (tx) => {
      expect(
        await createChannelAccount(
          tx,
          {
            id,
            tenantId: w.tenantId,
            branchId: w.branchId,
            kind: 'zalo_personal',
            createdBy: w.userId,
          },
          2,
        ),
      ).toEqual({ ok: true, id });
    });
    return id;
  }
  interface Seed {
    readonly bidx: Buffer;
    readonly sender: string;
    readonly purpose?: 'register' | 'reset';
    readonly ageDays: number;
    readonly consumed: boolean;
    /** Days before now; undefined = same instant as created_at; null = NULL. */
    readonly lookupAtDays?: number | null;
    readonly uid?: string;
    readonly gid?: string | null;
    readonly live?: boolean;
    readonly counter?: boolean;
  }
  /** Inserts one aged code as the table owner (spa_app cannot backdate created_at). */
  async function seedCode(w: World, c: Seed): Promise<string> {
    const id = uuidv7();
    const lookupDays = c.lookupAtDays === undefined ? c.ageDays : c.lookupAtDays;
    const purpose = c.purpose ?? 'register';
    await asOwnerTenant(w.tenantId, (client) =>
      client.query(
        `INSERT INTO customer_verification_codes
          (id,tenant_id,phone_enc,phone_bidx,key_version,purpose,source,issued_by,
           sender_channel_account_id,lookup_uid,lookup_global_id,customer_account_id,customer_id,
           code_digest,digest_key_version,created_at,expires_at,resend_after,consumed_at,
           invalidated_at,lookup_at)
         SELECT $1::uuid,$2::uuid,$3::bytea,$4::bytea,1,$5::text,$6::text,$7::uuid,$8::uuid,$9::text,
           $10::text,$11::uuid,$12::uuid,$13::bytea,1,t.c,t.c+interval '5 minutes',t.c,
           CASE WHEN $14::boolean THEN t.c+interval '1 minute' END,
           CASE WHEN NOT $14::boolean AND NOT $15::boolean THEN t.c+interval '1 minute' END,
           CASE WHEN $16::int IS NULL THEN NULL ELSE now()-$16::int*interval '1 day' END
         FROM (SELECT now()-$17::int*interval '1 day' AS c) t`,
        [
          id,
          w.tenantId,
          randomBytes(33),
          c.bidx,
          purpose,
          c.counter ? 'counter' : 'remote',
          c.counter ? w.userId : null,
          c.counter ? null : c.sender,
          c.counter ? null : (c.uid ?? 'synthetic-uid'),
          c.counter ? null : (c.gid ?? null),
          purpose === 'reset' ? w.accountId : null,
          c.counter ? w.customerId : null,
          randomBytes(32),
          c.consumed,
          c.live ?? false,
          lookupDays,
          c.ageDays,
        ],
      ),
    );
    return id;
  }
  const find = (w: World, bidx: Buffer, sender: string = w.senderId) =>
    withTenant(w.tenantId, (tx) => findReusableLookup(tx, bidx, sender));
  const lookupText = async (w: World, id: string) =>
    (
      (
        await exec(
          w,
          sql`SELECT lookup_at::text AS t FROM customer_verification_codes WHERE id=${id}`,
        )
      ).rows[0] as { t: string }
    ).t;

  it('returns uid, globalId and the original lookup_at text of the newest consumed code', async () => {
    const w = await world();
    const bidx = randomBytes(32);
    const id = await seedCode(w, {
      bidx,
      sender: w.senderId,
      ageDays: 10,
      consumed: true,
      uid: 'U',
      gid: 'G',
    });
    expect(await find(w, bidx)).toEqual({
      uid: 'U',
      globalId: 'G',
      lookupAt: await lookupText(w, id),
    });
  });

  it('reads the newest code of every purpose', async () => {
    const w = await world();
    const bidx = randomBytes(32);
    await seedCode(w, { bidx, sender: w.senderId, ageDays: 20, consumed: true, uid: 'U' });
    const newest = await seedCode(w, {
      bidx,
      sender: w.senderId,
      purpose: 'reset',
      ageDays: 5,
      consumed: true,
      uid: 'U',
    });
    expect(await find(w, bidx)).toEqual({
      uid: 'U',
      globalId: null,
      lookupAt: await lookupText(w, newest),
    });
  });

  it('returns nothing while a newer code is unconsumed (live) or invalidated', async () => {
    const w = await world();
    const live = randomBytes(32);
    await seedCode(w, { bidx: live, sender: w.senderId, ageDays: 10, consumed: true });
    await seedCode(w, { bidx: live, sender: w.senderId, ageDays: 0, consumed: false, live: true });
    expect(await find(w, live)).toBeUndefined();
    const dead = randomBytes(32);
    await seedCode(w, { bidx: dead, sender: w.senderId, ageDays: 10, consumed: true });
    await seedCode(w, { bidx: dead, sender: w.senderId, ageDays: 1, consumed: false });
    expect(await find(w, dead)).toBeUndefined();
  });

  it('returns nothing when the newest consumed code has no lookup_at', async () => {
    const w = await world();
    const bidx = randomBytes(32);
    await seedCode(w, {
      bidx,
      sender: w.senderId,
      ageDays: 10,
      consumed: true,
      lookupAtDays: null,
    });
    expect(await find(w, bidx)).toBeUndefined();
  });

  it.each([
    [89, true],
    [91, false],
  ])('applies the 90-day window to a code created %i days ago', async (ageDays, found) => {
    const w = await world();
    const bidx = randomBytes(32);
    await seedCode(w, { bidx, sender: w.senderId, ageDays, consumed: true });
    expect(Boolean(await find(w, bidx))).toBe(found);
  });

  it('never self-extends: a recent code that copied an old lookup_at is refused', async () => {
    const w = await world();
    const bidx = randomBytes(32);
    await seedCode(w, { bidx, sender: w.senderId, ageDays: 5, consumed: true, lookupAtDays: 91 });
    expect(await find(w, bidx)).toBeUndefined();
  });

  it('refuses two different uids inside the 90-day window but ignores older ones', async () => {
    const w = await world();
    const two = randomBytes(32);
    await seedCode(w, {
      bidx: two,
      sender: w.senderId,
      ageDays: 30,
      consumed: false,
      lookupAtDays: null,
      uid: 'V',
    });
    await seedCode(w, { bidx: two, sender: w.senderId, ageDays: 5, consumed: true, uid: 'U' });
    expect(await find(w, two)).toBeUndefined();
    const old = randomBytes(32);
    await seedCode(w, {
      bidx: old,
      sender: w.senderId,
      ageDays: 100,
      consumed: true,
      lookupAtDays: null,
      uid: 'V',
    });
    await seedCode(w, { bidx: old, sender: w.senderId, ageDays: 5, consumed: true, uid: 'U' });
    expect(await find(w, old)).toMatchObject({ uid: 'U' });
  });

  it('is bound to the sender account', async () => {
    const w = await world();
    const second = await addSender(w);
    const bidx = randomBytes(32);
    await seedCode(w, { bidx, sender: second, ageDays: 10, consumed: true, uid: 'S2' });
    expect(await find(w, bidx)).toBeUndefined();
    expect(await find(w, bidx, second)).toMatchObject({ uid: 'S2' });
  });

  it('is bound to the phone and to the tenant', async () => {
    const w = await world();
    const bidx = randomBytes(32);
    await seedCode(w, { bidx, sender: w.senderId, ageDays: 10, consumed: true });
    expect(await find(w, randomBytes(32))).toBeUndefined();
    const other = await world();
    expect(await find(other, bidx, w.senderId)).toBeUndefined();
  });

  it('ignores counter codes (no sender), neither blocking nor backing evidence', async () => {
    const w = await world();
    const bidx = randomBytes(32);
    await seedCode(w, { bidx, sender: w.senderId, ageDays: 10, consumed: true, uid: 'U' });
    await seedCode(w, {
      bidx,
      sender: w.senderId,
      ageDays: 2,
      consumed: true,
      counter: true,
      lookupAtDays: null,
    });
    expect(await find(w, bidx)).toMatchObject({ uid: 'U' });
    const alone = randomBytes(32);
    await seedCode(w, {
      bidx: alone,
      sender: w.senderId,
      ageDays: 2,
      consumed: true,
      counter: true,
      lookupAtDays: null,
    });
    expect(await find(w, alone)).toBeUndefined();
  });

  it('returns globalId null when the lookup had none', async () => {
    const w = await world();
    const bidx = randomBytes(32);
    await seedCode(w, { bidx, sender: w.senderId, ageDays: 3, consumed: true, gid: null });
    expect((await find(w, bidx))?.globalId).toBeNull();
  });
});

describe('S24-03a1 code_enc lifecycle under spa_app', () => {
  const stored = () => ({ code_enc: sql`${randomBytes(40)}` });
  const codeEnc = async (w: World, id: SQL) =>
    (
      await exec(
        w,
        sql`SELECT code_enc IS NOT NULL AS has FROM customer_verification_codes WHERE id=${id}`,
      )
    ).rows;

  it('stores the envelope on a live counter code and keeps it through a non-terminal update', async () => {
    const w = await world();
    const c = code(w, { ...counter(w), ...stored() });
    await addCode(w, c);
    expect(await codeEnc(w, c.id!)).toEqual([{ has: true }]);
    await exec(w, sql`UPDATE customer_verification_codes SET failed_count=1 WHERE id=${c.id!}`);
    expect(await codeEnc(w, c.id!)).toEqual([{ has: true }]);
  });

  it.each([
    ['consumed', 'consumed_at=now()'],
    ['invalidated', 'invalidated_at=now()'],
    ['fifth failed attempt', 'failed_count=5'],
  ])('nulls code_enc when the code is %s', async (_name, assignment) => {
    const w = await world();
    const c = code(w, { ...counter(w), ...stored() });
    await addCode(w, c);
    await exec(
      w,
      sql`UPDATE customer_verification_codes SET ${sql.raw(assignment)} WHERE id=${c.id!}`,
    );
    expect(await codeEnc(w, c.id!)).toEqual([{ has: false }]);
  });

  it('refuses setting code_enc by UPDATE, but lets the scrub job clear it (edge: NULL again is a no-op)', async () => {
    const w = await world();
    const live = code(w, { ...counter(w), ...stored() });
    const bare = code(w, { ...counter(w), phone_bidx: sql`${randomBytes(32)}` });
    await addCode(w, live);
    await addCode(w, bare);
    for (const id of [live.id!, bare.id!])
      expect(
        await sqlState(
          exec(
            w,
            sql`UPDATE customer_verification_codes SET code_enc=${randomBytes(40)} WHERE id=${id}`,
          ),
        ),
      ).toBe('42501');
    await exec(w, sql`UPDATE customer_verification_codes SET code_enc=NULL WHERE id=${live.id!}`);
    await exec(w, sql`UPDATE customer_verification_codes SET code_enc=NULL WHERE id=${live.id!}`);
    expect(await codeEnc(w, live.id!)).toEqual([{ has: false }]);
  });

  it.each<[string, (w: World) => Values]>([
    ['a remote code', () => stored()],
    ['a 32-byte envelope', (w) => ({ ...counter(w), code_enc: sql`${randomBytes(32)}` })],
    ['a 129-byte envelope', (w) => ({ ...counter(w), code_enc: sql`${randomBytes(129)}` })],
  ])('refuses code_enc on %s (check violation)', async (_name, over) => {
    const w = await world();
    expect(await sqlState(addCode(w, code(w, over(w))))).toBe('23514');
  });

  it.each([33, 128])('accepts a %i-byte envelope on a counter code', async (size) => {
    const w = await world();
    await addCode(w, code(w, { ...counter(w), code_enc: sql`${randomBytes(size)}` }));
  });
});
