// Expired session and token cleanup (S1-06d; erd.md §4; CLAUDE.md invariants 1 and 7). Runs inside
// the caller's withTenant transaction (spa_app, RLS on: the job handler of auth.token_cleanup) and
// never opens one; every statement also names the transaction's tenant, so the tenant-leading
// indexes serve it. The cutoff is the DATABASE clock: now() is the transaction's start, so one call
// uses one fixed cutoff, whatever the API instance's clock says.
//
// What goes, once dead for the whole retention (7 days after expires_at by default; every predicate on the
// (tenant_id, expires_at) indexes):
//   - refresh_tokens: only those of a session past its absolute expiry + 7 days. A token of a live
//     session is never deleted, however long ago it expired: a used token is the reuse evidence
//     S1-07 checks (US-TEN-03).
//   - user_sessions: past the absolute expiry + 7 days, and only once no refresh token is left, so
//     the cascade deletes nothing and the work per call stays bounded by `batch`, whatever the
//     number of tokens of a session. A revoked session is kept until then too (at most 97 days),
//     so US-TEN-06/07 can still list it.
//   - user_credential_tokens, otp_challenges: past expires_at + 7 days. Their lifetimes are capped
//     (72 h / 1 h / 15 min, CHECKs of 0018), so a consumed row is gone at most 10 days after it was
//     created; consumed_at needs no predicate of its own.
// Live rows are never touched; the delete guards of 0017 and 0018 would refuse them anyway (42501).
// Each statement deletes at most `batch` rows: ids picked once in a MATERIALIZED CTE with FOR UPDATE
// SKIP LOCKED (an overlapping run skips instead of waiting; `id IN (SELECT ... LIMIT n)` could be
// rescanned and delete more than n), no ORDER BY (any dead row will do). `more` says some batch was
// full and another call is needed. Deleting is idempotent: a second call finds nothing new.
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';

/** How long a row is kept after its expiry before cleanup removes it. */
export const TOKEN_RETENTION_DAYS = 7;
/** Largest batch per statement and call. */
export const TOKEN_CLEANUP_BATCH_MAX = 1000;

export interface TokenCleanupResult {
  readonly sessions: number;
  readonly refreshTokens: number;
  readonly credentialTokens: number;
  readonly otpChallenges: number;
  /** Some batch was full: call again (another job) to continue. */
  readonly more: boolean;
}

const options = z.strictObject({
  batch: z.int().min(1).max(TOKEN_CLEANUP_BATCH_MAX),
  // Production uses the default; a shorter one (tests) still never reaches a live row.
  retentionDays: z.int().min(0).max(30).default(TOKEN_RETENTION_DAYS),
});
const TENANT = sql`current_setting('app.tenant_id')::uuid`;

/** Deletes the rows of `table` whose ids `pick` selects (a SELECT id ... LIMIT ... SKIP LOCKED). */
async function deletePicked(tx: Tx, table: string, pick: SQL): Promise<number> {
  const name = sql.identifier(table);
  const result = await tx.execute(sql`
    WITH picked AS MATERIALIZED (${pick})
    DELETE FROM ${name} AS t USING picked WHERE t.id = picked.id`);
  return result.rowCount ?? 0;
}

/** Ids of up to `batch` rows of `table` (the tenant's) expired before `cutoff`. */
const expired = (table: string, cutoff: SQL, batch: number, extra: SQL = sql``) => sql`
  SELECT id FROM ${sql.identifier(table)} AS x
   WHERE x.tenant_id = ${TENANT} AND x.expires_at < ${cutoff} ${extra}
   LIMIT ${batch} FOR UPDATE SKIP LOCKED`;

/** One bounded cleanup pass over the four tables of tx's tenant (see the header). Throws a
 * ZodError on invalid options, before any SQL. */
export async function cleanupExpiredTokens(
  tx: Tx,
  input: { readonly batch: number; readonly retentionDays?: number },
): Promise<TokenCleanupResult> {
  const { batch, retentionDays } = options.parse(input);
  const CUTOFF = sql.raw(`(now() - interval '${retentionDays} days')`); // a validated integer
  // Tokens of dead sessions first (the guard allows them: the session is past its expiry)...
  const refreshTokens = await deletePicked(
    tx,
    'refresh_tokens',
    sql`
      SELECT r.id FROM refresh_tokens AS r
        JOIN user_sessions AS s ON s.tenant_id = r.tenant_id AND s.id = r.session_id
       WHERE r.tenant_id = ${TENANT} AND s.tenant_id = ${TENANT} AND s.expires_at < ${CUTOFF}
       LIMIT ${batch} FOR UPDATE OF r SKIP LOCKED`,
  );
  // ...then the dead sessions left without tokens: the cascade has nothing to do.
  const sessions = await deletePicked(
    tx,
    'user_sessions',
    expired(
      'user_sessions',
      CUTOFF,
      batch,
      sql`AND NOT EXISTS (SELECT 1 FROM refresh_tokens AS r
                           WHERE r.tenant_id = x.tenant_id AND r.session_id = x.id)`,
    ),
  );
  const credentialTokens = await deletePicked(
    tx,
    'user_credential_tokens',
    expired('user_credential_tokens', CUTOFF, batch),
  );
  const otpChallenges = await deletePicked(
    tx,
    'otp_challenges',
    expired('otp_challenges', CUTOFF, batch),
  );
  const counts = [sessions, refreshTokens, credentialTokens, otpChallenges];
  return {
    sessions,
    refreshTokens,
    credentialTokens,
    otpChallenges,
    more: counts.some((n) => n === batch),
  };
}
