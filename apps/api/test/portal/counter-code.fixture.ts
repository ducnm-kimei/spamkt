// S24-07a: a valid `customer_verification_codes` counter-code row built with INSERT. The table's
// triggers (0103, 0112) refuse UPDATE of expires_at, resend_after and created_at for every role and
// refuse DELETE of rows that ended less than 30 days ago, so a test that needs an old, expired or
// invalidated code inserts that row instead of rewriting a live one. Synthetic bytes only.
import { randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

export interface SeedCounterCode {
  tenantId: string;
  customerId: string;
  issuedBy: string;
  /** Minutes since the code was created (default 0 = now). */
  ageMinutes?: number;
  /** Lifetime from creation, in minutes (default 5, the counter-code lifetime). */
  lifetimeMinutes?: number;
  /** Mark the row replaced/invalidated at creation time. */
  invalidated?: boolean;
  /** Store a (random) `code_enc`; not allowed together with `invalidated` (DB check code_enc_shape). */
  retained?: boolean;
}

export async function seedCounterCode(i: SeedCounterCode): Promise<string> {
  const { ageMinutes = 0, lifetimeMinutes = 5, invalidated = false, retained = false } = i;
  if (invalidated && retained)
    throw new Error('seedCounterCode: invalidated and retained conflict');
  const id = uuidv7();
  await asOwnerTenant(i.tenantId, (client) =>
    client.query(
      `INSERT INTO customer_verification_codes
        (id, tenant_id, phone_enc, phone_bidx, key_version, purpose, source, issued_by, customer_id,
         code_digest, digest_key_version, created_at, updated_at, expires_at, resend_after,
         invalidated_at, code_enc)
       VALUES ($1, $2, $3, $4, 1, 'register', 'counter', $5, $6, $7, 1,
         now() - $8::int * interval '1 minute', now() - $8::int * interval '1 minute',
         now() - $8::int * interval '1 minute' + $9::int * interval '1 minute',
         now() - $8::int * interval '1 minute',
         CASE WHEN $10::boolean THEN now() - $8::int * interval '1 minute' END, $11)`,
      [
        id,
        i.tenantId,
        randomBytes(33),
        randomBytes(32),
        i.issuedBy,
        i.customerId,
        randomBytes(32),
        ageMinutes,
        lifetimeMinutes,
        invalidated,
        retained ? randomBytes(40) : null,
      ],
    ),
  );
  return id;
}
