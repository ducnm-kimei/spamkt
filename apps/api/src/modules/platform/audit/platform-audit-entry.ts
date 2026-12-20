// Platform audit event contract (S1-15c; US-AUD-03, Q-17 (a); CLAUDE.md invariants 7 and 8). The
// platform_audit_logs twin of modules/audit/audit-entry.ts: a CLOSED catalogue, per action whether
// an admin id is required or optional and its `after` fields, ALL required, each a bounded id,
// count or closed code (an action without fields takes no `after`; stored NULL). Never stored: the
// submitted email or any identifier, a password or its hash, a TOTP code, secret or enrolment URI,
// a token or digest, a name. Anything outside the contract fails closed (AUDIT_ENTRY_INVALID, no
// input kept). Request context (IP, request id) is metadata, parsed by the tenant audit's
// contextOf: a malformed value is dropped, never fatal; the platform audit stores no device.
//
// admin_id is the Super Admin the event is about: the actor for what an admin does, the account
// concerned for what the system or the container CLI does (`by` says which: refresh reuse, account
// creation and resets; the CLI has no logged-in admin), null when none is known (a failed login
// with an unknown or malformed email). Every action below is tenant-free (target_tenant_id NULL);
// the 8 tenant-targeted platform actions (written to both audits) are defined in SQL, in
// platform_record_tenant_audit (migration 0024, extended in 0091); a typed TS wrapper mirroring them
// comes in a later PR. PLATFORM_TENANT_AUDIT_ACTIONS below lists them so a test can pin the TS and
// SQL sets together.
import { z } from 'zod';
import { LOCKOUT_LEVEL_MAX, PLATFORM_SESSION_REVOKE_REASONS } from '../../../db/schema/index.js';
import { AuditError, contextOf } from '../../audit/audit-entry.js';

const uuid = z.uuid();
const count = z.number().int().min(0).max(2_147_483_647);
/** Who did it: the admin itself, the system (refresh reuse) or the container CLI (S1-15h). */
const PLATFORM_ACTORS = ['admin', 'system', 'cli'] as const;
type PlatformActor = (typeof PLATFORM_ACTORS)[number];
const by = z.enum(PLATFORM_ACTORS);
/** Who managed an account (platform.admin.*): the container CLI or another admin. */
const managedBy = z.enum(['cli', 'admin']);

type AdminRule = 'required' | 'optional';
const define = <R extends AdminRule, F extends Record<string, z.ZodType>>(admin: R, fields: F) =>
  Object.freeze({ admin, fields: Object.freeze(fields) });

/** Failed-login reasons where no admin is known: no admin id is recorded. */
export const ANONYMOUS_PLATFORM_LOGIN_FAILURES = Object.freeze([
  'unknown_admin',
  'malformed_email',
  'rate_limited',
] as const);

/**
 * The tenant-targeted platform actions accepted by the SQL function platform_record_tenant_audit
 * (migrations 0024 and 0091, closed catalogue). Not in PLATFORM_AUDIT_ACTIONS: those are tenant-free.
 * platform-tenant-audit.test.ts checks that this list equals the set the function accepts.
 */
export const PLATFORM_TENANT_AUDIT_ACTIONS = Object.freeze([
  'platform.tenant.created',
  'platform.tenant.suspended',
  'platform.tenant.reactivated',
  'platform.tenant.domain_added',
  'platform.tenant.domain_removed',
  'platform.tenant.subscription_changed',
  'platform.tenant.owner_link_issued',
  // Stands for the whole default set copied into the first branch (booking frame, sample-service offer,
  // shift templates, weekly schedules, default warehouse `Kho chính`, S27-03); ids only, no separate action.
  'platform.tenant.booking_defaults_applied',
] as const);

/** Every auditable platform action. Dotted lowercase codes (platform_audit_logs_action_format). */
export const PLATFORM_AUDIT_ACTIONS = Object.freeze({
  // Login needs email + password + TOTP in one request (Q-16 (a)); sessionId: the session opened.
  'platform.auth.login_succeeded': define('required', {
    method: z.enum(['password_totp']),
    sessionId: uuid,
  }),
  // Standalone only (PlatformAuditWriter.recordStandalone). The admin id is recorded exactly when
  // the reason is not in ANONYMOUS_PLATFORM_LOGIN_FAILURES. `totp_replayed`: a valid code whose
  // time step was already consumed. `disabled`: the account is disabled (S1-15j: no password
  // is checked against it, as the tenant login).
  'platform.auth.login_failed': define('optional', {
    reason: z.enum([
      'invalid_credentials',
      'totp_failed',
      'totp_replayed',
      'locked',
      'disabled',
      ...ANONYMOUS_PLATFORM_LOGIN_FAILURES,
    ]),
  }),
  'platform.auth.logout': define('required', { sessionId: uuid }),
  // `by` is fixed by the reason (SESSION_REVOKER below).
  'platform.auth.session_revoked': define('required', {
    sessionId: uuid,
    reason: z.enum(PLATFORM_SESSION_REVOKE_REASONS),
    by,
  }),
  // The system clears an expired lock at the next attempt.
  'platform.auth.lockout_cleared': define('required', {
    lockoutLevel: z.number().int().min(0).max(LOCKOUT_LEVEL_MAX),
  }),
  // Account management by the container CLI (S1-15h) or another admin (S1-16): the account
  // concerned; resets and disabling report how many sessions they revoked.
  // `by`: the container CLI (S1-15h) or another admin (S1-16).
  'platform.admin.created': define('required', { by: managedBy }),
  'platform.admin.password_reset': define('required', { by: managedBy, revokedSessions: count }),
  'platform.admin.totp_reset': define('required', { by: managedBy, revokedSessions: count }),
  'platform.admin.disabled': define('required', { by: managedBy, revokedSessions: count }),
  'platform.admin.enabled': define('required', { by: managedBy }),
});

