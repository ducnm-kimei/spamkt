// S35-02c: a recipient stays `sent` when the send result is unknown (never resent), so the unknown
// outcome is derived from its message at read time: old rows included, no new recipient status.
import { type SQL, sql } from 'drizzle-orm';

/** One messages primary-key lookup per recipient; keep it a scalar subquery (no EXISTS or join). */
const messageOf = (alias: string, value: SQL): SQL => {
  const r = sql.raw(alias);
  return sql`(SELECT ${value} FROM messages um WHERE um.tenant_id = ${r}.tenant_id
    AND um.id = ${r}.message_id AND um.sent_at = ${r}.message_sent_at)`;
};

/** True when Zalo never confirmed the message of a `sent` recipient; `alias` is trusted SQL. */
export const recipientUnknownSql = (alias: string): SQL =>
  sql`CASE WHEN ${sql.raw(alias)}.status = 'sent'
    THEN coalesce(${messageOf(alias, sql`um.send_status = 'unknown'`)}, false) ELSE false END`;

/** Report code of an unknown result (`sdk_216`, `sdk_m3` for -3, `no_code`); NULL for any other. */
export const recipientUnknownCodeSql = (alias: string): SQL =>
  sql`CASE WHEN ${sql.raw(alias)}.status = 'sent' THEN ${messageOf(
    alias,
    sql`CASE WHEN um.send_status = 'unknown'
      THEN coalesce('sdk_' || replace(um.send_sdk_code::text, '-', 'm'), 'no_code') END`,
  )} END`;
