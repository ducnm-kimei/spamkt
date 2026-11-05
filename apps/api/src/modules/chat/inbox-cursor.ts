// S2-13: keyset cursor of the inbox lists, opaque to clients (only this API reads it). It keeps the
// PostgreSQL microseconds a JS Date drops, so rows less than 1 ms apart are never skipped/repeated.
export interface InboxCursor {
  /** Microsecond UTC instant, `YYYY-MM-DDTHH:MM:SS.ffffffZ`. */
  at: string;
  id: string;
}

const CURSOR = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z\|([0-9a-f-]{36})$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const encodeInboxCursor = (at: string, id: string): string =>
  Buffer.from(`${at}|${id}`).toString('base64url');

/** undefined: malformed or not a real calendar instant (the caller answers 400). */
export function decodeInboxCursor(cursor: string): InboxCursor | undefined {
  const m = CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (m === null || !UUID.test(m[8]!)) return undefined;
  const at = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`;
  const ms = `${at.slice(0, 23)}Z`;
  const parsed = new Date(ms);
  // Round trip: 2026-02-31 or year 0000 would otherwise reach PostgreSQL as 22008 (a 500).
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString() !== ms ||
    parsed.getUTCFullYear() < 2000
  ) {
    return undefined;
  }
  return { at, id: m[8]!.toLowerCase() };
}
