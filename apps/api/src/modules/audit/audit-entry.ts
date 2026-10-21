// Audit event contract (CLAUDE.md invariants 3, 7 and 8, tenant-data skill "Audit log"). A CLOSED
// catalogue: every action names its object type and the only fields its before/after may hold.
// Audit stores ids and codes, never business content (owner decision 1(a) on #89): no free text, no
// URLs, headers or user-agent strings, no names, phone numbers, message content, cookies, tokens,
// passwords or skin/health data. A field whose value is personal or free text is a CHANGED field:
// it only records that it changed, as the fixed marker AUDIT_CHANGED. Its input must be that marker
// or a Sensitive box, which is replaced by the marker without ever being revealed; a plain value is
// rejected, so plaintext cannot slip through by mistake. Unknown actions, unknown fields and values
// outside their bounded shape fail closed (AuditError AUDIT_ENTRY_INVALID, no input retained).
// Channel: `channel.connect` stays ONE owner-only permission, but connect, QR rescan and removal are
// three distinct stored actions (owner decision, 21/10, #83).
// This file defines the contracts; each business operation records its event in its own task.
import { z } from 'zod';
import { Sensitive } from '../../platform/crypto/sensitive.js';

/** The only value a CHANGED field is stored as. */
export const AUDIT_CHANGED = 'đã thay đổi';

const CODE = /^[a-z][a-z0-9_]{0,62}$/;
const PERMISSION_GRANT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+:(own|assigned|branch|all)$/;
const MAX_LIST = 200;

// Field kinds: bounded shapes only. No kind accepts arbitrary text.
const code = z.string().regex(CODE);
const uuid = z.uuid();
const uuids = z.array(uuid).max(MAX_LIST);
const count = z.number().int().min(0).max(2_147_483_647);
/** `module.action:scope`, e.g. `chat.view:branch`. */
const grants = z.array(z.string().regex(PERMISSION_GRANT)).max(MAX_LIST);
const changed = z.union([z.literal(AUDIT_CHANGED), z.custom<Sensitive<unknown>>(Sensitive.is)]);
const flag = z.boolean();
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

type Fields = Record<string, z.ZodType>;
interface ActionDefinition {
  readonly objectType: string;
  readonly fields: Fields;
}
const define = (objectType: string, fields: Fields = {}): ActionDefinition =>
  Object.freeze({ objectType, fields: Object.freeze(fields) });

const roleFields = { name: changed, permissions: grants };
const assignmentFields = { roleId: uuid, branchId: uuid };
const channelFields = { branchId: uuid, channelType: z.enum(['zca', 'zalo_oa']) };
const campaignFields = {
  name: changed,
  template: changed, // message content: never stored
  audience: changed,
  kind: z.enum(['broadcast', 'event', 'drip', 'reactivation']),
  sendWindowStart: hhmm,
  sendWindowEnd: hhmm,
  maxPerCustomerPerWeek: count,
  hourlyLimit: count,
  dailyLimit: count,
  branchIds: uuids,
};

/** Every auditable action. Names are dotted lowercase codes (audit_logs_action_format). */
export const AUDIT_ACTIONS = Object.freeze({
  'auth.login_succeeded': define('user', { method: z.enum(['password']) }),
  'auth.login_failed': define('user', {
    method: z.enum(['password']),
    reason: z.enum(['invalid_credentials', 'locked', 'disabled', 'unknown_user']),
  }),
  'role.created': define('role', roleFields),
  'role.updated': define('role', roleFields),
  'role.deleted': define('role', roleFields),
  'user_role.assigned': define('user', assignmentFields),
  'user_role.revoked': define('user', assignmentFields),
  'channel.connected': define('channel_account', channelFields),
  'channel.rescanned': define('channel_account', channelFields),
  'channel.removed': define('channel_account', channelFields),
  /** One event per view of skin/health data; `sections` names what was shown, never its content. */
  'customer.clinical_viewed': define('customer', { sections: z.array(code).max(MAX_LIST) }),
  'customer.phone_viewed': define('customer'),
  'customer.exported': define('customer_export', {
    format: z.enum(['csv', 'xlsx']),
    rowCount: count,
    branchIds: uuids,
    fields: z.array(code).max(MAX_LIST),
    fullPhone: flag,
  }),
  'conversation.deleted': define('conversation', { branchId: uuid, channelAccountId: uuid }),
  'campaign.created': define('campaign', campaignFields),
  'campaign.approved': define('campaign'),
  'campaign.stopped': define('campaign', { reason: z.enum(['manual', 'error_rate', 'completed']) }),
  'campaign.config_changed': define('campaign', campaignFields),
  'tenant.settings_changed': define('tenant', {
    lockScreenPrivacy: flag,
    autoApproveBookings: flag,
    displayName: changed,
    settingKeys: z.array(code).max(MAX_LIST),
  }),
} as const satisfies Record<string, ActionDefinition>);

