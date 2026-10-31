// Credential-link persistence (S1-10b; US-TEN-01, US-TEN-06; CLAUDE.md invariants 1, 7 and 8;
// migration 0018). Every function runs inside the caller's withTenant transaction (spa_app, RLS
// on) and never opens one. Only the SHA-256 digest of the 32 token bytes is stored or compared;
// the raw token exists in the issuer's memory until the link is returned, never here.
//
// Lock order shared by every writer: users, then user_credentials, then sessions and refresh
// tokens (S1-09, S1-10). A token row is locked only after its user: replaceCredentialToken locks
// the user first; consumeCredentialToken is a single guarded UPDATE the caller runs after it has
// locked the user it read from the token, so a consume and a reissue for one user serialise on it.
import { createHash, randomBytes } from 'node:crypto';
import {
  CREDENTIAL_TOKEN_BYTES,
  CREDENTIAL_TOKEN_PATTERN,
  CREDENTIAL_TOKEN_TTL_SECONDS,
  type CredentialTokenPurpose,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { userCredentialTokens, users, type USER_STATUSES } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

/** A fresh token: the canonical base64url spelling (for the link) and its digest (for storage). */
export function newCredentialToken(): { readonly token: string; readonly digest: Buffer } {
  const bytes = randomBytes(CREDENTIAL_TOKEN_BYTES);
  return {
    token: bytes.toString('base64url'),
    digest: createHash('sha256').update(bytes).digest(),
  };
}

/** Digest of a token already validated against CREDENTIAL_TOKEN_PATTERN (canonical, 43 chars).
 * Callers pre-validate; the re-check here is a guard so a lax spelling never aliases a digest. */
export function credentialTokenDigest(token: string): Buffer {
  if (!CREDENTIAL_TOKEN_PATTERN.test(token)) throw new Error('malformed credential token');
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
}

// One predicate for "this link is live" and one SET for "use it", shared by find and consume. Expiry
// is judged at clock_timestamp() (the instant of the statement), not now() (the transaction's
// start): a consume that waited for the user lock must not accept a link that expired meanwhile.
const LIVE_LINK = sql`${userCredentialTokens.consumedAt} IS NULL AND ${userCredentialTokens.expiresAt} > clock_timestamp()`;
const CONSUME_SET = { consumedAt: sql`now()`, updatedAt: sql`now()` };

/** What a successful consumption proves; the caller acts on the stored user and purpose only. */
export interface ConsumedCredentialToken {
  readonly userId: string;
  readonly purpose: CredentialTokenPurpose;
}

/**
 * Locks the user (FOR NO KEY UPDATE: sessions may still reference it), retires every unconsumed
 * link of this user and purpose (expired ones too: they still occupy the partial unique index),
 * then inserts the new one, expiring at the database clock plus the purpose's lifetime. Returns
 * the new expiry, or undefined when the user does not exist in the tenant (nothing is written).
 * Never mints a link for an ineligible user (nothing is written): activation needs an `invited`
 * user, a password reset an `active` one; the result then carries the user's status.
 */
export async function replaceCredentialToken(
  tx: Tx,
  input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly purpose: CredentialTokenPurpose;
    readonly digest: Buffer;
    readonly createdBy: string | null;
  },
): Promise<
  | { readonly outcome: 'issued'; readonly expiresAt: Date }
  | { readonly outcome: 'user_not_eligible'; readonly status: (typeof USER_STATUSES)[number] }
  | undefined
