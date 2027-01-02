// S1-22: how the matrix calls each tenant-surface route. ONE entry per `VERB /path` that the mounted
// app serves in an access mode other than platform/platform-entry; the matrix test fails when a
// mounted route has no entry (a new route must be given its four cases) or an entry has no route.
// An entry only says how to build a request (target kind, body); the expected status is derived
// from the route's own metadata (@RequirePermission / @Authenticated / @Public) and permissions.md.
import { createECDH, randomBytes, randomInt } from 'node:crypto';
import { NOTIFICATION_SETTINGS_DEFAULTS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { withTenant } from '../../src/platform/db/index.js';
import { PNG_1X1 } from './images.js';
import type { Actor, Loc, TenantWorld, World } from './permission-world.js';
import { addBranch, branchOf, PASSWORD } from './permission-world.js';

/** S15-03b: the active accounts linked to `branchId` (ascending ids), read as spa_app. */
async function activeAccountsOfBranch(tenantId: string, branchId: string): Promise<string[]> {
  const result = await withTenant(tenantId, (tx) =>
    tx.execute<{ id: string }>(sql`
      SELECT l.channel_account_id AS id FROM channel_account_branches l
      JOIN channel_accounts a ON a.tenant_id = l.tenant_id AND a.id = l.channel_account_id
      WHERE l.branch_id = ${branchId} AND a.lifecycle = 'active'
      ORDER BY l.channel_account_id
    `),
  );
  return result.rows.map((row) => row.id);
}

/** What `:id` of the route names. `none`: no id; `user`/`userSession`: a staff member (and one of
 * their sessions); `branch`, `role`: those records; `mySession`: a session of the caller. */
export type TargetKind =
  | 'none'
  | 'user'
  | 'userSession'
  | 'branch'
  | 'role'
  | 'mySession'
  | 'pushSubscription'
  | 'channelAccount'
  | 'conversation'
  | 'message'
  | 'customer'
  | 'segment';

export interface TargetRef {
  readonly id: string;
  readonly sessionId?: string;
  readonly loc?: Loc;
}

export interface BodyContext {
  readonly world: World;
  readonly tenant: TenantWorld;
  readonly actor: Actor;
  readonly target?: TargetRef;
}

export interface RouteSpec {
  readonly kind: TargetKind;
  /** Request body for the permitted call; async factories are resolved by callRoute. */
  readonly body?: (c: BodyContext) => unknown;
  /** Body that points into the OTHER tenant (kind `none` routes taking ids in the body) -> 404. */
  readonly foreignBody?: (c: BodyContext & { foreign: TenantWorld }) => unknown;
  /** Custom raw request headers/media type (e.g. the outbound image upload). */
  readonly request?: () => { contentType?: string; headers?: Record<string, string> };
  /** Status of the permitted call when it is not the handler's success status (an intentional
   * exception, listed in the report with `note`). */
  readonly ok?: number;
  /** Problem code of that permitted-but-not-2xx call. */
  readonly okCode?: string;
  /** Called once a permitted call has gone through (state a later call depends on). */
  readonly settle?: (c: BodyContext, body: unknown) => void;
  readonly note?: string;
  /** The target staff member must be in this status (default active). */
  readonly targetStatus?: 'invited' | 'disabled';
  /** A branch target that is created for the call (the action changes or archives it). */
  readonly fresh?: boolean;
  /** S4-05c: an @Authenticated route whose service needs ONE of these permissions (any scope):
   * an actor holding none of them is refused (403 PERMISSION_DENIED) before any lookup. */
  readonly anyOf?: readonly string[];
  /** An authenticated route whose service requires every listed permission: a holder of none of
   * them is refused (403), and for a non-`none` target each listed permission's scope must also
   * cover the target (otherwise 404 NOT_FOUND), in addition to the route permission's scope. */
  readonly allOf?: readonly string[];
  /** S4-08c: a permission whose `own` scope also passes the gate (the assigned performer). */
  readonly performerOwn?: string;
  /** S4-05c: a tenant-wide write that needs its permission chain-wide (`all`): a holder with a
   * smaller scope is refused (403 PERMISSION_DENIED) before any lookup. */
  readonly scopeAll?: boolean;
  /** S15-03c: the permitted call targets a fresh record (a branch made for it) that only a
   * chain-wide (`all`) holder reaches; any other holder gets the scoped 404 NOT_FOUND. */
  readonly outsideUnlessAll?: boolean;
}

/** A public route: anonymous call and its status. */
export interface PublicSpec {
  readonly status: number;
  readonly body?: unknown;
}

const phone = () => `+8490${randomInt(1_000_000, 9_999_999)}`;
const saleAt = (t: TenantWorld, loc: Loc) => [
  { branchId: branchOf(t, loc), roleId: t.roleIds.sale },
];

export const PUBLIC_SPECS: Record<string, PublicSpec> = {
  'GET /brand/info': { status: 200 },
  'GET /brand/icon/:name': { status: 404 },
  'GET /portal/public/home': { status: 404 },
  'GET /portal/public/manifest': { status: 404 },
  'GET /portal/public/branches': { status: 404 },
  'GET /portal/public/branches/:id': { status: 404 },
  'GET /portal/public/services': { status: 404 },
  'GET /portal/public/services/:id': { status: 404 },
  'GET /portal/public/packages': { status: 404 },
  'GET /portal/public/packages/:id': { status: 404 },
  'GET /portal/public/products': { status: 404 },
  'GET /portal/public/slots': { status: 404 },
  'POST /portal/auth/change-password': { status: 401 },
  'POST /portal/auth/login': { status: 400, body: {} },
  'POST /portal/auth/logout': { status: 401 },
  'POST /portal/auth/register': { status: 400, body: {} },
  'POST /portal/auth/reset': { status: 400, body: {} },
  'POST /portal/auth/start': { status: 400, body: {} },
  'POST /portal/auth/verify': { status: 400, body: {} },
  'GET /portal/me': { status: 401 },
  'GET /portal/me/orders': { status: 401 },
  'GET /portal/me/payments': { status: 401 },
  'GET /portal/me/balance-history': { status: 401 },
  'GET /portal/me/calls/current': { status: 401 },
  'GET /portal/me/calls/:id': { status: 401 },
  'POST /portal/me/calls': { status: 401 },
  'POST /portal/me/calls/:id/accept': { status: 401 },
  'POST /portal/me/calls/:id/end': { status: 401 },
  'GET /portal/me/treatment-history': { status: 401 },
  'GET /portal/me/appointments': { status: 401 },
  'GET /portal/me/appointments/:id': { status: 401 },
  'POST /portal/me/appointments': { status: 401 },
  'POST /portal/me/appointments/:id/accept-proposal': { status: 401 },
  'GET /portal/me/consents': { status: 401 },
  'POST /portal/me/consents': { status: 401 },
  'POST /portal/me/holds': { status: 401 },
  'GET /portal/me/packages/:id/clinical': { status: 401 },
  'GET /portal/me/packages': { status: 401 },
  'GET /portal/me/packages/:id': { status: 401 },
  'GET /portal/me/packages/:id/sessions': { status: 401 },
  'POST /portal/me/push-subscriptions': { status: 401 },
  'GET /portal/me/push-subscriptions': { status: 401 },
  'DELETE /portal/me/push-subscriptions': { status: 401 },
  'GET /healthz': { status: 200 },
  'GET /readyz': { status: 200 },
  'POST /auth/login': { status: 400, body: {} },
  'POST /auth/refresh': { status: 401 },
  'POST /auth/otp/verify': { status: 400, body: {} },
  'POST /auth/otp/resend': { status: 400, body: {} },
  'POST /auth/credential-token/consume': { status: 400, body: {} },
  // S4-09b: anonymous caller with an unusable token: the uniform 404 (usable tokens: public-booking-read-http.test.ts).
  'GET /public/booking/:token': { status: 404 },
  'GET /public/booking/:token/slots': { status: 404 },
  // S4-09c1: unusable tokens return 404 before body/key validation; live writes have HTTP tests.
  'POST /public/booking/:token/hold': { status: 404 },
  'POST /public/booking/:token/requests': { status: 404 },
  'POST /public/booking/:token/proposal/confirm': { status: 404 },
};

const pwOf = new Map<string, string>();

export const ROUTE_SPECS: Record<string, RouteSpec> = {
  'GET /portal-settings': { kind: 'none' },
  'POST /portal-settings/asset-uploads': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ kind: 'logo', contentType: 'image/png' }),
  },
  'POST /portal-settings/assets': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ kind: 'logo', uploadKey: 'x', version: 1 }),
    ok: 400,
    okCode: 'PORTAL_ASSET_INVALID',
  },
  'POST /portal-settings/assets/remove': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ kind: 'logo', version: 1 }),
    ok: 409,
    okCode: 'PORTAL_SETTINGS_NOT_SAVED',
  },
  'PUT /portal-settings': {
    kind: 'none',
    scopeAll: true,
    body: () => ({
      version: 99,
      enabled: false,
      displayName: 'Portal',
      intro: null,
      primaryColor: '#b6457f',
      showPrices: false,
      senderChannelAccountId: null,
      visitReminderText: null,
      consentTextVersion: null,
      termsVersion: null,
      clinicalDefaultPhotosVisible: true,
      clinicalDefaultNotesVisible: false,
    }),
    ok: 409,
    okCode: 'VERSION_CONFLICT',
  },
  'PUT /portal-settings/branches/:branchId': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 0, published: false, publicPhone: null, zaloUrl: null, sortOrder: 0 }),
    note: 'literal id malformed; four cases: test/portal/portal-settings-http.test.ts',
  },
  'PUT /portal-settings/services/:serviceId': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 0, published: false, sortOrder: 0 }),
    note: 'literal id malformed; four cases: test/portal/portal-settings-http.test.ts',
  },
  'PUT /portal-settings/packages/:packageId': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 0, published: false, sortOrder: 0 }),
    note: 'literal id malformed; cases: test/portal/portal-package-publication-http.test.ts',
  },
  'PUT /portal-settings/products/:productId': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 0, published: false, sortOrder: 0 }),
    note: 'literal id malformed; cases: test/portal/portal-product-publication-http.test.ts',
  },
  'GET /me/today': { kind: 'none', allOf: ['appointment.view', 'shift.view'] },
  'GET /me/schedule': {
    kind: 'none',
    ok: 400,
    okCode: 'BAD_REQUEST',
    note: 'the matrix driver omits the required query; a permitted caller reaches validation after the gate. Cases: test/shift/own-schedule-http.test.ts.',
  },
  'GET /dashboard': { kind: 'none' }, // S5-11b: any signed-in user; cards need their own permission
  'GET /tenant/booking': { kind: 'none' },
  'PATCH /tenant/booking': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ publicEnabled: true, consentTextVersion: 'v1' }),
  },
  'GET /channel-accounts/health': { kind: 'none' },
  'GET /channel-accounts/status': { kind: 'none' },
  'GET /channel-accounts': { kind: 'none' },
  // S15-03c (ADR 0003 M9): connect is scoped by branch; the fresh branch is reached by `all` only
  // (Quản lý at Q.1 gets 404). Branch-scoped successes: test/channel/channel-connect-manager-http.test.ts.
  'POST /channel-accounts': {
    kind: 'none',
    outsideUnlessAll: true,
    body: async ({ tenant }) => ({ branchId: await addBranch(tenant) }),
    foreignBody: ({ foreign }) => ({ branchId: foreign.q1 }),
  },
  'GET /channel-accounts/:id/qr': { kind: 'channelAccount' },
  'POST /channel-accounts/:id/rescan': {
    kind: 'channelAccount',
    body: () => ({ confirm: true }),
  },
  // The fixture account has not connected: a permitted call passes the gate and answers 409.
  'POST /channel-accounts/:id/sync-messages': {
    kind: 'channelAccount',
    ok: 409,
    okCode: 'CHANNEL_SYNC_NOT_CONNECTED',
    note: 'the fixture account is not connected; a permitted caller reaches the state check after the gate. 200 case: test/channel/channel-account.service.test.ts.',
  },
  'DELETE /channel-accounts/:id': { kind: 'channelAccount' },
  // S15-03b (ADR 0003 M9): the list is scoped (none: an empty page); the edit needs `all`. The
  // permitted PUT re-sends the branch's current active accounts (a no-op, no account loses its
  // last branch); the four cases with real changes: test/channel/channel-branch-links-http.test.ts.
  'GET /channel-accounts/branch-links': { kind: 'none' },
  'PUT /channel-accounts/branch-links/:id': {
    kind: 'branch',
    scopeAll: true,
    body: async ({ tenant, target }) => ({
      // No target: a call refused before any lookup (401/403), the body is never read.
      channelAccountIds:
        target === undefined ? [] : await activeAccountsOfBranch(tenant.tenantId, target.id),
      defaultChannelAccountId: null,
    }),
  },
  // S4-09a: the decorator checks appointment.create; the service also requires chat.send.
  // Real conversation/customer/branch scopes and successful sends: booking-link-http.test.ts.
  'POST /conversations/:id/booking-link': {
    kind: 'none',
    anyOf: ['chat.send'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ externalMessageId: uuidv7() }),
    note: 'A random conversation UUID returns 404 only after both functional permission gates.',
  },
  // S15-05c (ADR 0003 M10): the branch choices of a booking link, the same gates as the POST.
  'GET /conversations/:id/booking-link/branches': {
    kind: 'none',
    anyOf: ['chat.send'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'A random conversation UUID returns 404 only after both functional permission gates.',
  },
  // S36-02c: the matrix app has no call configuration; the scoped 404 comes before that 503.
  'GET /calls': { kind: 'none' },
  'POST /calls': {
    kind: 'none',
    allOf: ['chat.send'],
    body: () => ({ conversationId: uuidv7() }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random conversation: 404 after the permission gates. Other cases: test/call/call-http.test.ts',
  },
  'POST /calls/:id/accept': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random call: 404 after the permission gate. Other cases: test/call/call-http.test.ts',
  },
  // S36-05c: switching off needs no call configuration.
  'PUT /calls/duty': { kind: 'none', body: () => ({ onDuty: false }) },
  'POST /calls/:id/callback': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random callback: 404 after the permission gate. Other cases: test/call/call-duty.test.ts',
  },
  'POST /calls/:id/callback/done': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random callback: 404 after the permission gate. Other cases: test/call/call-duty.test.ts',
  },
  'POST /calls/:id/end': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random call: 404 after the permission gate. Other cases: test/call/call-http.test.ts',
  },
  'GET /conversations': { kind: 'none' },
  'GET /conversations/counts': { kind: 'none' },
  'GET /conversations/:id': { kind: 'conversation' },
  'GET /conversations/:id/messages': { kind: 'conversation' },
  'POST /conversations/:id/read': { kind: 'conversation', body: () => ({}) },
  'POST /conversations/:id/done': { kind: 'conversation', body: () => ({}) },
  'POST /conversations/:id/messages': {
    kind: 'conversation',
    body: () => ({ externalMessageId: uuidv7(), text: 'Da em nhan lich' }),
  },
  'POST /conversations/:id/images': {
    kind: 'conversation',
    body: () => PNG_1X1,
    request: () => ({
      contentType: 'image/png',
      headers: { 'x-client-message-id': uuidv7() },
    }),
  },
  'POST /messages/:id/retry': { kind: 'message' },
  // S3-06b: the fresh conversation sits in a fresh branch, so only chain-wide (`all`) holders of
  // chat.assign reach it; the assignee is the caller itself (chain-wide: eligible everywhere).
  'GET /conversations/:id/assignees': { kind: 'conversation' },
  // S3-17b: assignee suggestions, the scope of the write routes (chat.assign over the branch).
  'GET /conversations/:id/assignees/candidates': { kind: 'conversation' },
  'POST /conversations/:id/assignees': {
    kind: 'conversation',
    body: ({ actor }) => ({ userId: actor.userId, kind: 'sale' }),
  },
  'DELETE /conversations/:id/assignees/:userId': {
    kind: 'conversation',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :userId is not an assignee (404 after the permission and scope gates). Success: test/chat/assignees-http.test.ts and the S2 chat matrix.',
  },
  'POST /conversations/:id/assignees/:userId/transfer': {
    kind: 'conversation',
    body: ({ actor }) => ({ toUserId: actor.userId }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :userId is not an assignee (404 after the permission and scope gates). Success: test/chat/assignees-http.test.ts and the S2 chat matrix.',
  },
  // S3-07a: notes; the caller writes into the fresh conversation (send scope incl. the queue).
  'GET /conversations/:id/notes': { kind: 'conversation' },
  'POST /conversations/:id/notes': { kind: 'conversation', body: () => ({ body: 'Ghi chu' }) },
  'DELETE /conversations/:id/notes/:noteId': {
    kind: 'conversation',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :noteId is no note (404 after the permission and scope gates). Success: test/chat/notes-http.test.ts and the S2 chat matrix.',
  },
  // S3-09b: the original content of one recalled message (chat.recalled.view in the branch).
  'POST /conversations/:id/messages/:messageId/recalled-content': {
    kind: 'conversation',
    body: () => ({}),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :messageId is no recalled message (404 after the permission and scope gates). Four cases: test/chat/recalled-content-http.test.ts.',
  },
  // S3-07b: mention suggestions, the note-writing scope.
  'GET /conversations/:id/mentionable': { kind: 'conversation' },
  // S3-07c: the caller's own notifications (authenticated, no permission of their own).
  'GET /notifications': { kind: 'none' },
  'POST /notifications/read': { kind: 'none', body: () => ({ all: true }) },
  // S3-08c: quick replies rendered for one conversation (the send scope incl. the queue).
  'GET /conversations/:id/quick-replies': { kind: 'conversation' },
  // S3-08b: quick replies; created at the caller's first branch (chain-wide: q1), unique title.
  'GET /customers': { kind: 'none' },
  // S18-07a: bulk lookup; unknown or out-of-scope ids are omitted with 200, so no foreignBody.
  'POST /customers/lookup': { kind: 'none', body: () => ({ ids: [uuidv7()] }) },
  'GET /customers/:id': { kind: 'customer' }, // S3-10b
  // S11-06a: staff portal counter code, session revoke and app status (portal disabled in the
  // matrix tenant: GET answers the status, POSTs are refused with PORTAL_UNAVAILABLE).
  'GET /customers/:id/portal': { kind: 'customer' },
  'POST /customers/:id/portal/code': {
    kind: 'customer',
    allOf: ['customer.view'],
    body: () => ({ purpose: 'register' }),
    ok: 404,
    okCode: 'PORTAL_UNAVAILABLE',
    note: 'portal disabled in the matrix world; four cases: test/portal/portal-staff-http.test.ts',
  },
  // S24-03a2: the audited reveal of a counter code; callRoute fills :id only, so :codeId is a literal
  // and the portal gate answers first. Cases: test/portal/portal-code-reveal-http.test.ts.
  'POST /customers/:id/portal/code/:codeId/reveal': {
    kind: 'customer',
    allOf: ['customer.view'],
    body: () => ({}),
    ok: 404,
    okCode: 'PORTAL_UNAVAILABLE',
    note: 'portal disabled in the matrix world; cases: test/portal/portal-code-reveal-http.test.ts',
  },
  // S24-03a3: a portal code sent from a conversation. The matrix world has a real in-scope
  // conversation and portal disabled, so a permitted caller gets 404 PORTAL_UNAVAILABLE.
  // Real cases: test/portal/portal-conversation-code-http.test.ts.
  'POST /conversations/:id/portal-code': {
    kind: 'conversation',
    allOf: ['chat.send'],
    body: () => ({ purpose: 'register', confirmedCustomerId: uuidv7() }),
    ok: 404,
    okCode: 'PORTAL_UNAVAILABLE',
    note: 'portal disabled in the matrix world; four cases: test/portal/portal-conversation-code-http.test.ts',
  },
  'POST /customers/:id/portal/revoke': {
    kind: 'customer',
    allOf: ['customer.view'],
    body: () => ({}),
  },
  // S4-07a: appointment reads. List and pending count are authenticated routes whose services
  // re-check appointment.view / appointment.approve; detail uses a random UUID and must be 404
  // after the permission gate, including for another tenant.
  'GET /appointments': { kind: 'none', anyOf: ['appointment.view'] },
  'GET /appointments/pending-count': { kind: 'none', anyOf: ['appointment.approve'] },
  'GET /appointments/affected': { kind: 'none', anyOf: ['appointment.approve'] },
  'GET /appointments/availability': {
    kind: 'none',
    anyOf: ['appointment.create', 'appointment.approve'],
    ok: 422,
    okCode: 'BAD_REQUEST',
    note: 'the matrix does not supply availability query parameters; a permitted caller reaches query validation after the permission gate.',
  },
  'GET /appointments/:id': {
    kind: 'none',
    anyOf: ['appointment.view'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'random UUID is not an appointment; the route must still enforce appointment.view before its scoped 404.',
  },
  'POST /appointments/:id/ack': {
    kind: 'none',
    anyOf: ['appointment.view'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Random UUID checks the view gate first; appointment-ack-http covers performer identity and idempotency.',
  },
  // S4-07b: random IDs/fixtures are intentionally outside a write scope; permissions are still
  // checked before the scoped 404 and the body is validated at the route boundary.
  'POST /appointments': {
    kind: 'none',
    anyOf: ['appointment.create'],
    ok: 422,
    okCode: 'BAD_REQUEST',
    body: () => ({
      customerId: uuidv7(),
      branchId: uuidv7(),
      serviceId: uuidv7(),
      startsAt: new Date(Date.now() + 86400000).toISOString(),
    }),
    note: 'The matrix driver does not send Idempotency-Key; the write route rejects the request after the permission gate.',
  },
  // S30-02a: like POST /appointments, the key is missing here; the four cases (scopes, package line,
  // branch approval) are in test/booking/appointment-walk-in-http.test.ts.
  'POST /customers/:id/walk-in': {
    kind: 'none',
    ok: 422,
    okCode: 'BAD_REQUEST',
    body: () => ({ branchId: uuidv7(), serviceId: uuidv7(), finish: 'start' }),
    note: 'The matrix driver does not send Idempotency-Key; the write route rejects the request after the permission gate.',
  },
  'PATCH /appointments/:id': {
    kind: 'none',
    anyOf: ['appointment.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, internalNote: 'matrix' }),
  },
  // S4-08a: random IDs exercise the permission-first gate; transition fixtures cover scope.
  'POST /appointments/:id/confirm': {
    kind: 'none',
    anyOf: ['appointment.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  // S4-08b: proposal HTTP fixtures cover success/scope; the matrix checks permission first.
  'POST /appointments/:id/propose': {
    kind: 'none',
    anyOf: ['appointment.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, startsAt: new Date(Date.now() + 86400000).toISOString() }),
  },
  'POST /appointments/:id/reject': {
    kind: 'none',
    anyOf: ['appointment.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, reasonCode: 'other' }),
  },
  // S4-08c: spa transitions; permission-first gate, random IDs end in the scoped 404.
  'POST /appointments/:id/check-in': {
    kind: 'none',
    anyOf: ['appointment.approve', 'appointment.create', 'appointment.view'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  'POST /appointments/:id/start': {
    kind: 'none',
    anyOf: ['appointment.approve', 'appointment.view'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  'POST /appointments/:id/complete': {
    kind: 'none',
    anyOf: ['appointment.approve', 'appointment.view'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  'POST /appointments/:id/cancel': {
    kind: 'none',
    anyOf: ['appointment.approve', 'appointment.create'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, reasonCode: 'other' }),
  },
  'POST /appointments/:id/no-show': {
    kind: 'none',
    anyOf: ['appointment.approve', 'appointment.create'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  // S3-13a: the customer timeline (four cases: customer-timeline-http.test.ts).
  'GET /customers/:id/timeline': { kind: 'customer' },
  // S34-01b: chat.send is a gate only; its reach is per Zalo account, not per customer (§7.1 2i).
  'GET /customers/:id/zalo-accounts': { kind: 'customer', anyOf: ['chat.send'] },
  'POST /customers/:id/conversations': {
    kind: 'customer',
    anyOf: ['chat.send'],
    body: () => ({ channelAccountId: uuidv7() }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random account: 404 after the permission and customer gates. Success: test/chat/outreach-http.test.ts',
  },
  // S34-03a: every matrix role with these grants has customer.view all/assigned, so 200.
  'GET /customers/zalo-lookups/accounts': {
    kind: 'none',
    anyOf: ['chat.view', 'chat.queue'],
    allOf: ['chat.send', 'customer.edit'],
  },
  // S34-02b: chat.send is a gate; the scopes are per customer and per Zalo account (§7.1 2j).
  'POST /customers/zalo-lookups': {
    kind: 'none',
    anyOf: ['chat.send'],
    body: () => ({ channelAccountId: uuidv7(), customerId: uuidv7() }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random customer: 404 after the permission gates. Other cases: test/chat/phone-lookup-http.test.ts',
  },
  // S34-02c: the same gates, then the caller's own code.
  'POST /customers/zalo-lookups/confirm': {
    kind: 'none',
    anyOf: ['chat.send'],
    body: () => ({ lookupId: 'A'.repeat(43) }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'an unknown code: 404 after the permission gates. Other cases: test/chat/phone-lookup-confirm-http.test.ts',
  },
  // S3-11f: pairs the caller sees both sides of (four cases: customer-duplicates-http.test.ts).
  'GET /customers/duplicates': { kind: 'none' },
  // S3-16e: aggregates; out of scope is not counted (200). Four cases: test/report/response-times-http.test.ts.
  'GET /reports/response-times': { kind: 'none' },
  // S5-11a: aggregates; out of scope is not counted (200). Cases: test/report/appointment-report-http.test.ts.
  'GET /reports/appointments': { kind: 'none' },
  // S19-05a: cash-basis revenue aggregates; out of scope is not counted (200). Cases: test/report/revenue-report-http.test.ts.
  'GET /reports/revenue': { kind: 'none' },
  // S32-08b: grant balance aggregates; out of scope is not counted (200). Cases: test/report/customer-balance-report-http.test.ts.
  'GET /reports/customer-balance': { kind: 'none' },
  // S33-06b: returns and conversions aggregates; out of scope is not counted (200). Cases: test/report/returns-conversions-report-http.test.ts.
  'GET /reports/returns-conversions': { kind: 'none' },
  // S19-05b: customer debt list; owns scope answers empty, needs customer.view too. Cases: test/report/customer-debt-report-http.test.ts.
  'GET /reports/customer-debt': { kind: 'none', allOf: ['customer.view'] },
  'GET /reports/campaigns': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    note: 'Scoped totals and tenant isolation: test/campaign/campaign-report-totals-http.test.ts.',
  },
  'POST /customers/:id/phone/reveal': { kind: 'customer', body: () => ({}) },
  // S3-12d: consent status is customer.view data; recording needs customer.clinical.note within
  // customer.view ∩ its scope, at a branch it covers. The matrix tenant sets no consent text
  // version, so the permitted call answers 409 CONSENT_TEXT_NOT_CONFIGURED.
  'GET /customers/:id/consents': { kind: 'customer' },
  'GET /customers/:id/appointments': { kind: 'customer', anyOf: ['appointment.view'] },
  'POST /customers/:id/consents': {
    kind: 'customer',
    body: ({ tenant, actor }) => ({
      status: 'granted',
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
    }),
    ok: 409,
    okCode: 'CONSENT_TEXT_NOT_CONFIGURED',
    note: 'no consent text version in the matrix tenant; four cases: test/customer/consents-http.test.ts',
  },
  // S3-12e: the audited clinical reads need customer.view ∩ customer.clinical.view and a granted
  // consent; the matrix world records none, so the permitted call answers 409 CONSENT_REQUIRED.
  'GET /customers/:id/clinical': {
    kind: 'customer',
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-read-http.test.ts',
  },
  'GET /customers/:id/clinical/notes': {
    kind: 'customer',
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-read-http.test.ts',
  },
  // S3-12f: clinical writes need customer.view ∩ customer.clinical.note and a granted consent (the
  // note at a branch the note scope covers); none in the matrix world: 409 CONSENT_REQUIRED.
  'PATCH /customers/:id/clinical/profile': {
    kind: 'customer',
    body: () => ({ version: 0, allergies: 'Matrix' }),
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-write-http.test.ts',
  },
  'POST /customers/:id/clinical/notes': {
    kind: 'customer',
    body: ({ tenant, actor }) => ({
      kind: 'session_note',
      body: 'Matrix',
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
    }),
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-write-http.test.ts',
  },
  // S13-03b: metrics and visibility need customer.view ∩ customer.clinical.note and a granted
  // consent, checked before the appointment or item; none in the matrix world (callRoute fills :id
  // only; the literal :appointmentId is never looked up): 409 CONSENT_REQUIRED.
  'PUT /customers/:id/clinical/sessions/:appointmentId/metrics': {
    kind: 'customer',
    body: () => ({ version: 0, skinScore: 80, pigmentLevel: 'low' }),
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-metrics-http.test.ts',
  },
  'PUT /customers/:id/clinical/visibility': {
    kind: 'customer',
    body: () => ({ itemKind: 'note', itemId: uuidv7(), visibility: 'customer' }),
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-visibility-http.test.ts',
  },
  // S3-12h: photo routes need customer.view ∩ customer.clinical.note (.view for the URL) and a
  // granted consent, checked before the photo; none in the matrix world: 409 CONSENT_REQUIRED
  // (callRoute fills :id only; the literal :photoId is never looked up).
  'POST /customers/:id/clinical/photos/uploads': {
    kind: 'customer',
    body: () => ({ contentType: 'image/jpeg' }),
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-photos-http.test.ts',
  },
  'POST /customers/:id/clinical/photos': {
    kind: 'customer',
    body: () => ({ uploadId: uuidv7(), kind: 'before' }),
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-photos-http.test.ts',
  },
  'POST /customers/:id/clinical/photos/:photoId/url': {
    kind: 'customer',
    body: () => ({}),
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-photos-http.test.ts',
  },
  'DELETE /customers/:id/clinical/photos/:photoId': {
    kind: 'customer',
    ok: 409,
    okCode: 'CONSENT_REQUIRED',
    note: 'no consent in the matrix world; four cases: test/customer/clinical-photos-http.test.ts',
  },
  // S3-10d, S15-06 (ADR 0003 M6/M19): a manual customer has no primary branch; customer.edit and
  // customer.view `all` or `assigned` (owner, manager, sale: 201; doctor, technician: 403). The
  // branch is no longer sent (ignored), so there is no foreign-branch probe: tenant isolation is
  // the RLS insert. `branch`-only view (403), ignored ids: test/customer/customer-create-http.test.ts.
  'POST /customers': {
    kind: 'none',
    body: () => ({ fullName: 'Khach Thu' }),
  },
  // S7-14c: customer.import (tenant level, no customer target). The template answers every holder;
  // the matrix sends JSON, so a holder of the preview gets 422 content_type before the file is read
  // (and before the daily limit). Real .xlsx files, branch scope (403: usable only at all, S15-06a,
  // ADR 0003 M6), revocation and the other tenant: test/customer-import/import-preview-http.test.ts.
  // The matrix sends no file and system roles are unchanged (only the owner holds it, at all).
  'GET /customers/imports/template': { kind: 'none' },
  'GET /customers/match-imports/template': { kind: 'none' },
  'POST /customers/match-imports': {
    kind: 'none',
    body: () => ({}),
    ok: 422,
    okCode: 'IMPORT_FILE_INVALID',
    note: 'JSON is not an .xlsx body; four cases: test/customer-import/match-import.test.ts',
  },
  'GET /customers/match-imports/:id': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only; dedicated cases: test/customer-import/match-import.test.ts',
  },
  'POST /customers/match-imports/:id/confirm': {
    kind: 'none',
    body: () => ({}),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only; dedicated cases: test/customer-import/match-import.test.ts',
  },
  'GET /customers/match-imports/:id/rows': {
    kind: 'none',
    ok: 400,
    okCode: 'BAD_REQUEST',
    note: 'Creator-only; dedicated cases: test/customer-import/match-import.test.ts',
  },
  // segment-import-spec.md §5: uploader only, customer.import at all; the segment also needs
  // campaign.create. Uploader and role cases: test/customer-import/segment-upload.test.ts
  'POST /customers/match-imports/:id/segment': {
    kind: 'none',
    scopeAll: true,
    allOf: ['campaign.create'],
    body: () => ({ name: `List ${uuidv7()}`, branchId: null, channelAccountId: uuidv7() }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'The list and the account are absent (404 after the permission gates).',
  },
  'POST /customers/match-imports/:id/rows/:row/decision': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ action: 'create' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'The list is absent (404 after the permission gate).',
  },
  'GET /customers/match-imports/:id/rows/download': {
    kind: 'none',
    ok: 400,
    okCode: 'BAD_REQUEST',
    note: 'Creator-only; dedicated cases: test/customer-import/match-import.test.ts',
  },
  'POST /customers/imports': {
    kind: 'none',
    body: () => ({}),
    ok: 422,
    okCode: 'IMPORT_FILE_INVALID',
    note: 'JSON is not an .xlsx body; four cases: test/customer-import/import-preview-http.test.ts',
  },
  'GET /customers/imports/:id': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only progress; dedicated cases: test/customer-import/import-confirm-http.test.ts',
  },
  'POST /customers/imports/:id/confirm': {
    kind: 'none',
    body: () => ({}),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only confirmation; dedicated cases: test/customer-import/import-confirm-http.test.ts',
  },
  // S7-15c: both customer.view and customer.export are required before the scoped lookup.
  // Unknown branches/exports exercise the gates without consuming the creator's daily quota.
  'POST /customers/exports': {
    kind: 'none',
    allOf: ['customer.view'],
    body: () => ({ branchIds: [uuidv7()] }),
    foreignBody: ({ foreign }) => ({ branchIds: [foreign.q1] }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'The requested branch is absent; success, scope, quota and tenant cases: test/customer/customer-export-http.test.ts.',
  },
  'GET /customers/exports/:id': {
    kind: 'none',
    allOf: ['customer.view'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only status for an absent export; dedicated cases: test/customer/customer-export-http.test.ts.',
  },
  'GET /customers/exports/:id/download': {
    kind: 'none',
    allOf: ['customer.view'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only download for an absent export; dedicated cases: test/customer/customer-export-http.test.ts.',
  },
  'POST /customers/:id/phones': {
    kind: 'customer',
    body: () => ({ phone: `091${randomInt(1000000, 10000000)}` }),
  },
  'PUT /customers/:id/phones/:identityId': {
    kind: 'customer',
    body: () => ({ phone: `091${randomInt(1000000, 10000000)}` }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; four cases with real identities: test/customer/customer-phones-http.test.ts',
  },
  'DELETE /customers/:id/phones/:identityId': {
    kind: 'customer',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; four cases with real identities: test/customer/customer-phones-http.test.ts',
  },
  'PATCH /customers/:id': { kind: 'customer', body: () => ({ version: 1, tier: 'vip' }) },
  // S3-11e: the body names a second customer; a fresh id is no customer (404 after the permission
  // and scope gates). Success needs a recorded phone duplicate: four cases with real pairs in
  // test/customer/customer-merge-http.test.ts.
  'POST /customers/:id/merge': {
    kind: 'customer',
    body: () => ({ mergedCustomerId: uuidv7(), keptVersion: 1, mergedVersion: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'mergedCustomerId is a fresh id (no customer: 404 after the permission and scope gates); a merge needs a recorded phone duplicate. Four cases: test/customer/customer-merge-http.test.ts.',
  },
  // S6-06c: staff opt-out / opt-in, idempotent by state (a repeat answers 200 with no write).
  'POST /customers/:id/opt-out': {
    kind: 'customer',
    body: () => ({ reasonCode: 'customer_request' }),
  },
  'POST /customers/:id/opt-in': {
    kind: 'customer',
    body: () => ({ reasonCode: 'entered_by_mistake' }),
  },
  // S19-03b: the order routes (permissions.md §7.14). The fresh service id is no service (422
  // ORDER_SERVICE_UNAVAILABLE after the permission and scope gates); callRoute fills :id only, so
  // the literal :oid is no order (404 NOT_FOUND). Four cases: test/customer/customer-orders-http.test.ts.
  'GET /customers/:id/orders': { kind: 'customer' },
  // S25-05a: branch order list; the matrix sends no query and branchId is required.
  'GET /orders': {
    kind: 'none',
    ok: 400,
    okCode: 'BAD_REQUEST',
    note: 'branchId query is required; dedicated cases: S25-05a orders http tests',
  },
  // S25-07: customer.package templates, tenant level.
  'GET /customer-package-templates': { kind: 'none' },
  'POST /customers/:id/orders': {
    kind: 'customer',
    body: ({ tenant, actor }) => ({
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      items: [{ kind: 'service', serviceId: uuidv7(), unitPriceVnd: 1 }],
    }),
    ok: 422,
    okCode: 'ORDER_SERVICE_UNAVAILABLE',
    note: 'fresh service id is no service (422 ORDER_SERVICE_UNAVAILABLE after the permission and scope gates); four cases: test/customer/customer-orders-http.test.ts',
  },
  'POST /customers/:id/orders/:oid/cancel': {
    kind: 'customer',
    body: () => ({ reason: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :oid is no order (404 after the permission and scope gates). Four cases: test/customer/customer-orders-http.test.ts.',
  },
  // S33-05a: the return history of one order, read like the order list.
  'GET /customers/:id/orders/:oid/returns': {
    kind: 'customer',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :oid is no order (404 after the permission and scope gates). Cases: test/customer/customer-order-returns-http.test.ts.',
  },
  // S33-03c: the key header is required (400 without it), so the driver sends a fresh one per call.
  'POST /customers/:id/orders/:oid/returns': {
    kind: 'customer',
    request: () => ({ headers: { 'idempotency-key': uuidv7() } }),
    body: () => ({
      reason: 'Matrix',
      lines: [{ orderItemId: uuidv7(), quantity: 1, valueVnd: 0 }],
    }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :oid is no order (404 after the permission and scope gates). Cases: test/customer/customer-order-returns-http.test.ts.',
  },
  // S13-01b: the package routes (permissions.md §7.12). The fresh service id is no service (422
  // PACKAGE_SERVICE_UNAVAILABLE after the permission, plan and scope gates); callRoute fills :id
  // only, so the literal :pid is no package (404 NOT_FOUND). Cases: test/customer/customer-packages-http.test.ts.
  'POST /customers/:id/packages': {
    kind: 'customer',
    body: ({ tenant, actor }) => ({
      title: 'Matrix',
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      items: [{ serviceId: uuidv7(), sessionsIncluded: 1 }],
    }),
    ok: 422,
    okCode: 'PACKAGE_SERVICE_UNAVAILABLE',
    note: 'fresh service id is no service (422 PACKAGE_SERVICE_UNAVAILABLE after the permission and scope gates); cases: test/customer/customer-packages-http.test.ts',
  },
  'POST /customers/:id/package-sales': {
    kind: 'customer',
    body: ({ tenant, actor }) => {
      const branchId = branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1;
      return {
        package: {
          title: 'Matrix',
          branchId,
          items: [{ serviceId: uuidv7(), sessionsIncluded: 1, priceVnd: 1 }],
        },
        sale: { branchId, discountVnd: 0 },
      };
    },
    ok: 422,
    okCode: 'PACKAGE_SERVICE_UNAVAILABLE',
    note: 'S20-03b: fresh service id is no service (422 after the permission and scope gates); cases: test/customer/customer-package-sale-http.test.ts',
  },
  'GET /customers/:id/packages/:pid': {
    kind: 'customer',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid is no package (404 after the permission and scope gates). Cases: test/customer/customer-packages-http.test.ts.',
  },
  'PATCH /customers/:id/packages/:pid': {
    kind: 'customer',
    body: () => ({ version: 1, title: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid is no package (404 after the permission and scope gates). Cases: test/customer/customer-packages-http.test.ts.',
  },
  'POST /customers/:id/packages/:pid/cancel': {
    kind: 'customer',
    body: () => ({ version: 1, reason: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid is no package (404 after the permission and scope gates). Cases: test/customer/customer-packages-http.test.ts.',
  },
  // S13-01c: package list, usages, manual use and reversal. callRoute fills :id only, so the
  // literal :pid (and :uid) is no package or usage (404 NOT_FOUND after the permission, plan and
  // scope gates). Cases: test/customer/customer-packages-http.test.ts.
  'GET /customers/:id/packages': { kind: 'customer' },
  'GET /customers/:id/packages/:pid/usages': {
    kind: 'customer',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid is no package (404 after the permission and scope gates). Cases: test/customer/customer-packages-http.test.ts.',
  },
  'POST /customers/:id/packages/:pid/usages': {
    kind: 'customer',
    body: () => ({ itemId: uuidv7(), reason: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid is no package (404 after the permission and scope gates). Cases: test/customer/customer-packages-http.test.ts.',
  },
  'POST /customers/:id/packages/:pid/usages/:uid/reverse': {
    kind: 'customer',
    body: () => ({ reason: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid and :uid are no package or usage (404 after the permission and scope gates). Cases: test/customer/customer-packages-http.test.ts.',
  },
  // S33-01b: customer.refund (permissions.md §7.14).
  'POST /customers/:id/packages/:pid/convert': {
    kind: 'customer',
    body: ({ tenant, actor }) => ({
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      itemId: uuidv7(),
      sessions: 1,
      valuePerSessionVnd: 1_000,
      reason: 'Matrix',
      version: 1,
    }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid is no package (404 after the permission and scope gates). Cases: test/customer/customer-package-conversion-http.test.ts.',
  },
  'POST /customers/:id/packages/:pid/conversions/:uid/reverse': {
    kind: 'customer',
    body: () => ({ reason: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid and :uid are no package or conversion (404 after the permission and scope gates). Cases: test/customer/customer-package-conversion-http.test.ts.',
  },
  // S33-04a: customer.refund (permissions.md §7.14).
  'POST /customers/:id/balance-adjustments': {
    kind: 'customer',
    body: ({ tenant, actor }) => ({
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      amountVnd: 1,
      reason: 'Matrix',
    }),
  },
  'POST /customers/:id/balance-adjustments/:gid/void': {
    kind: 'customer',
    body: () => ({ reason: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :gid is no grant (404 after the permission and scope gates). Cases: test/customer/customer-balance-adjustment-http.test.ts.',
  },
  // S19-04b: the payment routes (permissions.md §7.14). The fresh order id is no order of the
  // customer (422 ORDER_CUSTOMER_MISMATCH after the permission and scope gates); callRoute fills
  // :id only, so the literal :pid is no payment (404 NOT_FOUND). Four cases:
  // test/customer/customer-payments-http.test.ts.
  'GET /customers/:id/payments': { kind: 'customer' }, // S20-01a
  'GET /customers/:id/billing': { kind: 'customer' },
  'POST /customers/:id/payments': {
    kind: 'customer',
    body: ({ tenant, actor }) => ({
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      amountVnd: 1,
      method: 'cash',
      orderId: uuidv7(),
    }),
    ok: 422,
    okCode: 'ORDER_CUSTOMER_MISMATCH',
    note: 'fresh order id is no order of the customer (422 ORDER_CUSTOMER_MISMATCH after the permission and scope gates); four cases: test/customer/customer-payments-http.test.ts',
  },
  'POST /customers/:id/payments/:pid/reverse': {
    kind: 'customer',
    body: () => ({ reason: 'Matrix' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :pid is no payment (404 after the permission and scope gates). Four cases: test/customer/customer-payments-http.test.ts.',
  },
  // S3-10c: tag catalogue and custom field definitions (read customer.view, write
  // tenant.settings), tag assignment (customer.edit in scope).
  'GET /customer-tags': { kind: 'none' },
  'POST /customer-tags': {
    kind: 'none',
    body: () => ({ name: `Nhan ${uuidv7().slice(-6)}`, color: 'rose' }),
  },
  'PATCH /customer-tags/:id': {
    kind: 'none',
    body: () => ({ archived: true }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :id is no tag (404 after the permission gate); success: test/customer/customer-definitions-http.test.ts',
  },
  'GET /customer-fields': { kind: 'none' },
  'POST /customer-fields': {
    kind: 'none',
    body: () => ({ key: `f_${uuidv7().slice(-6)}`, label: 'Truong', type: 'text' }),
  },
  'PATCH /customer-fields/:id': {
    kind: 'none',
    body: () => ({ version: 1, archived: true }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :id is no field definition (404 after the permission gate); success: test/customer/customer-definitions-http.test.ts',
  },
  'PUT /customers/:id/tags/:tagId': {
    kind: 'customer',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :tagId is no tag (404 after the permission and scope gates). Four cases: test/customer/customer-tags-http.test.ts.',
  },
  'DELETE /customers/:id/tags/:tagId': {
    kind: 'customer',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills :id only; the literal :tagId is no tag (404 after the permission and scope gates). Four cases: test/customer/customer-tags-http.test.ts.',
  },
  // S6-07a: segments (campaign.create over the segment's branch; fixture segments are chain-wide).
  // Four cases with scope and tenant: test/campaign/segments-http.test.ts.
  'GET /segments': { kind: 'none' },
  'POST /segments': {
    kind: 'none',
    body: ({ tenant, actor }) => ({
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      name: `Nhom ${uuidv7().slice(-12)}`,
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    }),
    foreignBody: ({ foreign }) => ({
      branchId: foreign.q1,
      name: `Nhom ${uuidv7().slice(-12)}`,
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    }),
  },
  'POST /segments/preview': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ channelAccountId: uuidv7(), filterVersion: 1, filter: { tiers: ['vip'] } }),
    note: 'The literal channel account is none (404 after the permission gate). Four cases: test/campaign/segment-preview.test.ts.',
  },
  'GET /segments/:id': { kind: 'segment' },
  'PATCH /segments/:id': {
    kind: 'segment',
    body: () => ({ version: 1, name: `Nhom ${uuidv7().slice(-12)}` }),
  },
  // S6-08a: campaign drafts. The literal segment/campaign is none (404 after the permission
  // and scope gates). Four cases with scope and tenant: test/campaign/campaigns-http.test.ts.
  'GET /campaigns': { kind: 'none', anyOf: ['campaign.create', 'campaign.approve'] },
  'POST /campaigns/eligibility-preview': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: ({ tenant, actor }) => ({
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      channelAccountId: uuidv7(),
      kind: 'reactivation',
      trigger: { type: 'reactivation' },
    }),
    foreignBody: ({ foreign }) => ({
      branchId: foreign.q1,
      channelAccountId: uuidv7(),
      kind: 'reactivation',
      trigger: { type: 'reactivation' },
    }),
    note: 'Literal account is absent; seeded HTTP positives and all four cases: test/campaign/campaign-continuous-routes-http.test.ts.',
  },
  'POST /campaigns': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: ({ tenant, actor }) => ({
      name: `Chien dich ${uuidv7().slice(-12)}`,
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      channelAccountId: uuidv7(),
      segmentId: uuidv7(),
      template: 'Chao {ten_khach}',
      startsAt: null,
    }),
    foreignBody: ({ foreign }) => ({
      name: `Chien dich ${uuidv7().slice(-12)}`,
      branchId: foreign.q1,
      channelAccountId: uuidv7(),
      segmentId: uuidv7(),
      template: 'Chao {ten_khach}',
      startsAt: null,
    }),
    note: 'The literal segment is none (404 after the permission and scope gates). Four cases: test/campaign/campaigns-http.test.ts.',
  },
  'GET /campaigns/:id': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaigns-http.test.ts.',
  },
  // S6-08b: campaign transitions. The campaign lookup precedes the body, so the literal :id
  // (no campaign) is 404 after the permission gate. Four cases with scope and tenant:
  // test/campaign/campaign-transitions-http.test.ts.
  'PATCH /campaigns/:id': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, name: `Chien dich ${uuidv7().slice(-12)}` }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-transitions-http.test.ts.',
  },
  'POST /campaigns/:id/submit': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-transitions-http.test.ts.',
  },
  'POST /campaigns/:id/pause': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-transitions-http.test.ts.',
  },
  'POST /campaigns/:id/cancel': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-transitions-http.test.ts.',
  },
  // S6-08c: approve, reject, schedule (campaign.approve) and resume (creator or approver). The
  // campaign lookup precedes the body, so the literal :id is 404 after the permission gate.
  // Four cases with scope and tenant: test/campaign/campaign-approval-http.test.ts.
  'POST /campaigns/:id/approve': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-approval-http.test.ts.',
  },
  'POST /campaigns/:id/reject': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, reason: 'Noi dung chua phu hop' }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-approval-http.test.ts.',
  },
  'POST /campaigns/:id/schedule': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-approval-http.test.ts.',
  },
  'POST /campaigns/:id/resume': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-approval-http.test.ts.',
  },
  // S6-08d: recipients and history (creator or approver, campaign scope); tenant campaign
  // settings (tenant.settings). Four cases with scope and tenant:
  // test/campaign/campaign-recipients-http.test.ts, test/campaign/campaign-settings-http.test.ts.
  'GET /campaigns/:id/recipients': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-recipients-http.test.ts.',
  },
  'GET /campaigns/:id/replies': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-recipients-http.test.ts.',
  },
  'GET /campaigns/:id/report': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Report for an absent campaign; success, missing grant, out-of-branch and other-tenant cases: test/campaign/campaign-report-http.test.ts.',
  },
  'GET /campaigns/:id/enrollments': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Literal campaign is absent; seeded HTTP positives and all four cases: test/campaign/campaign-continuous-routes-http.test.ts.',
  },
  'GET /campaigns/:id/history': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'callRoute fills a literal :id that is no campaign (404). Four cases: test/campaign/campaign-recipients-http.test.ts.',
  },
  // US-CMP-26. Four cases with a real branch and image: test/campaign/campaign-image-http.test.ts
  // and test/rbac/campaign-permission-matrix.test.ts.
  'POST /campaigns/images': {
    kind: 'none',
    ok: 400,
    okCode: 'BAD_REQUEST',
    body: () => PNG_1X1,
    request: () => ({ contentType: 'image/png' }),
    note: 'No branchId query: 400 only after the permission gate.',
  },
  'GET /campaigns/:id/image': {
    kind: 'none',
    anyOf: ['campaign.create', 'campaign.approve'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Literal campaign is absent; 200 and scope: test/rbac/campaign-permission-matrix.test.ts.',
  },
  'GET /tenant/campaign': { kind: 'none' },
  'PATCH /tenant/campaign': {
    kind: 'none',
    body: () => ({ approvalRequired: true }),
  },
  'GET /quick-replies': { kind: 'none' },
  'POST /quick-replies': {
    kind: 'none',
    body: ({ tenant, actor }) => ({
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
      title: `Mau ${randomInt(1e9)}`,
      body: 'Chao {ten_khach}',
    }),
    foreignBody: ({ foreign }) => ({
      branchId: foreign.q1,
      title: `Mau ${randomInt(1e9)}`,
      body: 'Chao {ten_khach}',
    }),
  },
  'PATCH /quick-replies/:id': {
    kind: 'none',
    body: () => ({ version: 1, title: 'X' }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :id is no reply (404 after the permission gate); four cases in test/chat/quick-replies-http.test.ts',
  },
  'DELETE /quick-replies/:id': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :id is no reply (404 after the permission gate); four cases in test/chat/quick-replies-http.test.ts',
  },
  // S4-05c: service catalogue (read: any of three permissions; write: booking.settings `all`) and
  // per-branch services (booking.settings over the branch). callRoute fills :id only; a literal
  // :branchId is malformed (404 after the permission gate). Four cases, manager 403 on catalogue
  // writes, Sale and the booking.settings-only custom role: test/booking/services-http.test.ts.
  'GET /services': {
    kind: 'none',
    anyOf: ['booking.settings', 'appointment.view', 'appointment.create'],
  },
  'GET /inventory/appointments/availability': {
    kind: 'none',
    anyOf: ['inventory.consume'],
    note: 'Capability only, with a fresh service permission and plan gate; consume-only and revocation cases: test/inventory/consumption-availability-http.test.ts.',
  },
  'GET /inventory/appointments/:appointmentId/deduction': {
    kind: 'none',
    anyOf: ['inventory.consume', 'inventory.view', 'inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Authenticated route with a service-level any-of gate; literal :appointmentId is malformed. Separate reader coverage, performer scope, in-service status, revocation and tenant cases: test/inventory/consumption-deduction-http.test.ts.',
  },
  'GET /inventory/appointments/:appointmentId/consumption-options': {
    kind: 'none',
    anyOf: ['inventory.consume'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :appointmentId is malformed (404 after the permission and plan gates); four cases: test/inventory/consumption-options-http.test.ts',
  },
  'GET /inventory/products': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/alerts': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/pending-issues': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/min-levels': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'PUT /inventory/min-levels': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    body: () => ({
      warehouseId: uuidv7(),
      levels: [{ productId: uuidv7(), minQuantity: '1', expectedVersion: 0 }],
    }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'The matrix supplies a missing warehouse; coverage, versions and tenant cases: test/inventory/min-levels-http.test.ts.',
  },
  'POST /inventory/pending-issues/:id/retry': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/pending-issues/:id/dismiss': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ reason: 'x' }),
  },
  'GET /inventory/settings': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'PUT /inventory/settings': {
    kind: 'none',
    scopeAll: true,
    body: () => ({
      autoDeductEnabled: false,
      expiryAlertDays: 30,
      requireSecondApprover: false,
      expectedVersion: 99,
    }),
    ok: 409,
    okCode: 'VERSION_CONFLICT',
  },
  // S25-04d: product imports need inventory.manage at scope all (service run() gate), before any lookup.
  'GET /inventory/product-imports/template': { kind: 'none', scopeAll: true },
  'POST /inventory/product-imports': {
    kind: 'none',
    scopeAll: true,
    body: () => ({}),
    ok: 422,
    okCode: 'IMPORT_FILE_INVALID',
    note: 'JSON is not an .xlsx body; cases: test/inventory/product-import-http.test.ts',
  },
  'GET /inventory/product-imports/:id': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Unknown import id; cases: test/inventory/product-import-http.test.ts',
  },
  'POST /inventory/product-imports/:id/confirm': {
    kind: 'none',
    scopeAll: true,
    body: () => ({}),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Unknown import id; cases: test/inventory/product-import-http.test.ts',
  },
  'GET /inventory/products/:id': {
    kind: 'none',
    anyOf: ['inventory.view', 'inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'GET /inventory/services': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/services/:serviceId/norms': {
    kind: 'none',
    anyOf: ['inventory.view', 'inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :serviceId is malformed (404 after the permission gate); four cases: test/inventory/norms-http.test.ts',
  },
  'PUT /inventory/services/:serviceId/norms': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ expectedVersion: 0, lines: [] }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :serviceId is malformed (404 after the permission and `all` gates); four cases: test/inventory/norms-http.test.ts',
  },
  'POST /inventory/products': {
    kind: 'none',
    scopeAll: true,
    body: () => ({
      code: `P-${uuidv7().slice(-8)}`,
      name: 'Serum',
      kind: 'consumable',
      baseUnit: 'ml',
    }),
  },
  'PATCH /inventory/products/:id': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ expectedVersion: 1, name: 'X' }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/products/:id/archive': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/products/:id/restore': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  // S28-02b: product images (inventory.manage `all`); success paths: test/inventory/product-image-http.test.ts
  'POST /inventory/products/image-uploads': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ contentType: 'image/png' }),
  },
  'POST /inventory/products/:id/image': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ uploadKey: 'x', expectedVersion: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/products/:id/image/remove': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ expectedVersion: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'GET /inventory/suppliers': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/suppliers/:id': {
    kind: 'none',
    anyOf: ['inventory.view', 'inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/suppliers': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ name: `Supplier ${uuidv7().slice(-8)}` }),
  },
  'PATCH /inventory/suppliers/:id': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ expectedVersion: 1, name: 'X' }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/suppliers/:id/archive': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/suppliers/:id/restore': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'GET /inventory/balances': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/purchase-orders': {
    kind: 'none',
    anyOf: ['inventory.view', 'inventory.manage'],
    note: 'Warehouse coverage and tenant isolation: test/inventory/purchase-orders-http.test.ts.',
  },
  'GET /inventory/purchase-orders/:id': {
    kind: 'none',
    anyOf: ['inventory.view', 'inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'The matrix supplies a missing order id; coverage: test/inventory/purchase-orders-http.test.ts.',
  },
  'POST /inventory/purchase-orders': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({
      supplierId: uuidv7(),
      warehouseId: uuidv7(),
      lines: [{ productId: uuidv7(), enteredUnit: 'ea', enteredQuantity: '1' }],
    }),
    note: 'Missing warehouse returns 404 after permission and plan checks; successful writes and coverage: test/inventory/purchase-orders-http.test.ts.',
  },
  'PATCH /inventory/purchase-orders/:id': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ expectedVersion: 1, note: 'x' }),
    note: 'The matrix supplies a missing order id; draft, version, coverage and tenant cases: test/inventory/purchase-orders-http.test.ts.',
  },
  'POST /inventory/purchase-orders/:id/approve': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ expectedVersion: 1 }),
    note: 'Transition permission, coverage and tenant cases: test/inventory/purchase-orders-transitions-http.test.ts.',
  },
  'POST /inventory/purchase-orders/:id/cancel': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ reason: 'x' }),
    note: 'Transition permission, coverage and tenant cases: test/inventory/purchase-orders-transitions-http.test.ts.',
  },
  'POST /inventory/purchase-orders/:id/close': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ reason: 'x' }),
    note: 'Transition permission, coverage and tenant cases: test/inventory/purchase-orders-transitions-http.test.ts.',
  },
  'GET /inventory/purchase-orders/:id/receipt-lot': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 400,
    okCode: 'BAD_REQUEST',
    note: 'The matrix driver omits the required query; validation returns 400 after the inventory.manage gate. Success, denied, coverage and tenant cases: test/inventory/purchase-orders-receipt-lot-http.test.ts.',
  },
  'POST /inventory/purchase-orders/:id/receipts': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 400,
    okCode: 'BAD_REQUEST',
    body: () => ({ lines: [{ lineId: uuidv7(), enteredUnit: 'ea', enteredQuantity: '1' }] }),
    note: 'The matrix driver does not send Idempotency-Key; the route rejects the request (400) after the permission gate. Any scope may post; warehouses are filtered by coverage. Cases: test/inventory/purchase-orders-receipts-http.test.ts.',
  },
  'GET /inventory/movements': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/documents': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'GET /inventory/documents/:id': {
    kind: 'none',
    anyOf: ['inventory.view', 'inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'The matrix supplies a random document id; success, warehouse scope and tenant isolation cases: test/inventory/stock-reads-http.test.ts.',
  },
  'POST /inventory/appointments/:appointmentId/consumption': {
    kind: 'none',
    anyOf: ['inventory.consume'],
    ok: 400,
    okCode: 'BAD_REQUEST',
    body: () => ({ warehouseId: uuidv7(), lines: [] }),
    note: 'The matrix driver does not send Idempotency-Key; validation returns 400 after the permission gate. Appointment performer, branch, norm and tenant isolation cases: test/inventory/consumption-post-http.test.ts.',
  },
  'POST /inventory/documents': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 400,
    okCode: 'BAD_REQUEST',
    body: () => ({ kind: 'receipt', warehouseId: uuidv7(), lines: [] }),
    note: 'The matrix driver does not send Idempotency-Key; the route rejects the request (400) after the permission gate. Any scope may post; warehouses are filtered by coverage. Cases: test/inventory/stock-documents-http.test.ts.',
  },
  'POST /inventory/documents/:id/reversal': {
    kind: 'none',
    anyOf: ['inventory.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({}),
    note: 'The matrix driver supplies a random document id (404 after the permission gate); success, scope and tenant isolation cases: test/inventory/stock-documents-http.test.ts.',
  },
  'GET /inventory/warehouses': { kind: 'none', anyOf: ['inventory.view', 'inventory.manage'] },
  'POST /inventory/warehouses': {
    kind: 'none',
    body: ({ tenant, actor }) => ({
      name: `Kho ${uuidv7().slice(-8)}`,
      branchId: branchOf(tenant, actor.assignments[0]!.loc) ?? tenant.q1,
    }),
    foreignBody: ({ foreign }) => ({ name: 'Kho x', branchId: foreign.q1 }),
  },
  'PATCH /inventory/warehouses/:id': {
    kind: 'none',
    body: () => ({ expectedVersion: 1, name: 'X' }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/warehouses/:id/archive': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/warehouses/:id/default': {
    kind: 'none',
    body: () => ({ expectedVersion: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /inventory/warehouses/:id/restore': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  // S13-08b: the service package catalogue (booking.settings `all`, no publication route here).
  'GET /service-packages': { kind: 'none', scopeAll: true },
  'POST /service-packages': {
    kind: 'none',
    scopeAll: true,
    body: () => ({}),
    ok: 400,
    okCode: 'BAD_REQUEST',
  },
  'PATCH /service-packages/:id': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ version: 1, sortOrder: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :id is no package (404 after the gates); success: test/booking/service-packages-http.test.ts',
  },
  'POST /service-packages/image-uploads': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ contentType: 'image/png' }),
  },
  'POST /service-packages/:id/image': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ uploadKey: 'x', version: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /service-packages/:id/image/remove': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ version: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  // S32-06: the seller's read of the active vouchers (customer.order, any scope; four cases in
  // test/booking/vouchers-http.test.ts).
  'GET /voucher-options': { kind: 'none' },
  // S32-04: the voucher catalogue (booking.settings `all`).
  'GET /vouchers': { kind: 'none', scopeAll: true },
  'POST /vouchers': {
    kind: 'none',
    scopeAll: true,
    body: () => ({}),
    ok: 400,
    okCode: 'BAD_REQUEST',
  },
  'PATCH /vouchers/:id': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ version: 1, sortOrder: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :id is no voucher (404 after the gates); success: test/booking/vouchers-http.test.ts',
  },
  // S13-08c: the package catalogue import (booking.settings `all`, but the template). The matrix
  // sends no file, so a holder of the preview gets 422 content_type; real files, creator-only,
  // expiry and the apply: test/booking/package-import-http.test.ts. The template needs scope `all`
  // too (permissions.md §7.12).
  'GET /service-packages/imports/template': { kind: 'none', scopeAll: true },
  'POST /service-packages/imports': {
    kind: 'none',
    scopeAll: true,
    body: () => ({}),
    ok: 422,
    okCode: 'IMPORT_FILE_INVALID',
    note: 'JSON is not an .xlsx body; four cases: test/booking/package-import-http.test.ts',
  },
  'GET /service-packages/imports/:id': {
    kind: 'none',
    scopeAll: true,
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only status; dedicated cases: test/booking/package-import-http.test.ts',
  },
  'POST /service-packages/imports/:id/confirm': {
    kind: 'none',
    scopeAll: true,
    body: () => ({}),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Creator-only confirmation; dedicated cases: test/booking/package-import-http.test.ts',
  },
  'POST /services': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ name: `Dich vu ${uuidv7().slice(-8)}`, durationMinutes: 60 }),
  },
  'PATCH /services/:id': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ version: 1, sortOrder: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :id is no service (404 after the permission and `all` gates); success: test/booking/services-http.test.ts',
  },
  // S28-02b: service images (booking.settings `all`); success paths: test/booking/service-image-http.test.ts
  'POST /services/image-uploads': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ contentType: 'image/png' }),
  },
  'POST /services/:id/image': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ uploadKey: 'x', version: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /services/:id/image/remove': {
    kind: 'none',
    scopeAll: true,
    body: () => ({ version: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'GET /branches/:branchId/services': {
    kind: 'none',
    anyOf: ['booking.settings', 'appointment.view', 'appointment.create'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :branchId is malformed (404 after the permission check); four cases: test/booking/services-http.test.ts',
  },
  'PUT /branches/:branchId/services/:serviceId': {
    kind: 'none',
    body: () => ({ enabled: true }),
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'literal :branchId is malformed (404 after the permission gate); four cases: test/booking/services-http.test.ts',
  },
  // S4-05d: branch resources (booking.settings over the branch); a literal :branchId is malformed
  // (404 after the permission gate). Four cases and the rest: test/booking/resources-http.test.ts.
  'GET /branches/:branchId/resources': { kind: 'none', ok: 404, okCode: 'NOT_FOUND' },
  'POST /branches/:branchId/resources': {
    kind: 'none',
    body: () => ({ name: `Phong ${uuidv7().slice(-8)}`, kind: 'room' }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /branches/:branchId/resources/bulk': {
    kind: 'none',
    body: () => ({ counts: { room: 1 } }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'PATCH /branches/:branchId/resources/:resourceId': {
    kind: 'none',
    body: () => ({ version: 1, capacity: 2 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'GET /branches/:branchId/booking-settings': { kind: 'none', ok: 404, okCode: 'NOT_FOUND' },
  'GET /branches/:branchId/booking-settings/checklist': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Literal branch id is malformed; real four cases: test/booking/branch-setup-http.test.ts.',
  },
  // S5-06a: time-off routes reload shift permissions in the service. The literal branch path is
  // malformed in this generic matrix, so authorized callers reach a scoped 404 after the gate.
  'POST /branches/:branchId/time-off': {
    kind: 'none',
    anyOf: ['shift.register', 'shift.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ allDay: true, fromDate: '2099-01-01', toDate: '2099-01-01' }),
  },
  'GET /branches/:branchId/time-off': {
    kind: 'none',
    anyOf: ['shift.register', 'shift.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'The literal :branchId is malformed; branch scope and list filtering are covered in time-off-http.test.ts.',
  },
  'POST /branches/:branchId/time-off/:id/cancel': {
    kind: 'none',
    anyOf: ['shift.register'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
    note: 'The literal :branchId is malformed; self-only cancellation is covered in time-off-http.test.ts.',
  },
  // S5-06b: the generic driver leaves :branchId literal. The route metadata supplies the
  // shift.manage gate; real branch success, scope and tenant cases are in time-off-http.test.ts.
  'GET /branches/:branchId/time-off/:id': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /branches/:branchId/time-off/:id/approve': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  'POST /branches/:branchId/time-off/:id/reject': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, reason: 'Unable to cover the shift' }),
  },
  // S5-06c: shift-swap routes; literal :branchId reaches the scoped 404 after the permission gate.
  'POST /branches/:branchId/shift-swaps': {
    kind: 'none',
    anyOf: ['shift.register', 'shift.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({
      sourceWorkDate: '2026-11-23',
      targetWorkDate: '2026-11-24',
      targetTemplateId: uuidv7(),
    }),
  },
  'GET /branches/:branchId/shift-swaps': {
    kind: 'none',
    anyOf: ['shift.register', 'shift.manage'],
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /branches/:branchId/shift-swaps/:id/cancel': {
    kind: 'none',
    anyOf: ['shift.register'],
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  'GET /branches/:branchId/shift-swaps/:id': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /branches/:branchId/shift-swaps/:id/approve': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1 }),
  },
  'POST /branches/:branchId/shift-swaps/:id/reject': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    body: () => ({ version: 1, reason: 'Unable to cover the shift' }),
  },
  'GET /branches/:branchId/booking-settings/shift-coverage': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'Literal :branchId is malformed; real branch scope/tenant cases: test/booking/branch-settings-http.test.ts.',
  },
  'PUT /branches/:branchId/booking-settings': {
    kind: 'none',
    body: () => ({
      version: 0,
      minLeadMinutes: 60,
      maxAdvanceDays: 14,
      slotStepMinutes: 15,
      openingHours: [],
      closures: [],
    }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  // S4-05e: staff skills (booking.settings over the branch); a literal :branchId is malformed
  // (404 after the permission gate). Four cases and the rest: test/booking/staff-skills-http.test.ts.
  'GET /branches/:branchId/staff-skills': { kind: 'none', ok: 404, okCode: 'NOT_FOUND' },
  'PUT /branches/:branchId/staff-skills/:userId': {
    kind: 'none',
    body: () => ({ isDoctor: false, status: 'active', serviceIds: [] }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  // S5-05a: callRoute leaves :branchId literal, so covered permission holders reach the scoped
  // 404. Real branch success/scope/tenant cases: test/shift/shift-templates-http.test.ts.
  'GET /branches/:branchId/shift-templates': { kind: 'none', ok: 404, okCode: 'NOT_FOUND' },
  'POST /branches/:branchId/shift-templates': {
    kind: 'none',
    body: () => ({ name: 'Matrix', segments: [{ startsLocal: '08:00', endsLocal: '12:00' }] }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'PUT /branches/:branchId/shift-templates/:id': {
    kind: 'none',
    body: () => ({
      version: 1,
      name: 'Matrix',
      status: 'active',
      segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
    }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /branches/:branchId/shift-templates/suggested': {
    kind: 'none',
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  // S5-05b: literal :branchId reaches the scoped 404 after the permission gate.
  // Real branch success/scope/tenant and revoked-grant cases: test/shift/shifts-http.test.ts.
  'GET /branches/:branchId/shifts': { kind: 'none', ok: 404, okCode: 'NOT_FOUND' },
  'PUT /branches/:branchId/shifts/:userId/:workDate': {
    kind: 'none',
    body: () => ({ version: 0, templateIds: [] }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'POST /branches/:branchId/shifts/copy-week': {
    kind: 'none',
    body: () => ({ sourceWeekStart: '2026-11-23', repeatWeeks: 1 }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'PUT /branches/:branchId/shifts/bulk': {
    kind: 'none',
    body: () => ({ dates: ['2026-11-23'], templateIds: [] }),
    ok: 404,
    okCode: 'NOT_FOUND',
  },
  'GET /permissions': { kind: 'none' },
  'GET /roles': { kind: 'none' },
  'POST /roles': {
    kind: 'none',
    body: () => ({
      name: `Vai ${randomInt(1e9)}`,
      grants: [{ permission: 'customer.view', scope: 'assigned' }],
    }),
    foreignBody: ({ foreign }) => ({ name: 'Nhan ban', basedOnRoleId: foreign.roleIds.sale }),
  },
  'GET /roles/:id': { kind: 'role' },
  'PATCH /roles/:id': {
    kind: 'role',
    body: () => ({ version: 1, name: `Doi ten ${randomInt(1e9)}` }),
  },
  'DELETE /roles/:id': { kind: 'role' },
  'GET /branches': { kind: 'none' },
  'GET /branches/:id': { kind: 'branch' },
  'PATCH /branches/:id': {
    kind: 'branch',
    fresh: true,
    body: () => ({ name: `Doi ten ${randomInt(1e9)}` }),
  },
  'POST /branches': { kind: 'none', body: () => ({ name: `Moi ${randomInt(1e9)}` }) },
  'POST /branches/:id/archive': { kind: 'branch', fresh: true },
  'GET /tenant': { kind: 'none' },
  'PATCH /tenant': { kind: 'none', body: () => ({ name: `Spa ${randomInt(1e9)}` }) },
  'PATCH /tenant/login-otp': { kind: 'none', body: () => ({ loginOtp: 'off' }) },
  'POST /tenant/logo-upload': { kind: 'none', body: () => ({ contentType: 'image/png' }) },
  'POST /tenant/logo': {
    kind: 'none',
    body: ({ tenant }) => ({ key: `tenants/${tenant.tenantId}/branding/none.png` }),
    ok: 400,
    okCode: 'LOGO_INVALID',
    note: 'A full success needs an object already uploaded to MinIO (checked in the dedicated logo test); here the permission gate is proven.',
  },
  'DELETE /tenant/logo': { kind: 'none' },
  'GET /tenant/subscription': { kind: 'none' },
  // S3-15e2; US-PUSH-05, -07; brainstorm §3.9; invariants 1, 7, 10.
  'POST /push/opened': { kind: 'none', body: () => ({ kind: 'message' }) },
  'GET /push/settings': { kind: 'none' },
  'PUT /push/settings': { kind: 'none', body: () => NOTIFICATION_SETTINGS_DEFAULTS },
  'GET /push/subscriptions': { kind: 'none' },
  'POST /push/subscriptions': {
    kind: 'none',
    body: () => {
      const e = createECDH('prime256v1');
      e.generateKeys();
      return {
        subscription: {
          endpoint: `https://fcm.googleapis.com/fcm/send/${uuidv7()}`,
          keys: {
            p256dh: e.getPublicKey().toString('base64url'),
            auth: randomBytes(16).toString('base64url'),
          },
        },
      };
    },
  },
  'DELETE /push/subscriptions/:id': { kind: 'pushSubscription' },
  'POST /push/test': {
    kind: 'none',
    body: () => ({ subscriptionId: uuidv7() }),
    ok: 503,
    okCode: 'PUSH_NOT_CONFIGURED',
    note: 'push is development-only config (Q-11); the send itself is proven in push-test-http.test.ts',
  },
  'GET /me': { kind: 'none' },
  'GET /me/sessions': { kind: 'none' },
  'GET /me/sessions/:id': { kind: 'mySession' },
  'DELETE /me/sessions': { kind: 'none' },
  'DELETE /me/sessions/:id': { kind: 'mySession' },
  'POST /me/password': {
    kind: 'none',
    body: ({ actor }) => ({
      currentPassword: pwOf.get(actor.userId) ?? PASSWORD,
      newPassword: `Mat khau moi ${randomInt(1e9)} xyz`,
    }),
    settle: ({ actor }, body) =>
      pwOf.set(actor.userId, (body as { newPassword: string }).newPassword),
  },
  'POST /auth/logout': { kind: 'none' },
  'GET /audit-logs': { kind: 'none' },
  'GET /users': { kind: 'none' },
  'GET /users/:id': { kind: 'user' },
  'POST /users': {
    kind: 'none',
    body: ({ tenant }) => ({
      fullName: 'Nhan vien moi',
      phone: phone(),
      assignments: saleAt(tenant, 'q1'),
    }),
    foreignBody: ({ foreign }) => ({
      fullName: 'Nhan vien la',
      phone: phone(),
      assignments: saleAt(foreign, 'q1'),
    }),
  },
  'PATCH /users/:id': { kind: 'user', body: () => ({ fullName: 'Ten moi' }) },
  'PUT /users/:id/branch-roles': {
    kind: 'user',
    body: ({ tenant, target }) => ({ assignments: saleAt(tenant, target?.loc ?? 'q1') }),
  },
  'GET /users/:id/sessions': { kind: 'user' },
  'GET /users/:id/sessions/:sessionId': { kind: 'userSession' },
  'DELETE /users/:id/sessions': { kind: 'user' },
  'DELETE /users/:id/sessions/:sessionId': { kind: 'userSession' },
  'POST /users/:id/disable': { kind: 'user' },
  'POST /users/:id/enable': { kind: 'user', targetStatus: 'disabled' },
  'POST /users/:id/unlock': { kind: 'user' },
  'POST /users/:id/activation-link': { kind: 'user', targetStatus: 'invited', body: () => ({}) },
  'POST /users/:id/password-reset-link': { kind: 'user', body: () => ({}) },
};
