// Audit log read contract (S1-23a; US-AUD-04, P-02; CLAUDE.md invariants 2, 7 and 8). GET
// /api/audit-logs is for `audit.view` (scope `all`; `branch` is not grantable until audit rows carry
// a branch). Strict query: the tenant comes only from the resolved Host. Nothing here can carry a
// personal or free-text value: before/after hold ids, counts, flags and closed codes, and a field
// that changed in a personal way is the marker `changed`.
import { z } from 'zod';
import { cursorSchema, pageLimitSchema } from './api-contracts.ts';

export const AUDIT_LOG_RANGE_DEFAULT_DAYS = 7;
export const AUDIT_LOG_RANGE_MAX_DAYS = 90;
export const AUDIT_LOG_PAGE_LIMIT_DEFAULT = 50;
export const AUDIT_LOG_PAGE_LIMIT_MAX = 100;

const DOTTED = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const CODE = /^[a-z][a-z0-9_]{0,62}$/;
/** Any 8-4-4-4-12 hex id: stored ids need not be RFC versions 1-8 (an older writer, a test value). */
const LOOSE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const looseUuid = z.string().regex(LOOSE_UUID);
const lower = z.uuid().transform((v) => v.toLowerCase());
const instant = z.iso.datetime({ offset: true }).transform((v) => new Date(v));

/** GET /api/audit-logs query. Window: `from` (default `to` minus 7 days) to `to` (default now),
 * at most 90 days, so only a few monthly partitions are scanned. */
export const auditLogListQuerySchema = z
  .strictObject({
    from: instant.optional(),
    to: instant.optional(),
    actorId: lower.optional(),
    action: z.string().max(80).regex(DOTTED).optional(),
    objectType: z.string().regex(CODE).optional(),
    objectId: lower.optional(),
    cursor: cursorSchema.optional(),
    limit: pageLimitSchema
      .default(AUDIT_LOG_PAGE_LIMIT_DEFAULT)
      .refine((n) => n <= AUDIT_LOG_PAGE_LIMIT_MAX),
  })
  .refine((q) => q.from === undefined || q.to === undefined || q.from <= q.to)
  .refine(
    (q) =>
      q.from === undefined ||
      q.to === undefined ||
      q.to.getTime() - q.from.getTime() <= AUDIT_LOG_RANGE_MAX_DAYS * 86_400_000,
  );
export type AuditLogListQuery = z.infer<typeof auditLogListQuerySchema>;

const auditValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.boolean(),
    z.number(),
    z.string().max(80),
    z.null(),
    z.array(auditValue).max(200),
    z.record(z.string(), auditValue),
  ]),
);

export const auditLogEntrySchema = z.strictObject({
  id: looseUuid,
  createdAt: z.iso.datetime(),
  actor: z.strictObject({
    kind: z.enum(['user', 'system', 'gateway', 'anonymous', 'platform', 'customer']),
    id: looseUuid.nullable(),
    /** Current display name of a staff actor; null for every other kind (a customer actor never carries a name). */
    name: z.string().nullable(),
  }),
  action: z.string(),
  objectType: z.string(),
  objectId: looseUuid.nullable(),
  before: z.record(z.string(), auditValue).nullable(),
  after: z.record(z.string(), auditValue).nullable(),
  ip: z.string().nullable(),
  device: z.string().nullable(),
  requestId: looseUuid.nullable(),
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

export const auditLogListResponseSchema = z.strictObject({
  items: z.array(auditLogEntrySchema).max(AUDIT_LOG_PAGE_LIMIT_MAX),
  nextCursor: cursorSchema.nullable(),
});
export type AuditLogListResponse = z.infer<typeof auditLogListResponseSchema>;
