// S11-03b fixtures: customer accounts, credentials and sessions inserted by raw SQL (spa_app holds
// column grants, so no Drizzle insert), with real encryption and blind index of the tenant. Synthetic
// phones and passwords only.
import { createHash, randomBytes } from 'node:crypto';
import { normalizePhone } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import {
  accountPhoneBinding,
  newSecretToken,
} from '../../src/modules/portal/auth/customer-proof-crypto.js';
import { insertSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import type { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

export interface SeededAccount {
  readonly tenantId: string;
  readonly accountId: string;
  readonly customerId: string;
  readonly phone: string;
  readonly password: string;
}

export async function seedAccount(
  crypto: CryptoService,
  tenantId: string,
  input: { phone: string; password: string; fullName?: string; customerId?: string },
): Promise<SeededAccount> {
  const e164 = normalizePhone(input.phone)!;
  const accountId = uuid();
  const customerId = input.customerId ?? uuid();
  const hash = await new PasswordService().hash(input.password);
  await withTenant(tenantId, async (tx) => {
    if (input.customerId === undefined)
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${customerId}::uuid, ${tenantId}::uuid, 'manual', ${input.fullName ?? 'Portal Customer'})`);
    const bidx = await phoneBlindIndex(crypto, tx, tenantId, e164);
    const enc = await crypto.encrypt(
      tx,
      tenantId,
      accountPhoneBinding(accountId),
      new Sensitive(Buffer.from(e164)),
    );
    await tx.execute(sql`INSERT INTO customer_accounts (id, tenant_id, phone_enc, phone_bidx,
      key_version, phone_verified_at, customer_id, terms_accepted_at, terms_version)
      VALUES (${accountId}::uuid, ${tenantId}::uuid, ${enc}, ${bidx}, 1, now(),
        ${customerId}::uuid, now(), 'v1')`);
    await tx.execute(sql`INSERT INTO customer_credentials (tenant_id, customer_account_id, password_hash)
      VALUES (${tenantId}::uuid, ${accountId}::uuid, ${hash})`);
  });
  return { tenantId, accountId, customerId, phone: e164, password: input.password };
}

/** A live session of the account: the cookie value and the stored session id. */
export async function seedSession(tenantId: string, accountId: string) {
  const { token, digest } = newSecretToken();
  const sessionId = await withTenant(tenantId, (tx) =>
    insertSession(tx, { accountId, tokenDigest: digest }),
  );
  return { token, sessionId };
}

/** A session past its 90 days (inserted as the owner: the table refuses editing created_at). */
export async function seedExpiredSession(tenantId: string, accountId: string) {
  const token = randomBytes(32).toString('base64url');
  await asOwnerTenant(tenantId, (c) =>
    c.query(
      `INSERT INTO customer_sessions (id, tenant_id, customer_account_id, token_digest, created_at, expires_at)
       VALUES ($1, $2, $3, $4, now() - interval '91 days', now() - interval '1 day')`,
      [uuid(), tenantId, accountId, createHash('sha256').update(token, 'utf8').digest()],
    ),
  );
  return token;
}
