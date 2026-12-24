// S24-01a: issueCode stores `lookup_at` (the DB clock of a real findUser, or a verbatim copy of an
// earlier code's value). Real database; synthetic phones, uids and codes only; no Zalo.
import type { KeyObject } from 'node:crypto';
import { normalizePhone } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerProofKey } from '../../src/modules/portal/auth/customer-proof-crypto.js';
import { issueCode } from '../../src/modules/portal/auth/customer-proof.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { sqlState } from '../support/db.js';
import { config } from '../support/session-http.js';
import { portalWorld } from './portal.fixture.js';

type World = Awaited<ReturnType<typeof portalWorld>>;
let f: World;
let crypto: CryptoService;
let phoneSeq = 0;
let codeSeq = 0;
const KEY: KeyObject = customerProofKey(config.auth!.jwtSecret);
const e164 = () => normalizePhone(`0938${String(phoneSeq++).padStart(6, '0')}`)!;
const code = () => String(100_000 + (codeSeq++ % 899_999));

beforeAll(async () => {
  f = await portalWorld();
  crypto = f.app.get(CryptoService, { strict: false });
});
afterAll(async () => {
  await f?.close();
});

const remote = (phone: string, lookupAt?: Parameters<typeof issueCode>[3]['lookupAt']) =>
  withTenant(f.ta, (tx) =>
    issueCode(tx, crypto, KEY, {
      tenantId: f.ta,
      phoneE164: new Sensitive(phone),
      purpose: 'register',
      source: 'remote',
      code: code(),
      senderChannelAccountId: f.acctOk,
      lookupUid: `synthetic-uid-${uuidv7()}`,
      ...(lookupAt === undefined ? {} : { lookupAt }),
    }),
  );
const stored = (id: string) =>
  withTenant(f.ta, async (tx) => {
    const { rows } = await tx.execute<{ lookup_at: string | null; created_at: string }>(
      sql`SELECT lookup_at::text AS lookup_at, created_at::text AS created_at
        FROM customer_verification_codes WHERE id = ${id}::uuid`,
    );
    return rows[0]!;
  });

describe('issueCode lookupAt', () => {
  it("'now' stores the transaction's DB clock, equal to created_at", async () => {
    const row = await stored(await remote(e164(), 'now'));
    expect(row.lookup_at).not.toBeNull();
    expect(row.lookup_at).toBe(row.created_at);
  });

  it('{ copyOf } keeps the original value to the microsecond and never moves it', async () => {
    const phone = e164();
    const first = await stored(await remote(phone, 'now'));
    const second = await stored(await remote(phone, { copyOf: first.lookup_at! }));
    expect(second.lookup_at).toBe(first.lookup_at);
    expect(second.created_at).not.toBe(first.created_at);
  });

  it('stores NULL when lookupAt is omitted', async () => {
    expect((await stored(await remote(e164()))).lookup_at).toBeNull();
  });

  it('refuses a counter code with lookupAt (CHECK 23514)', async () => {
    const customerId = uuidv7();
    await withTenant(f.ta, (tx) =>
      tx.execute(
        sql`INSERT INTO customers (id,tenant_id,source) VALUES (${customerId},${f.ta},'manual')`,
      ),
    );
    const pending = withTenant(f.ta, (tx) =>
      issueCode(tx, crypto, KEY, {
        tenantId: f.ta,
        phoneE164: new Sensitive(e164()),
        purpose: 'register',
        source: 'counter',
        code: code(),
        issuedBy: f.actors.owner.userId,
        customerId,
        lookupAt: 'now',
      }),
    );
    expect(await sqlState(pending)).toBe('23514');
  });
});
