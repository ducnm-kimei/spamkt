// Platform audit event contract (S1-15c; US-AUD-03, Q-17 (a); CLAUDE.md invariants 7 and 8). The
// platform_audit_logs twin of modules/audit/audit-entry.ts: a CLOSED catalogue, per action whether
// an admin id is required or optional and the only `after` fields, each a bounded id,
// count or closed code. Never stored: the submitted email or any identifier, a password or its
// hash, a TOTP code, secret or enrolment URI, a token or digest, a name. Anything outside the
// contract fails closed (AUDIT_ENTRY_INVALID, no input kept). Request context (IP, request id) is
// metadata: a malformed value is dropped, never fatal.
//
// admin_id is the Super Admin the event is about: the actor for what an admin does, the account
// concerned for what the system or the container CLI does (refresh reuse, account creation and
// resets: the CLI has no logged-in admin), null when none is known (a failed login with an unknown
// or malformed email). Every action below is tenant-free (target_tenant_id NULL); tenant-targeted
// platform actions, written to both audits, come with S1-16.
import { isValidRequestId } from '@spamkt/logger';
import { z } from 'zod';
import { LOCKOUT_LEVEL_MAX, PLATFORM_SESSION_REVOKE_REASONS } from '../../../db/schema/index.js';
import { AuditError, ipOf } from '../../audit/audit-entry.js';

const uuid = z.uuid();
const count = z.number().int().min(0).max(2_147_483_647);

type AdminRule = 'required' | 'optional';
const define = <R extends AdminRule, F extends Record<string, z.ZodType>>(admin: R, fields: F) =>
  Object.freeze({ admin, fields: Object.freeze(fields) });

/** Failed-login reasons where no admin is known: no admin id is recorded. */
export const ANONYMOUS_PLATFORM_LOGIN_FAILURES = Object.freeze([
  'unknown_admin',
  'malformed_email',
  'rate_limited',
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
  // time step was already consumed. `disabled`: a disabled account's credentials were right.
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
  'platform.auth.session_revoked': define('required', {
    sessionId: uuid,
    reason: z.enum(PLATFORM_SESSION_REVOKE_REASONS),
  }),
  'platform.auth.lockout_cleared': define('required', {
    lockoutLevel: z.number().int().min(0).max(LOCKOUT_LEVEL_MAX),
  }),
  // Container CLI (S1-15h): the account concerned; resets report how many sessions they revoked.
  'platform.admin.created': define('required', {}),
  'platform.admin.password_reset': define('required', { revokedSessions: count }),
  'platform.admin.totp_reset': define('required', { revokedSessions: count }),
});

export type PlatformAuditAction = keyof typeof PLATFORM_AUDIT_ACTIONS;
type Def<N extends PlatformAuditAction> = (typeof PLATFORM_AUDIT_ACTIONS)[N];
type AdminField<R extends AdminRule> = R extends 'required'
  ? { adminId: string }
  : { adminId?: string };

/** Request context: an IP and an X-Request-Id, as the API accepts them. */
export interface PlatformAuditContext {
  ip?: string;
  requestId?: string;
}

/** One entry per action: action, admin rule and `after` fields checked at compile time. */
export type PlatformAuditEntryOf<N extends PlatformAuditAction> = {
  action: N;
  after?: Partial<z.input<z.ZodObject<Def<N>['fields']>>>;
  context?: PlatformAuditContext;
} & AdminField<Def<N>['admin']>;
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
      after: z.strictObject(d.fields).partial().optional(),
      context: z.custom<PlatformAuditContext>(() => true).optional(), // parsed leniently below
    }),
  ]),
);
const ANONYMOUS = new Set<unknown>(ANONYMOUS_PLATFORM_LOGIN_FAILURES);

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
  if (data.action === 'platform.auth.login_failed') {
    // Required: a failure without a reason says nothing. The admin id goes with known accounts only.
    const reason = data.after?.reason;
    if (reason === undefined || ANONYMOUS.has(reason) !== (data.adminId === undefined)) {
      throw new AuditError('AUDIT_ENTRY_INVALID');
    }
  }
  const c = (typeof data.context === 'object' && data.context !== null ? data.context : {}) as {
    ip?: unknown;
    requestId?: unknown;
  };
  return {
    action: data.action,
    adminId: data.adminId ?? null,
    after: data.after ?? null,
    ip: ipOf(c.ip),
    requestId: isValidRequestId(c.requestId) ? c.requestId : null,
  };
}
