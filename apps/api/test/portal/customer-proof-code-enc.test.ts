// S24-03a2: issueCode can retain a counter code encrypted (`code_enc`) and readRetainedCode reads it
// back for the audited reveal. Real database and RLS; synthetic phones and codes; no Zalo.
import type { KeyObject } from 'node:crypto';
import { normalizePhone } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerProofKey } from '../../src/modules/portal/auth/customer-proof-crypto.js';
import {
  codeSecretBinding,
  issueCode,
  readRetainedCode,
  type IssueCodeInput,
} from '../../src/modules/portal/auth/customer-proof.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { config } from '../support/session-http.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
let f: World;
let crypto: CryptoService;
let phoneSeq = 0;
let codeSeq = 0;
const KEY: KeyObject = customerProofKey(config.auth!.jwtSecret);
const e164 = () => normalizePhone(`0937${String(phoneSeq++).padStart(6, '0')}`)!;
const code = () => String(100_000 + (codeSeq++ % 899_999));

beforeAll(async () => {
  f = await portalWorld();
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await f?.close();
});

const newCustomer = async () => {
  const id = uuidv7();
  await withTenant(f.ta, (tx) =>
    tx.execute(sql`INSERT INTO customers (id,tenant_id,source) VALUES (${id},${f.ta},'manual')`),
  );
  return id;
};
const counter = async (
  customerId: string,
  plain: string,
  extra: Partial<IssueCodeInput> = {},
): Promise<string> =>
  withTenant(f.ta, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId: f.ta,
      phoneE164: new Sensitive(e164()),
      purpose: 'register',
      source: 'counter',
      code: plain,
      issuedBy: f.actors.owner.userId,
      customerId,
      ...extra,
    }),
  );
const stored = (id: string) =>
  withTenant(f.ta, async (tx) => {
    const { rows } = await tx.execute<{ enc: Buffer | null; seconds: number }>(
      sql`SELECT code_enc AS enc, extract(epoch FROM (expires_at - created_at))::int AS seconds
        FROM customer_verification_codes WHERE id = ${id}::uuid`,
    );
    return rows[0]!;
  });
const read = (customerId: string, id: string) =>
  withTenant(f.ta, (tx) => readRetainedCode(tx, crypto, f.ta, customerId, id));

describe('issueCode retainCode', () => {
  it('stores the code encrypted under its binding and reads it back', async () => {
    const customerId = await newCustomer();
    const plain = code();
    const id = await counter(customerId, plain, { lifetimeMinutes: 15, retainCode: true });
    const row = await stored(id);
    expect(row.enc).not.toBeNull();
    expect(row.enc!.includes(Buffer.from(plain))).toBe(false);
    const opened = await withTenant(f.ta, (tx) =>
      crypto.decrypt(tx, f.ta, codeSecretBinding(id), row.enc!),
    );
    expect(opened.reveal().toString('utf8')).toBe(plain);
    const got = await read(customerId, id);
    expect(got).toMatchObject({ id, code: plain });
    expect(row.seconds).toBe(15 * 60);
  });

  it('honours a 5-minute lifetime and stores NULL without retainCode', async () => {
    const customerId = await newCustomer();
    const short = await counter(customerId, code(), { lifetimeMinutes: 5, retainCode: true });
    expect((await stored(short)).seconds).toBe(5 * 60);
    const plain = await counter(customerId, code());
    const row = await stored(plain);
    expect(row.enc).toBeNull();
    expect(row.seconds).toBe(15 * 60);
    expect(await read(customerId, plain)).toBe('gone');
  });

  it('refuses retainCode on a remote code and a 15-minute remote code', async () => {
    const remote = (extra: Partial<IssueCodeInput>) =>
      withTenant(f.ta, (tx) =>
        issueCode(tx, crypto, KEY, {
          tenantId: f.ta,
          phoneE164: new Sensitive(e164()),
          purpose: 'register',
          source: 'remote',
          code: code(),
          senderChannelAccountId: f.acctOk,
          lookupUid: `synthetic-uid-${uuidv7()}`,
          ...extra,
        }),
      );
    await expect(remote({ retainCode: true })).rejects.toBeInstanceOf(TypeError);
    await expect(remote({ lifetimeMinutes: 15 })).rejects.toBeInstanceOf(TypeError);
  });

  it('arms exactly one portal.code_scrub job for a retained code and none otherwise', async () => {
    const customerId = await newCustomer();
    const kept = await counter(customerId, code(), { retainCode: true });
    const plain = await counter(customerId, code());
    const { rows } = await withTenant(f.ta, (tx) =>
      tx.execute<{ codeId: string }>(
        sql`SELECT payload->'data'->>'codeId' AS "codeId" FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->>'type' = 'portal.code_scrub'
            AND payload->'data'->>'codeId' IN (${kept}, ${plain})`,
      ),
    );
    expect(rows).toEqual([{ codeId: kept }]);
  });

  it('nulls code_enc once the code is consumed', async () => {
    const customerId = await newCustomer();
    const id = await counter(customerId, code(), { retainCode: true });
    await withTenant(f.ta, (tx) =>
      tx.execute(
        sql`UPDATE customer_verification_codes SET consumed_at = now(), updated_at = now()
          WHERE id = ${id}::uuid`,
      ),
    );
    expect((await stored(id)).enc).toBeNull();
    expect(await read(customerId, id)).toBe('gone');
  });
});

describe('readRetainedCode', () => {
  it('is gone when expired, invalidated or scrubbed, and undefined for another customer', async () => {
    const customerId = await newCustomer();
    const other = await newCustomer();
    const live = await counter(customerId, code(), { retainCode: true });
    expect(await read(other, live)).toBeUndefined();
    expect(await read(customerId, uuidv7())).toBeUndefined();

    const expired = await counter(customerId, code(), { retainCode: true });
    await asOwnerTenant(f.ta, (client) =>
      client.query(
        `UPDATE customer_verification_codes
           SET created_at = now() - interval '20 minutes', updated_at = now() - interval '20 minutes',
               resend_after = now() - interval '20 minutes',
               expires_at = now() - interval '5 minutes'
         WHERE id = $1`,
        [expired],
      ),
    );
    expect(await read(customerId, expired)).toBe('gone');

    const replaced = await counter(customerId, code(), { retainCode: true });
    await withTenant(f.ta, (tx) =>
      tx.execute(
        sql`UPDATE customer_verification_codes SET invalidated_at = now(), updated_at = now()
          WHERE id = ${replaced}::uuid`,
      ),
    );
    expect(await read(customerId, replaced)).toBe('gone');
  });
});
