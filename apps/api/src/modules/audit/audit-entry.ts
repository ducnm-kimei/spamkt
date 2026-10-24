// Audit event contract (CLAUDE.md invariants 3, 7 and 8, tenant-data skill "Audit log"). A CLOSED
// catalogue: per action its object type, whether the object id is required, the actor kinds allowed
// and the only before/after fields. AuditEntry is derived from these schemas (z.input), so a
// misspelt action, field or actor also fails at compile time. Audit stores ids and codes, never
// business content (owner decision 1(a) on #89): no free text, URLs, headers, names, phone numbers,
// message content, secrets or skin/health data. A personal or free-text field is CHANGED: stored only
// as AUDIT_CHANGED; its input must be that marker or a Sensitive (never revealed), a plain value is
// rejected. Anything else outside the contract fails closed (AUDIT_ENTRY_INVALID, no input kept).
// Request context (IP, device, request id) is metadata: a malformed value is dropped, never fatal.
// `channel.connect` is ONE owner-only permission; connect, QR rescan and removal are three actions
// (owner decision, 21/10, #83). Each business operation records its event in its own task.
import { isValidRequestId } from '@spamkt/logger';
import { CHANNEL_KINDS, auditPermissionGrantSchema } from '@spamkt/shared';
import { z } from 'zod';
import { LOCKOUT_LEVEL_MAX, SESSION_REVOKE_REASONS } from '../../db/schema/index.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';

/** The only value a CHANGED field is stored as: a language-neutral code the UI translates. */
export const AUDIT_CHANGED = 'changed';

const CODE = /^[a-z][a-z0-9_]{0,62}$/;
const MAX_LIST = 200;

// Field kinds: bounded shapes only. No kind accepts arbitrary text.
const code = z.string().regex(CODE);
const uuid = z.uuid();
const uuids = z.array(uuid).max(MAX_LIST);
const count = z.number().int().min(0).max(2_147_483_647);
/**
 * `{ permission, scope }` snapshots: unknown permissions and scopes are rejected, but not a pair the
 * catalogue no longer accepts, so a role's history stays recordable after a scope-set change.
 */
const grants = z.array(auditPermissionGrantSchema).max(MAX_LIST);
const changed = z.union([z.literal(AUDIT_CHANGED), z.custom<Sensitive<unknown>>(Sensitive.is)]);
const flag = z.boolean();
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

// Actors. `anonymous` is an unauthenticated caller (failed login): no id, username or phone. No
// action is performed by the Zalo gateway yet (audit_logs still allows 'gateway' for later).
const userActor = z.strictObject({ kind: z.literal('user'), id: uuid });
const systemActor = z.strictObject({ kind: z.literal('system'), id: uuid.optional() });
const anonymousActor = z.strictObject({ kind: z.literal('anonymous') });
type ActorSchema = typeof userActor | typeof systemActor | typeof anonymousActor;
export type AuditActor = z.input<ActorSchema>;
const BY_USER = [userActor] as const;
const REQUIRED = uuid; // object id when the action targets an object
const OPTIONAL = uuid.optional(); // only where none may be known (failed login)

type Actors = readonly [ActorSchema, ...ActorSchema[]];
type IdSchema = typeof REQUIRED | typeof OPTIONAL;
type Fields = Record<string, z.ZodType>;
const define = <const A extends Actors, O extends IdSchema, F extends Fields>(
  objectType: string,
  actors: A,
  objectId: O,
  fields = {} as F,
) => Object.freeze({ objectType, actors, objectId, fields: Object.freeze(fields) });

