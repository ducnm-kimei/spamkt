// Helpers shared by the two pools of platform/db (index.ts: spa_app, outbox-relay.ts: spa_relay).
// A leaf module: it imports neither of them, so they need not import each other. Private to
// platform/db (ESLint); index.ts re-exports what the rest of the API may use.
import { z } from 'zod';

/** What withTenant accepts as a tenant id; repositories reuse it so both checks stay identical. */
export const tenantIdSchema = z.uuid();

/**
 * SQLSTATE of a pg error, or of a driver (Drizzle) error wrapping one as `cause`; undefined for
 * anything else, including DbAccessError and OutboxRelayError (their codes are UPPER_SNAKE words,
 * never 5 characters with a digit). Repositories map on it.
 */
export function sqlStateOf(error: unknown): string | undefined {
  // A SQLSTATE always holds a digit, which tells it apart from a 5-letter errno such as EPIPE.
  const isState = (v: unknown): v is string =>
    typeof v === 'string' && /^(?=.*\d)[0-9A-Z]{5}$/.test(v);
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  if (isState(code)) return code;
  return isState(cause?.code) ? cause.code : undefined;
}