> {
  const [user] = await tx
    .select({ id: users.id, status: users.status })
    .from(users)
    .where(and(eq(users.tenantId, input.tenantId), eq(users.id, input.userId)))
    .for('no key update');
  if (user === undefined) return undefined;
  const eligible = input.purpose === 'activation' ? 'invited' : 'active';
  if (user.status !== eligible) return { outcome: 'user_not_eligible', status: user.status };
  await tx
    .update(userCredentialTokens)
    .set(CONSUME_SET)
    .where(
      and(
        eq(userCredentialTokens.tenantId, input.tenantId),
        eq(userCredentialTokens.userId, input.userId),
        eq(userCredentialTokens.purpose, input.purpose),
        sql`${userCredentialTokens.consumedAt} IS NULL`,
      ),
    );
  // Explicit column list: INSERT never names consumed_at, created_at or updated_at (grant of 0018).
  const result = await tx.execute<{ expires_at: Date }>(sql`
    INSERT INTO user_credential_tokens
      (id, tenant_id, user_id, purpose, token_hash, expires_at, created_by)
    VALUES (${uuidv7()}, ${input.tenantId}, ${input.userId}, ${input.purpose}, ${input.digest},
      now() + make_interval(secs => ${CREDENTIAL_TOKEN_TTL_SECONDS[input.purpose]}),
      ${input.createdBy})
    RETURNING expires_at`);
  return { outcome: 'issued', expiresAt: new Date(result.rows[0]!.expires_at) };
}

/** Retires every unconsumed link (any purpose) of a user, in the caller's transaction, under the
 * users lock: the user's login identifier changed, so links minted for the old one must die.
 * Returns how many were retired. */
export async function retireUserCredentialTokens(
  tx: Tx,
  tenantId: string,
  userId: string,
): Promise<number> {
  const rows = await tx
    .update(userCredentialTokens)
    .set(CONSUME_SET)
    .where(
      and(
        eq(userCredentialTokens.tenantId, tenantId),
        eq(userCredentialTokens.userId, userId),
        sql`${userCredentialTokens.consumedAt} IS NULL`,
      ),
    )
    .returning({ id: userCredentialTokens.id });
  return rows.length;
}

/** The user and purpose a live link stands for, without consuming it or taking a lock (the
 * pre-read before password hashing); undefined when unknown, consumed, expired or another
 * tenant's. */
export async function findLiveCredentialToken(
  tx: Tx,
  tenantId: string,
  digest: Buffer,
): Promise<ConsumedCredentialToken | undefined> {
  const [row] = await tx
    .select({ userId: userCredentialTokens.userId, purpose: userCredentialTokens.purpose })
    .from(userCredentialTokens)
    .where(
      and(
        eq(userCredentialTokens.tenantId, tenantId),
        eq(userCredentialTokens.tokenHash, digest),
        LIVE_LINK,
      ),
    );
  return row;
}

/**
 * The guarded consumption: marks the link used only if it is this tenant's, unconsumed and
 * unexpired at the database clock's current instant (clock_timestamp(), so a call that waited for
 * a lock is judged when it runs, not when its transaction began). Zero rows (unknown, consumed,
 * superseded, expired, cross-tenant) is undefined: the caller treats all alike as invalid.
 */
export async function consumeCredentialToken(
  tx: Tx,
  tenantId: string,
  digest: Buffer,
): Promise<ConsumedCredentialToken | undefined> {
  const [row] = await tx
    .update(userCredentialTokens)
    .set(CONSUME_SET)
    .where(
      and(
        eq(userCredentialTokens.tenantId, tenantId),
        eq(userCredentialTokens.tokenHash, digest),
        LIVE_LINK,
      ),
    )
    .returning({ userId: userCredentialTokens.userId, purpose: userCredentialTokens.purpose });
  return row;
}

/** The token's user as the consume flow needs it: status and the identifiers the password policy
 * compares against. With `lock` the row is taken FOR NO KEY UPDATE (the first lock of the consume,
 * after the RBAC revision); without it the read is lock-free (the pre-read before hashing). */
export async function readTokenUser(
  tx: Tx,
  tenantId: string,
  userId: string,
  lock: boolean,
): Promise<
  | {
      readonly status: (typeof USER_STATUSES)[number];
      readonly email: string | null;
      readonly phoneE164: string | null;
    }
  | undefined
> {
  const query = tx
    .select({ status: users.status, email: users.email, phoneE164: users.phoneE164 })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)));
  const [row] = await (lock ? query.for('no key update') : query);
  return row;
}

/** invited -> active for a user the caller holds locked and has just seen invited. */
export async function markUserActivated(tx: Tx, userId: string): Promise<boolean> {
  const rows = await tx
    .update(users)
    .set({ status: 'active', updatedAt: sql`now()` })
    .where(and(eq(users.id, userId), eq(users.status, 'invited')))
    .returning({ id: users.id });
  return rows.length === 1;
}