const roleFields = { name: changed, permissions: grants };
const assignmentFields = { roleId: uuid, branchId: uuid };
const channelFields = { branchId: uuid, channelType: z.enum(CHANNEL_KINDS) };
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
  // Tenant authentication (S1-07; US-TEN-01..03, US-AUD-01). Never the submitted identifier, a
  // password, a token or a digest: only which KIND of identifier was typed, ids and closed codes.
  // objectId: the user who logged in; sessionId the session it opened.
  'auth.login_succeeded': define('user', BY_USER, REQUIRED, {
    method: z.enum(['password']),
    identifierKind: z.enum(['phone', 'email']),
    sessionId: uuid,
  }),
  // Standalone only (AuditWriter.recordStandalone): objectId is the matched user's id, if any.
  // `malformed_identifier`: neither a phone nor an email; `invited`: no password set yet.
  'auth.login_failed': define('user', [anonymousActor], OPTIONAL, {
    method: z.enum(['password']),
    identifierKind: z.enum(['phone', 'email']),
    reason: z.enum([
      'invalid_credentials',
      'locked',
      'disabled',
      'invited',
      'unknown_user',
      'malformed_identifier',
      'otp_failed',
    ]),
  }),
  // objectId: the session the user closed (its auth.session_revoked, reason self, goes with it).
  'auth.logout': define('session', BY_USER, REQUIRED, { userId: uuid }),
  // objectId: the revoked session. The user revokes their own (self) or a manager another's; the
  // system revokes on refresh-token reuse, disable, password change or tenant suspension.
  'auth.session_revoked': define('session', [userActor, systemActor], REQUIRED, {
    userId: uuid,
    reason: z.enum(SESSION_REVOKE_REASONS),
  }),
  // objectId: the user whose expired account lock was cleared (once, at the next attempt).
  'auth.lockout_cleared': define('user', [systemActor], REQUIRED, {
    lockoutLevel: z.number().int().min(0).max(LOCKOUT_LEVEL_MAX),
  }),
  'role.created': define('role', BY_USER, REQUIRED, roleFields),
  'role.updated': define('role', BY_USER, REQUIRED, roleFields),
  'role.deleted': define('role', BY_USER, REQUIRED, roleFields),
  // objectId: the user whose role changed.
  'user_role.assigned': define('user', BY_USER, REQUIRED, assignmentFields),
  'user_role.revoked': define('user', BY_USER, REQUIRED, assignmentFields),
  'channel.connected': define('channel_account', BY_USER, REQUIRED, channelFields),
  'channel.rescanned': define('channel_account', BY_USER, REQUIRED, channelFields),
  'channel.removed': define('channel_account', BY_USER, REQUIRED, channelFields),
  /** One event per view of skin/health data; `sections` names what was shown, never its content. */
  'customer.clinical_viewed': define('customer', BY_USER, REQUIRED, {
    sections: z.array(code).max(MAX_LIST),
  }),
  'customer.phone_viewed': define('customer', BY_USER, REQUIRED),
  // objectId: the export job; its scope is in branchIds/fields.
  'customer.exported': define('customer_export', BY_USER, REQUIRED, {
    format: z.enum(['csv', 'xlsx']),
    rowCount: count,
    branchIds: uuids,
    fields: z.array(code).max(MAX_LIST),
    fullPhone: flag,
  }),
  'conversation.deleted': define('conversation', BY_USER, REQUIRED, {
    branchId: uuid,
    channelAccountId: uuid,
  }),
  'campaign.created': define('campaign', BY_USER, REQUIRED, campaignFields),
  'campaign.approved': define('campaign', BY_USER, REQUIRED),
  // The system stops a campaign itself when its error rate passes the threshold (invariant 6).
  'campaign.stopped': define('campaign', [userActor, systemActor], REQUIRED, {
    reason: z.enum(['manual', 'error_rate', 'completed']),
  }),
  'campaign.config_changed': define('campaign', BY_USER, REQUIRED, campaignFields),
  // objectId: the tenant itself.
  'tenant.settings_changed': define('tenant', BY_USER, REQUIRED, {
    lockScreenPrivacy: flag,
    autoApproveBookings: flag,
    displayName: changed,
    settingKeys: z.array(code).max(MAX_LIST),
  }),
});

export type AuditAction = keyof typeof AUDIT_ACTIONS;
export const AUDIT_ACTION_NAMES = Object.freeze(
  Object.keys(AUDIT_ACTIONS),
) as readonly AuditAction[];

const DEVICES = ['desktop', 'mobile', 'tablet', 'other'] as const;
/** Request context: stored on the audit row only, never put in the outbox payload. */
export interface AuditContext {
  ip?: string;
  device?: (typeof DEVICES)[number];
  /** As the API accepts it (X-Request-Id): the logger's own validator. */
  requestId?: string;
}

