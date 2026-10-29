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
  CREDENTIAL_TOKEN_TTL_SECONDS,
  type CredentialTokenPurpose,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { userCredentialTokens, users } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

/** A fresh token: the canonical base64url spelling (for the link) and its digest (for storage). */
export function newCredentialToken(): { readonly token: string; readonly digest: Buffer } {
  const bytes = randomBytes(CREDENTIAL_TOKEN_BYTES);
  return {
    token: bytes.toString('base64url'),
    digest: createHash('sha256').update(bytes).digest(),
  };
}

/** Digest of a token already validated against CREDENTIAL_TOKEN_PATTERN (canonical, 43 chars). */
export const credentialTokenDigest = (token: string): Buffer =>
  createHash('sha256').update(Buffer.from(token, 'base64url')).digest();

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
): Promise<{ readonly expiresAt: Date } | undefined> {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, input.tenantId), eq(users.id, input.userId)))
    .for('no key update');
  if (user === undefined) return undefined;
  await tx
    .update(userCredentialTokens)
    .set({ consumedAt: sql`now()`, updatedAt: sql`now()` })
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
  return { expiresAt: new Date(result.rows[0]!.expires_at) };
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
        sql`${userCredentialTokens.consumedAt} IS NULL AND ${userCredentialTokens.expiresAt} > now()`,
      ),
    );
  return row;
}

/**
 * The guarded consumption: marks the link used only if it is this tenant's, unconsumed and
 * unexpired at the database clock (now() is the transaction's start, so a call that waited for a
 * lock is judged at its own start, as migration 0018 documents). Zero rows (unknown, consumed,
 * superseded, expired, cross-tenant) is undefined: the caller treats all alike as invalid.
 */
export async function consumeCredentialToken(
  tx: Tx,
  tenantId: string,
  digest: Buffer,
): Promise<ConsumedCredentialToken | undefined> {
  const [row] = await tx
    .update(userCredentialTokens)
    .set({ consumedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(userCredentialTokens.tenantId, tenantId),
        eq(userCredentialTokens.tokenHash, digest),
        sql`${userCredentialTokens.consumedAt} IS NULL AND ${userCredentialTokens.expiresAt} > now()`,
      ),
    )
    .returning({ userId: userCredentialTokens.userId, purpose: userCredentialTokens.purpose });
  return row;
}