export type AuditAction = keyof typeof AUDIT_ACTIONS;
export const AUDIT_ACTION_NAMES = Object.freeze(
  Object.keys(AUDIT_ACTIONS),
) as readonly AuditAction[];

/** Who acted: a user (id required), the system (jobs, campaigns) or the Zalo gateway. */
export type AuditActor =
  { kind: 'user'; id: string } | { kind: 'system'; id?: string } | { kind: 'gateway'; id?: string };

export interface AuditEntry {
  action: AuditAction;
  actor: AuditActor;
  /** Id of the object acted on; the object type comes from the action. */
  objectId?: string;
  /** Allowlisted fields of the action only; for a non-change event `after` holds its details. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /** Request context: stored on the audit row only, never put in the outbox payload. */
  context?: { ip?: string; device?: 'desktop' | 'mobile' | 'tablet' | 'other'; requestId?: string };
}

/** The validated entry, every CHANGED field already replaced by AUDIT_CHANGED (JSON-safe). */
export interface SanitizedAuditEntry {
  action: AuditAction;
  objectType: string;
  actor: { kind: AuditActor['kind']; id: string | null };
  objectId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  context: { ip: string | null; device: string | null; requestId: string | null };
}

const MESSAGES = {
  AUDIT_ENTRY_INVALID: 'the audit entry does not match the audit event contract',
  AUDIT_DB_FAILED: 'writing the audit event failed',
} as const;

/**
 * Stable `code`, plus the SQLSTATE when the write failed. The message is fixed: it never holds the
 * entry, SQL or parameters, and no cause (Zod issues, driver error) is kept.
 */
export class AuditError extends Error {
  override readonly name = 'AuditError';
  constructor(
    readonly code: keyof typeof MESSAGES,
    readonly sqlState?: string,
  ) {
    super(MESSAGES[code]);
  }
}

const actorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user'), id: uuid }),
  z.strictObject({ kind: z.literal('system'), id: uuid.optional() }),
  z.strictObject({ kind: z.literal('gateway'), id: uuid.optional() }),
]);
const contextSchema = z.strictObject({
  ip: z.union([z.ipv4(), z.ipv6()]).optional(),
  device: z.enum(['desktop', 'mobile', 'tablet', 'other']).optional(),
  requestId: uuid.optional(),
});

// Built once per action: strict objects reject unknown fields at every level.
const entrySchemas = new Map(
  Object.entries(AUDIT_ACTIONS).map(([action, { fields }]) => {
    const values = z.strictObject(fields).partial().optional();
    return [
      action,
      z.strictObject({
        action: z.literal(action),
        actor: actorSchema,
        objectId: uuid.optional(),
        before: values,
        after: values,
        context: contextSchema.optional(),
      }),
    ] as const;
  }),
);

/** Sensitive boxes become the marker; nothing is revealed or coerced. */
const mask = (values: Record<string, unknown> | undefined) =>
  values === undefined
    ? null
    : Object.fromEntries(
        Object.entries(values).map(([k, v]) => [k, Sensitive.is(v) ? AUDIT_CHANGED : v]),
      );

/** Validates an entry against its action's contract; throws AUDIT_ENTRY_INVALID otherwise. */
export function sanitizeAuditEntry(entry: unknown): SanitizedAuditEntry {
  const action = (entry as { action?: unknown } | null | undefined)?.action;
  const schema =
    typeof action === 'string' && Object.hasOwn(AUDIT_ACTIONS, action)
      ? entrySchemas.get(action)
      : undefined;
  const parsed = schema?.safeParse(entry);
  if (!parsed?.success) throw new AuditError('AUDIT_ENTRY_INVALID');
  const { data } = parsed;
  const name = data.action as AuditAction;
  return {
    action: name,
    objectType: AUDIT_ACTIONS[name].objectType,
    actor: { kind: data.actor.kind, id: data.actor.id ?? null },
    objectId: data.objectId ?? null,
    before: mask(data.before),
    after: mask(data.after),
    context: {
      ip: data.context?.ip ?? null,
      device: data.context?.device ?? null,
      requestId: data.context?.requestId ?? null,
    },
  };
}