/** Who revokes a platform session for each reason (platform.auth.session_revoked). */
const SESSION_REVOKER: Readonly<
  Record<(typeof PLATFORM_SESSION_REVOKE_REASONS)[number], readonly PlatformActor[]>
> = {
  self: ['admin'],
  refresh_reuse: ['system'],
  password_changed: ['cli'],
  totp_reset: ['cli'],
  admin_disabled: ['cli', 'admin'],
};

export type PlatformAuditAction = keyof typeof PLATFORM_AUDIT_ACTIONS;
type Def<N extends PlatformAuditAction> = (typeof PLATFORM_AUDIT_ACTIONS)[N];
type AdminField<R extends AdminRule> = R extends 'required'
  ? { adminId: string }
  : { adminId?: string };
type AfterField<F extends Record<string, z.ZodType>> = keyof F extends never
  ? { after?: never }
  : { after: z.input<z.ZodObject<F>> };

/** Request context: an IP and an X-Request-Id, as the API accepts them. */
export interface PlatformAuditContext {
  ip?: string;
  requestId?: string;
}

/** One entry per action: action, admin rule and `after` fields checked at compile time. */
export type PlatformAuditEntryOf<N extends PlatformAuditAction> = {
  action: N;
  context?: PlatformAuditContext;
} & AdminField<Def<N>['admin']> &
  AfterField<Def<N>['fields']>;
export type PlatformAuditEntry = {
  [N in PlatformAuditAction]: PlatformAuditEntryOf<N>;
}[PlatformAuditAction];

/** The validated entry, ready for platform_audit_logs (JSON-safe). */
export interface SanitizedPlatformAuditEntry {
  action: PlatformAuditAction;
  adminId: string | null;
  after: Record<string, unknown> | null;
  ip: string | null;
  requestId: string | null;
}

const adminSchema = { required: uuid, optional: uuid.optional() } as const;
// Built once per action: strict objects reject unknown fields at every level.
const entrySchemas = new Map<string, z.ZodType>(
  Object.entries(PLATFORM_AUDIT_ACTIONS).map(([action, d]) => [
    action,
    z.strictObject({
      action: z.literal(action),
      adminId: adminSchema[d.admin],
      after:
        Object.keys(d.fields).length === 0 ? z.undefined().optional() : z.strictObject(d.fields),
      context: z.custom<PlatformAuditContext>(() => true).optional(), // parsed leniently below
    }),
  ]),
);
const ANONYMOUS = new Set<unknown>(ANONYMOUS_PLATFORM_LOGIN_FAILURES);

/** Cross-field rules a per-field schema cannot state. */
function contradicts(d: { action: string; adminId?: string; after?: Record<string, unknown> }) {
  if (d.action === 'platform.auth.login_failed') {
    return ANONYMOUS.has(d.after?.reason) !== (d.adminId === undefined);
  }
  if (d.action === 'platform.auth.session_revoked') {
    const allowed = SESSION_REVOKER[d.after?.reason as keyof typeof SESSION_REVOKER];
    return !allowed?.includes(d.after?.by as PlatformActor);
  }
  return false;
}

/** Validates an entry against its action's contract; throws AuditError AUDIT_ENTRY_INVALID. */
export function sanitizePlatformAuditEntry(entry: unknown): SanitizedPlatformAuditEntry {
  const action = (entry as { action?: unknown } | null | undefined)?.action;
  const schema =
    typeof action === 'string' && Object.hasOwn(PLATFORM_AUDIT_ACTIONS, action)
      ? entrySchemas.get(action)
      : undefined;
  const parsed = schema?.safeParse(entry);
  if (!parsed?.success) throw new AuditError('AUDIT_ENTRY_INVALID');
  const data = parsed.data as {
    action: PlatformAuditAction;
    adminId?: string;
    after?: Record<string, unknown>;
    context?: unknown;
  };
  if (contradicts(data)) throw new AuditError('AUDIT_ENTRY_INVALID');
  const { ip, requestId } = contextOf(data.context);
  return {
    action: data.action,
    adminId: data.adminId ?? null,
    after: data.after ?? null,
    ip,
    requestId,
  };
}
