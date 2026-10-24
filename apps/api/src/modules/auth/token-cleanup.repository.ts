// Expired session and token cleanup (S1-06d; erd.md §4; CLAUDE.md invariants 1 and 7). Runs inside
// the caller's withTenant transaction (spa_app, RLS on: the job handler of auth.token_cleanup) and
// never opens one; every statement also names the transaction's tenant, so the tenant-leading
// expiry indexes serve it. The cutoff is the DATABASE clock: now() is the transaction's start, so
// one call uses one fixed cutoff, whatever the API instance's clock says.
//
// A row is removed only once it has been dead for the whole retention (7 days), so the evidence S1-07
// relies on (a used refresh token replayed shortly after rotation, a revoked session listed in
// US-TEN-06) outlives its use; live rows are never touched, and the delete guards of migrations 0017
// and 0018 would refuse them anyway (42501):
//   - user_sessions: revoked, or past the absolute expiry, more than 7 days ago; its refresh tokens
//     go with it (ON DELETE CASCADE). An idle-expired session waits for its absolute expiry (the
//     guard allows only revoked or absolutely expired sessions).
//   - refresh_tokens: expired more than 7 days ago (a token of a live session included).
//   - user_credential_tokens, otp_challenges: consumed (used or superseded), or expired, more than
//     7 days ago.
// Each table is cleaned in one bounded batch (ids picked once in a CTE, FOR UPDATE SKIP LOCKED so an
// overlapping run skips instead of waiting); `more` says that some batch was full and another call
// is needed. Deleting is idempotent: a second call finds nothing new.
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';

/** How long a dead row is kept before cleanup removes it. */
export const TOKEN_RETENTION_DAYS = 7;
/** Largest batch per table and call. */
export const TOKEN_CLEANUP_BATCH_MAX = 1000;

export interface TokenCleanupResult {
  readonly sessions: number;
  readonly refreshTokens: number;
  readonly credentialTokens: number;
  readonly otpChallenges: number;
  /** Some table had a full batch: call again (another job) to continue. */
  readonly more: boolean;
}

const options = z.strictObject({ batch: z.int().min(1).max(TOKEN_CLEANUP_BATCH_MAX) });
const CUTOFF = sql.raw(`now() - interval '${TOKEN_RETENTION_DAYS} days'`);
const TENANT = sql`current_setting('app.tenant_id')::uuid`;

/** Deletes up to `batch` rows of `table` matching `dead` (SQL over the table's own columns). */
async function deleteBatch(tx: Tx, table: string, dead: SQL, batch: number): Promise<number> {
  const name = sql.identifier(table);
  // A MATERIALIZED CTE picks the ids exactly once: `id IN (SELECT ... LIMIT n)` may be rescanned
  // by the plan and, with SKIP LOCKED, return other rows each time (more than n deleted).
  const result = await tx.execute(sql`
    WITH picked AS MATERIALIZED (
      SELECT id FROM ${name}
       WHERE tenant_id = ${TENANT} AND (${dead})
       ORDER BY id LIMIT ${batch}
         FOR UPDATE SKIP LOCKED)
    DELETE FROM ${name} AS t USING picked WHERE t.id = picked.id`);
  return result.rowCount ?? 0;
}

/** One bounded cleanup pass over the four tables of tx's tenant (see the header). Throws a
 * ZodError on invalid options, before any SQL. */
export async function cleanupExpiredTokens(
  tx: Tx,
  input: { readonly batch: number },
): Promise<TokenCleanupResult> {
  const { batch } = options.parse(input);
  // Sessions first: their refresh tokens leave with them (cascade), whatever their own expiry.
  const sessions = await deleteBatch(
    tx,
    'user_sessions',
    sql`revoked_at < ${CUTOFF} OR expires_at < ${CUTOFF}`,
    batch,
  );
  const refreshTokens = await deleteBatch(tx, 'refresh_tokens', sql`expires_at < ${CUTOFF}`, batch);
  const consumedOrExpired = sql`consumed_at < ${CUTOFF} OR expires_at < ${CUTOFF}`;
  const credentialTokens = await deleteBatch(
    tx,
    'user_credential_tokens',
    consumedOrExpired,
    batch,
  );
  const otpChallenges = await deleteBatch(tx, 'otp_challenges', consumedOrExpired, batch);
  const counts = [sessions, refreshTokens, credentialTokens, otpChallenges];
  return {
    sessions,
    refreshTokens,
    credentialTokens,
    otpChallenges,
    more: counts.some((n) => n === batch),
  };
}