const entrySchemaOf = <N extends string, D extends ReturnType<typeof define>>(action: N, d: D) => {
  const fields = d.fields as D['fields'];
  const values = z.strictObject(fields).partial().optional();
  return z.strictObject({
    action: z.literal(action),
    actor: z.union(d.actors as D['actors']),
    objectId: d.objectId as D['objectId'],
    before: values,
    after: values,
    context: z.custom<AuditContext>(() => true).optional(), // parsed leniently by contextOf
  });
};
type EntrySchemas = {
  [N in AuditAction]: ReturnType<typeof entrySchemaOf<N, (typeof AUDIT_ACTIONS)[N]>>;
};
/** One entry per action: action, actor kinds, objectId and fields checked at compile time. */
export type AuditEntryOf<N extends AuditAction> = z.input<EntrySchemas[N]>;
export type AuditEntry = { [N in AuditAction]: AuditEntryOf<N> }[AuditAction];

// Built once per action: strict objects reject unknown fields at every level.
const entrySchemas = new Map<string, z.ZodType>(
  Object.entries(AUDIT_ACTIONS).map(([action, d]) => [action, entrySchemaOf(action, d)]),
);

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

const ip = z.union([z.ipv4(), z.ipv6()]);
/** A valid IP, else null. IPv4-mapped IPv6 (dual-stack) becomes IPv4; an IPv6 zone is stripped. */
function ipOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const zoned = /^([0-9a-f:.]+)%[\w.-]{1,64}$/i.exec(value)?.[1];
  const bare = zoned ?? value;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare)?.[1];
  if (mapped) return z.ipv4().safeParse(mapped).success ? mapped : null;
  return (zoned ? z.ipv6() : ip).safeParse(bare).success ? bare : null;
}

/** Keeps each well-formed context field and drops the rest: metadata never fails an audit. */
function contextOf(raw: unknown): SanitizedAuditEntry['context'] {
  const c = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const { device, requestId } = c;
  return {
    ip: ipOf(c.ip),
    device: (DEVICES as readonly unknown[]).includes(device) ? (device as string) : null,
    requestId: isValidRequestId(requestId) ? requestId : null,
  };
}

/** Sensitive boxes become the marker; nothing is revealed or coerced. */
const mask = (values: Record<string, unknown> | undefined) =>
  values === undefined
    ? null
    : Object.fromEntries(
        Object.entries(values).map(([k, v]) => [k, Sensitive.is(v) ? AUDIT_CHANGED : v]),
      );

/** An unknown user has no id: a failed login with reason unknown_user or malformed_identifier
 * cannot name one. */
const ANONYMOUS_REASONS = new Set<unknown>(['unknown_user', 'malformed_identifier']);
const contradicts = (d: { action: string; objectId?: string; after?: { reason?: unknown } }) =>
  d.action === 'auth.login_failed' &&
  d.objectId !== undefined &&
  ANONYMOUS_REASONS.has(d.after?.reason);

/** Validates an entry against its action's contract; throws AUDIT_ENTRY_INVALID otherwise. */
export function sanitizeAuditEntry(entry: unknown): SanitizedAuditEntry {
  const action = (entry as { action?: unknown } | null | undefined)?.action;
  const schema =
    typeof action === 'string' && Object.hasOwn(AUDIT_ACTIONS, action)
      ? entrySchemas.get(action)
      : undefined;
  const parsed = schema?.safeParse(entry);
  if (!parsed?.success) throw new AuditError('AUDIT_ENTRY_INVALID');
  const data = parsed.data as {
    action: AuditAction;
    actor: { kind: AuditActor['kind']; id?: string };
    objectId?: string;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    context?: unknown;
  };
  if (contradicts(data)) throw new AuditError('AUDIT_ENTRY_INVALID');
  return {
    action: data.action,
    objectType: AUDIT_ACTIONS[data.action].objectType,
    actor: { kind: data.actor.kind, id: data.actor.id ?? null },
    objectId: data.objectId ?? null,
    before: mask(data.before),
    after: mask(data.after),
    context: contextOf(data.context),
  };
}
