// S2-19a (brief §14 gate for S2; permissions.md §2, §4.2, §5, §7.1, §8; erd.md decision 11;
// CLAUDE.md invariants 1, 2): every S2 route (a mounted route whose @RequirePermission is chat.* or
// channel.*, found with discover() from the metadata of the real app) x every fixture user x every
// fixture conversation of support/chat-world.ts (actors: S1-22 users, saleQ1, saleNoQueue and, S3-20a,
// viewOnly = custom role with only chat.view `branch` at Q.1). The expected outcome comes from the INDEPENDENT
// model support/chat-access.ts (documents + fixture assignees), never from production code:
//   403 PERMISSION_DENIED  the route's permission is not held at any scope (random id: the check
//                          precedes any lookup)
//   2xx                    held and the model reaches the target (chat.view ∪ chat.queue for the
//                          read routes, chat.send alone for done/retry, chat.send ∪ the queue for
//                          sending a message: S3-06a, chatRepliable; chat.assign over the branch of
//                          a 1-1 thread for the assignee writes: S3-06b, chatAssignable)
//   404 NOT_FOUND          held and not reached, or a record of tenant B (same body, requestId aside)
// Lists and counts: the fixture ids returned equal exactly the model's set. A mounted S2 route
// without an entry in CHAT_ROUTE_SPECS, or an entry without a route, turns the suite red. Negative
// proof: a widened cell (technician chat.view, Sale chat.queue) written as the schema owner is
// reported for exactly the holders of that role. Real server, Compose Postgres/Redis, no external
// service. CHAT_MATRIX_OUT=<file> writes the ledger (fixture keys and codes only, never text).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  asSeenBy,
  CHAT_COLUMNS,
  type ChatLoc,
  chatAssignable,
  chatReadable,
  chatRepliable,
  chatSendable,
  type DocMatrix,
  holdsPermission,
  isS2Route,
  missingChatSpecs,
  reachesBranch,
  reachesFreshBranch,
  staleChatSpecs,
  statusVisible,
} from '../support/chat-access.js';
import {
  buildChatWorld,
  type ChatActorRef,
  type ChatFixture,
  type ChatWorld,
  freshCopy,
} from '../support/chat-world.js';
import { PNG_1X1 } from '../support/images.js';
import { send } from '../support/http.js';
import {
  callRoute,
  discover,
  isTenantRow,
  type Out,
  type Row,
} from '../support/permission-driver.js';
import {
  addBranch,
  addChannelAccount,
  addStaff,
  parsePermissionsDoc,
  type TenantWorld,
} from '../support/permission-world.js';
import {
  bindHost,
  codeOf,
  json,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';

const matrix = parsePermissionsDoc();

type Target =
  | 'conversation'
  | 'message'
  | 'list'
  | 'counts'
  | 'accountList'
  | 'accountStatus'
  | 'account'
  /** S15-03b: PUT a branch's Zalo list (owner only, `all`); not iterated by the channel.connect
   * describe below: its cases are in test/channel/channel-branch-links-http.test.ts. */
  | 'branchLinks'
  | 'quickReplies';
type Check = 'read' | 'send' | 'reply' | 'assign' | 'recalled' | 'connect' | 'health' | 'status';

interface BodyContext {
  readonly cw: ChatWorld;
  readonly tenant: TenantWorld;
}

interface ChatRouteSpec {
  readonly target: Target;
  readonly check: Check;
  /** Status of the permitted call when it is not the handler's success status (with `note`). */
  readonly ok?: number;
  readonly okCode?: string;
  readonly note?: string;
  /** The route has side effects: every permitted call gets a freshCopy (or a fresh account). */
  readonly fresh?: boolean;
  readonly body?: (c: BodyContext) => unknown;
  /** The `:userId` of the call on `target` (S3-06b: an assignee written for the call). */
  readonly userParam?: (c: BodyContext, target: ChatFixture) => Promise<string>;
  /** The `:noteId` of the call on `target` (S3-07a: a note written by `actor` for the call). */
  readonly noteParam?: (
    c: BodyContext,
    target: ChatFixture,
    actor: ChatActorRef,
  ) => Promise<string>;
  /** Body pointing into tenant B (route without :id taking an id in the body) -> 404. */
  readonly foreignBody?: (c: BodyContext) => unknown;
}

/** The permission the documents name for each check (permissions.md §2, §3 rule on chat.send,
 * §7.1; US-CH for the status line); the route's declared permission must be this one. */
const PERMISSION_OF: Record<Check, string> = {
  read: 'chat.view',
  send: 'chat.send',
  // S3-06a: sending a message = chat.send, plus the queue (§7.1 items 2b-2d).
  reply: 'chat.send',
  // S3-06b: list = chat.view; assign, remove and transfer = chat.assign (§2, §7.1 items 2b, 6).
  assign: 'chat.assign',
  // S3-09b: the original content of a recalled message (Q-10), never implied by chat.view.
  recalled: 'chat.recalled.view',
  connect: 'channel.connect',
  health: 'channel.view',
  status: 'chat.view',
};

const CHAT_ROUTE_SPECS: Record<string, ChatRouteSpec> = {
  'GET /conversations': { target: 'list', check: 'read' },
  'GET /conversations/counts': { target: 'counts', check: 'read' },
  'GET /conversations/:id': { target: 'conversation', check: 'read' },
  'GET /conversations/:id/messages': { target: 'conversation', check: 'read' },
  'POST /conversations/:id/read': {
    target: 'conversation',
    check: 'read',
    fresh: true,
    body: () => ({}),
  },
  'POST /conversations/:id/done': {
    target: 'conversation',
    check: 'send',
    fresh: true,
    body: () => ({}),
  },
  'POST /conversations/:id/messages': {
    target: 'conversation',
    check: 'reply',
    fresh: true,
    body: () => ({ externalMessageId: uuidv7(), text: 'Da em nhan lich' }),
  },
  'POST /conversations/:id/images': {
    target: 'conversation',
    check: 'reply',
    fresh: true,
    body: () => PNG_1X1,
  },
  'POST /messages/:id/retry': { target: 'message', check: 'send', fresh: true },
  'GET /conversations/:id/assignees': { target: 'conversation', check: 'read' },
  // S3-17b: assignee suggestions: chat.assign over the branch of a 1-1 thread, as the writes.
  'GET /conversations/:id/assignees/candidates': { target: 'conversation', check: 'assign' },
  // The owner of tenant A has chat.view `all` (eligible on every conversation of A) and is never a
  // fixture assignee: a valid new assignee everywhere (201 on POST, 200 on transfer).
  'POST /conversations/:id/assignees': {
    target: 'conversation',
    check: 'assign',
    fresh: true,
    body: ({ cw }) => ({ userId: cw.senders.a, kind: 'sale' }),
  },
  // :userId = an extra staff member written as a technician of the fresh copy (any 1-1 copy, both
  // tenants; a group has no customer: a random id, 404 anyway since groups are never assignable).
  'DELETE /conversations/:id/assignees/:userId': {
    target: 'conversation',
    check: 'assign',
    fresh: true,
    userParam: (c, target) => extraAssignee(c.cw, target),
  },
  'POST /conversations/:id/assignees/:userId/transfer': {
    target: 'conversation',
    check: 'assign',
    fresh: true,
    body: ({ cw }) => ({ toUserId: cw.senders.a }),
    userParam: (c, target) => extraAssignee(c.cw, target),
  },
  // S3-07a: notes. Create and delete = chat.send ∪ the queue (§7.1 item 2g, as sending a message).
  'GET /conversations/:id/notes': { target: 'conversation', check: 'read' },
  'POST /conversations/:id/notes': {
    target: 'conversation',
    check: 'reply',
    fresh: true,
    body: () => ({ body: 'Ghi chu' }),
  },
  // :noteId = a note of the actor itself on the fresh copy (tenant B: a random id, 404 anyway).
  'DELETE /conversations/:id/notes/:noteId': {
    target: 'conversation',
    check: 'reply',
    fresh: true,
    noteParam: (_c, target, actor) => ownNote(target, actor),
  },
  // S3-07b: who can be mentioned; the same scope as writing a note (chat.send ∪ the queue).
  'GET /conversations/:id/mentionable': { target: 'conversation', check: 'reply' },
  // S3-09b: callRoute fills :id only; the literal :messageId is no recalled message, so a holder
  // gets 404 in scope or not (same body); success and the four cases in
  // test/chat/recalled-content-http.test.ts.
  'POST /conversations/:id/messages/:messageId/recalled-content': {
    target: 'conversation',
    check: 'recalled',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'the literal :messageId: 404 after the permission and scope gates',
    body: () => ({}),
  },
  // S3-08c: quick replies rendered for the composer; the send scope (chat.send ∪ the queue).
  'GET /conversations/:id/quick-replies': { target: 'conversation', check: 'reply' },
  // S3-08b: quick reply management (no conversation target): the permission gate here; scope,
  // whole spa (tenant.settings) and the four cases in test/chat/quick-replies-http.test.ts.
  'GET /quick-replies': { target: 'quickReplies', check: 'send' },
  'POST /quick-replies': {
    target: 'quickReplies',
    check: 'assign',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random branch id: 404 after the permission gate',
    body: () => ({ branchId: uuidv7(), title: `Mau ${uuidv7()}`, body: 'Chao' }),
  },
  'PATCH /quick-replies/:id': {
    target: 'quickReplies',
    check: 'assign',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random reply id: 404 after the permission gate',
    body: () => ({ version: 1, title: 'X' }),
  },
  'DELETE /quick-replies/:id': {
    target: 'quickReplies',
    check: 'assign',
    ok: 404,
    okCode: 'NOT_FOUND',
    note: 'a random reply id: 404 after the permission gate',
  },
  'GET /channel-accounts/health': { target: 'accountList', check: 'health' },
  'GET /channel-accounts/status': { target: 'accountStatus', check: 'status' },
  'GET /channel-accounts': { target: 'accountList', check: 'connect' },
  'POST /channel-accounts': {
    target: 'accountList',
    check: 'connect',
    fresh: true,
    body: async ({ tenant }) => ({ branchId: await addBranch(tenant) }),
    foreignBody: async ({ cw }) => ({ branchId: await addBranch(cw.b) }),
  },
  'GET /channel-accounts/:id/qr': { target: 'account', check: 'connect', fresh: true },
  'POST /channel-accounts/:id/rescan': {
    target: 'account',
    check: 'connect',
    fresh: true,
    body: () => ({ confirm: true }),
  },
  // The matrix account has not connected, so a permitted call passes the gate and answers 409.
  'POST /channel-accounts/:id/sync-messages': {
    target: 'account',
    check: 'connect',
    fresh: true,
    ok: 409,
    okCode: 'CHANNEL_SYNC_NOT_CONNECTED',
    note: 'the fixture account is not connected; a permitted caller reaches the state check after the gate. 200 case: test/channel/channel-account.service.test.ts.',
  },
  'DELETE /channel-accounts/:id': { target: 'account', check: 'connect', fresh: true },
  // S15-03b (ADR 0003 M9): the branch lists of the accounts in the caller's channel.connect scope.
  'GET /channel-accounts/branch-links': { target: 'accountList', check: 'connect' },
  'PUT /channel-accounts/branch-links/:id': { target: 'branchLinks', check: 'connect' },
};

// One server for discovery and for the requests; closed in afterAll (the shared pool with it).
const server: Server = await startServer();
const rows = discover(server.app);
const tenantRows = rows.filter(isTenantRow);
const s2Rows = tenantRows.filter((r) => isS2Route(r) && r.route in CHAT_ROUTE_SPECS);
const rowsOf = (targets: readonly Target[], checks?: readonly Check[]) =>
  s2Rows.filter((r) => {
    const spec = CHAT_ROUTE_SPECS[r.route]!;
    return targets.includes(spec.target) && (checks === undefined || checks.includes(spec.check));
  });

let cw: ChatWorld;
const extras = new Map<string, string>();
/** A staff member (per tenant, made once) written as a technician of `target`'s customer. */
async function extraAssignee(w: ChatWorld, target: ChatFixture): Promise<string> {
  if (target.customerId === null) return uuidv7();
  const t = target.tenant === 'a' ? w.a : w.b;
  let userId = extras.get(t.tenantId);
  if (userId === undefined) {
    userId = await addStaff(t, [{ loc: 'q1', role: 'sale' }]);
    extras.set(t.tenantId, userId);
  }
  await asOwnerTenant(t.tenantId, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'technician')",
      [t.tenantId, target.customerId, userId],
    ),
  );
  return userId;
}
/** A note by `actor` on `target`, written as the schema owner (tenant B: a random id). */
async function ownNote(target: ChatFixture, actor: ChatActorRef): Promise<string> {
  if (target.tenant === 'b') return uuidv7();
  const id = uuidv7();
  await asOwnerTenant(cw.a.tenantId, (client) =>
    client.query(
      `INSERT INTO internal_notes (id, tenant_id, conversation_id, branch_id, author_user_id, body)
        SELECT $1, tenant_id, id, branch_id, $3, 'Ghi chu' FROM conversations WHERE id = $2`,
      [id, target.id, actor.userId],
    ),
  );
  return id;
}
/** `row` with `:userId` / `:noteId` filled (callRoute fills :id and :sessionId only). */
const withUser = (row: Row, userId: string | undefined, noteId?: string): Row => {
  let path = row.r.path;
  if (userId !== undefined) path = path.replace(':userId', userId);
  if (noteId !== undefined) path = path.replace(':noteId', noteId);
  return path === row.r.path ? row : { ...row, r: { ...row.r, path } };
};
const ledger: Record<string, unknown>[] = [];

interface Expected {
  readonly status: number;
  readonly code: string;
}
const DENIED: Expected = { status: 403, code: 'PERMISSION_DENIED' };
const NOT_FOUND: Expected = { status: 404, code: 'NOT_FOUND' };
const label = (o: Pick<Out, 'status' | 'code'>) =>
  `${o.status}${o.code === '' ? '' : ` ${o.code}`}`;
const okOf = (row: Row, spec: ChatRouteSpec): Expected => ({
  status: spec.ok ?? row.httpCode,
  code: spec.okCode ?? '',
});

const tokens = new Map<string, string>();
async function tokenOf(tenant: TenantWorld, userId: string): Promise<string> {
  let token = tokens.get(userId);
  if (token === undefined) {
    token = (await openSession(tenant.tenantId, userId)).token;
    tokens.set(userId, token);
  }
  return token;
}
const bearer = (token: string): [string, string][] => [['authorization', `Bearer ${token}`]];

/** A 404 body without its per-request id (permissions.md §5: the same body for every 404). */
const bodyOf404 = (text: string) => {
  const rest = { ...json(text) };
  delete rest.requestId;
  return JSON.stringify(rest);
};
const baseline404 = new Map<string, string>();

interface Cell {
  readonly route: string;
  readonly who: string;
  readonly conv: string;
}

/** Records one cell (unless `record` is false); a deviation is appended to `bad`. */
function check(bad: string[], cell: Cell, expected: Expected, actual: Out, record: boolean): void {
  if (record) {
    ledger.push({ ...cell, expected: label(expected), actual: label(actual) });
  }
  const where = `${cell.route} ${cell.who} ${cell.conv}`;
  if (label(actual) !== label(expected)) {
    bad.push(`${where}: expected ${label(expected)}, got ${label(actual)}`);
    return;
  }
  if (actual.status === 404) {
    const base = baseline404.get(cell.route);
    if (base !== undefined && bodyOf404(actual.text) !== base) {
      bad.push(`${where}: 404 body differs from the 404 of a random id`);
    }
  }
}

/** The 404 body of a random id on `row` (owner of tenant A), the reference of "same body". */
async function ensureBaseline(row: Row, spec: ChatRouteSpec, w: ChatWorld): Promise<void> {
  if (baseline404.has(row.route)) return;
  const owner = w.actors.find((x) => x.key === 'owner')!;
  const token = await tokenOf(w.a, owner.userId);
  const out = await callRoute(
    server,
    row,
    w.a.host,
    token,
    { id: uuidv7() },
    spec.body?.({ cw: w, tenant: w.a }),
  );
  if (out.status === 404) baseline404.set(row.route, bodyOf404(out.text));
}

/** Expected outcome of `actor` on a conversation/message route against `conv` (the model). */
function conversationExpected(
  m: DocMatrix,
  row: Row,
  spec: ChatRouteSpec,
  actor: ChatActorRef,
  conv: ChatFixture,
): Expected {
  if (!holdsPermission(m, actor, row.permission!)) return DENIED;
  const seen = asSeenBy(conv, actor.key);
  const reached =
    spec.check === 'read'
      ? chatReadable(m, 'a', actor, seen)
      : spec.check === 'reply'
        ? chatRepliable(m, 'a', actor, seen)
        : spec.check === 'assign'
          ? chatAssignable(m, 'a', actor, seen)
          : chatSendable(m, 'a', actor, seen);
  return reached ? okOf(row, spec) : NOT_FOUND;
}

const caseOf = (want: Expected, conv: ChatFixture) =>
  want.status === 403
    ? '403'
    : want.status === 404
      ? conv.tenant === 'b'
        ? '404 tenant'
        : '404 scope'
      : 'ok';

/** Every actor x every fixture conversation (tenant A and `b-q1`) on a conversation/message route;
 * returns the deviations. A user without the permission is called once with a random id. */
async function conversationCases(
  row: Row,
  spec: ChatRouteSpec,
  w: ChatWorld,
  m: DocMatrix = matrix,
  record = true,
): Promise<string[]> {
  const bad: string[] = [];
  await ensureBaseline(row, spec, w);
  for (const actor of w.actors) {
    const token = await tokenOf(w.a, actor.userId);
    if (!holdsPermission(m, actor, row.permission!)) {
      const body = spec.body?.({ cw: w, tenant: w.a });
      const out = await callRoute(server, row, w.a.host, token, { id: uuidv7() }, body);
      check(bad, { route: row.route, who: actor.key, conv: '-' }, DENIED, out, record);
      continue;
    }
    for (const conv of w.convs) {
      const want = conversationExpected(m, row, spec, actor, conv);
      const target = spec.fresh ? await freshCopy(w, conv) : conv;
      const id = spec.target === 'message' ? target.outboundId : target.id;
      const body = spec.body?.({ cw: w, tenant: w.a });
      const userId = await spec.userParam?.({ cw: w, tenant: w.a }, target);
      const noteId = await spec.noteParam?.({ cw: w, tenant: w.a }, target, actor);
      const filled = withUser(row, userId, noteId);
      const out = await callRoute(server, filled, w.a.host, token, { id }, body);
      const cell = { route: row.route, who: actor.key, conv: conv.key, case: caseOf(want, conv) };
      check(bad, cell, want, out, record);
    }
  }
  return bad;
}

/** GET `path` with every page (cursor); the status of the first non-200 page stops it. */
async function pages(
  w: ChatWorld,
  path: string,
  token: string,
  limit: number,
): Promise<{ out: Out; items: Record<string, unknown>[] }> {
  const items: Record<string, unknown>[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const query = `limit=${limit}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
    const reply = await send(server.port, 'GET', `${w.a.host}:${server.port}`, `${path}?${query}`, {
      lines: bearer(token),
    });
    const out = {
      status: reply.status,
      code: reply.status >= 400 ? codeOf(reply).slice(4) : '',
      text: reply.text,
    };
    if (reply.status !== 200) return { out, items };
    const body = json(reply.text) as {
      items: Record<string, unknown>[];
      nextCursor: string | null;
    };
    items.push(...body.items);
    cursor = body.nextCursor;
    if (cursor === null) return { out, items };
  }
  throw new Error(`${path}: more than 50 pages`);
}

beforeAll(async () => {
  cw = await buildChatWorld(bindHost, matrix);
}, 180_000);
afterAll(async () => {
  const file = process.env.CHAT_MATRIX_OUT;
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ledger, null, 1));
  }
  await server.app.close();
  await closeDatabase();
});

describe('S2 route coverage of the chat matrix', () => {
  it('every mounted chat.*/channel.* route has an entry (a new S2 route turns this red)', () => {
    expect(tenantRows.filter(isS2Route).length).toBeGreaterThanOrEqual(15);
    expect(missingChatSpecs(tenantRows, CHAT_ROUTE_SPECS)).toEqual([]);
  });

  it('no entry is stale: every entry names a mounted S2 route', () => {
    expect(staleChatSpecs(tenantRows, CHAT_ROUTE_SPECS)).toEqual([]);
  });

  it('each S2 route declares the permission the documents name for what it does', () => {
    const wrong = s2Rows
      .filter((r) => r.permission !== PERMISSION_OF[CHAT_ROUTE_SPECS[r.route]!.check])
      .map((r) => `${r.route}: ${r.permission}`);
    expect(wrong).toEqual([]);
    for (const r of s2Rows) expect(r.access).toBe('permission');
  });

  it('a mounted S2 route without an entry is reported (negative proof)', () => {
    const fake = [
      { route: 'POST /conversations/:id/assign', permission: 'chat.assign' },
      { route: 'GET /users', permission: 'user.manage' },
    ];
    expect(missingChatSpecs(fake, CHAT_ROUTE_SPECS)).toEqual(['POST /conversations/:id/assign']);
  });
});

describe('lists and counts contain exactly the model set', () => {
  const route = (r: string) => s2Rows.find((x) => x.route === r);
  const fixtureKeys = (ids: ReadonlySet<string>, convs: readonly ChatFixture[]) =>
    convs
      .filter((c) => ids.has(c.id))
      .map((c) => c.key)
      .sort();

  it('GET /conversations (every page, default filters): ids ∩ fixtures = chatReadable', async () => {
    const row = route('GET /conversations');
    expect(row).toBeDefined();
    const bad: string[] = [];
    for (const actor of cw.actors) {
      const token = await tokenOf(cw.a, actor.userId);
      const cell = { route: row!.route, who: actor.key, conv: '*' };
      if (!holdsPermission(matrix, actor, row!.permission!)) {
        const out = await callRoute(server, row!, cw.a.host, token, undefined, undefined);
        check(bad, cell, DENIED, out, true);
        continue;
      }
      const { out, items } = await pages(cw, row!.r.path, token, 50);
      if (out.status !== 200) {
        check(bad, cell, okOf(row!, CHAT_ROUTE_SPECS[row!.route]!), out, true);
        continue;
      }
      const ids = new Set(items.map((i) => String(i.id)));
      const expected = cw.convs
        .filter((c) => chatReadable(matrix, 'a', actor, asSeenBy(c, actor.key)))
        .map((c) => c.key)
        .sort();
      const actual = fixtureKeys(ids, cw.convs);
      ledger.push({ ...cell, expected: expected.join(','), actual: actual.join(',') });
      if (actual.join(',') !== expected.join(','))
        bad.push(`${cell.route} ${actor.key}: expected [${expected}], got [${actual}]`);
      const foreign = [...cw.convs, ...cw.copies].filter((c) => c.tenant === 'b' && ids.has(c.id));
      if (foreign.length > 0) bad.push(`${cell.route} ${actor.key}: tenant B ids listed`);
    }
    expect(bad).toEqual([]);
  }, 120_000);

  it('GET /conversations/counts: unassigned = the readable unassigned user threads', async () => {
    const row = route('GET /conversations/counts');
    expect(row).toBeDefined();
    const bad: string[] = [];
    for (const actor of cw.actors) {
      const token = await tokenOf(cw.a, actor.userId);
      const out = await callRoute(server, row!, cw.a.host, token, undefined, undefined);
      const cell = { route: row!.route, who: actor.key, conv: '*' };
      if (!holdsPermission(matrix, actor, row!.permission!)) {
        check(bad, cell, DENIED, out, true);
        continue;
      }
      if (out.status !== 200) {
        check(bad, cell, okOf(row!, CHAT_ROUTE_SPECS[row!.route]!), out, true);
        continue;
      }
      // Every conversation of tenant A the suite made so far (fixtures and fresh copies).
      const expected = [...cw.convs, ...cw.copies].filter((c) => {
        const seen = asSeenBy(c, actor.key);
        return (
          c.tenant === 'a' &&
          seen.thread === 'user' &&
          seen.saleAssignee === null &&
          chatReadable(matrix, 'a', actor, seen)
        );
      }).length;
      // The counter stops at UNREAD_COUNT_CAP (100): the fixture must stay below it.
      if (expected >= 100) throw new Error('FIXTURE_ABOVE_COUNT_CAP');
      const actual = Number((json(out.text) as { unassigned: unknown }).unassigned);
      ledger.push({ ...cell, expected: String(expected), actual: String(actual) });
      if (actual !== expected)
        bad.push(`${cell.route} ${actor.key}: expected ${expected}, got ${actual}`);
    }
    expect(bad).toEqual([]);
  }, 120_000);

  const accountCases = async (
    routeKey: string,
    idOf: (item: Record<string, unknown>) => string,
    visible: (actor: ChatActorRef, loc: ChatLoc) => boolean,
  ) => {
    const row = route(routeKey);
    expect(row).toBeDefined();
    const bad: string[] = [];
    for (const actor of cw.actors) {
      const token = await tokenOf(cw.a, actor.userId);
      const cell = { route: row!.route, who: actor.key, conv: '*' };
      if (!holdsPermission(matrix, actor, row!.permission!)) {
        const out = await callRoute(server, row!, cw.a.host, token, undefined, undefined);
        check(bad, cell, DENIED, out, true);
        continue;
      }
      const { out, items } = await pages(cw, row!.r.path, token, 100);
      if (out.status !== 200) {
        check(bad, cell, okOf(row!, CHAT_ROUTE_SPECS[row!.route]!), out, true);
        continue;
      }
      const ids = new Set(items.map(idOf));
      const locs = ['q1', 'q3'] as const;
      const expected = locs.filter((l) => visible(actor, l)).join(',');
      const actual = locs.filter((l) => ids.has(cw.accounts.a[l])).join(',');
      ledger.push({ ...cell, expected, actual });
      if (actual !== expected)
        bad.push(`${cell.route} ${actor.key}: expected [${expected}], got [${actual}]`);
      if (ids.has(cw.accounts.b.q1))
        bad.push(`${cell.route} ${actor.key}: tenant B account listed`);
    }
    return bad;
  };

  it('GET /channel-accounts/health (channel.view): owner every account, manager Q.1, others 403', async () => {
    const bad = await accountCases(
      'GET /channel-accounts/health',
      (i) => String(i.id),
      (actor, loc) => reachesBranch(matrix, actor, 'channel.view', loc),
    );
    expect(bad).toEqual([]);
  }, 120_000);

  it('GET /channel-accounts/status (chat.view): the branches where the user has chat.view (US-CH)', async () => {
    const bad = await accountCases(
      'GET /channel-accounts/status',
      (i) => String(i.channelAccountId),
      (actor, loc) => statusVisible(matrix, actor, loc),
    );
    expect(bad).toEqual([]);
  }, 120_000);
});

describe('S3-20a: a custom role with only chat.view `branch` (viewOnly) at Q.1', () => {
  const rowOf = (r: string) => s2Rows.find((x) => x.route === r)!;
  const conv = (key: string) => cw.convs.find((c) => c.key === key)!;

  it('reads every Q.1 conversation, gets 404 outside Q.1, 403 on send and notes', async () => {
    const viewOnly = cw.actors.find((x) => x.key === 'viewOnly')!;
    const token = await tokenOf(cw.a, viewOnly.userId);
    const get = rowOf('GET /conversations/:id');
    const read = await callRoute(
      server,
      get,
      cw.a.host,
      token,
      { id: conv('q1-other').id },
      undefined,
    );
    expect(read.status).toBe(200);
    const outside = await callRoute(
      server,
      get,
      cw.a.host,
      token,
      { id: conv('q3-queue').id },
      undefined,
    );
    expect([outside.status, outside.code]).toEqual([404, 'NOT_FOUND']);
    for (const r of ['POST /conversations/:id/messages', 'POST /conversations/:id/notes']) {
      const row = rowOf(r);
      const body = CHAT_ROUTE_SPECS[r]!.body?.({ cw, tenant: cw.a });
      const denied = await callRoute(
        server,
        row,
        cw.a.host,
        token,
        { id: conv('q1-queue').id },
        body,
      );
      expect([r, denied.status, denied.code]).toEqual([r, 403, 'PERMISSION_DENIED']);
    }
    const list = rowOf('GET /conversations');
    const { out, items } = await pages(cw, list.r.path, token, 50);
    expect(out.status).toBe(200);
    const ids = new Set(items.map((i) => String(i.id)));
    const listed = cw.convs
      .filter((c) => ids.has(c.id))
      .map((c) => c.key)
      .sort();
    const q1 = cw.convs
      .filter((c) => c.tenant === 'a' && c.loc === 'q1')
      .map((c) => c.key)
      .sort();
    expect(listed).toEqual(q1);
  }, 120_000);
});

describe.each(rowsOf(['conversation', 'message']))('$route', (row) => {
  const spec = CHAT_ROUTE_SPECS[row.route]!;
  it('403 / 2xx / 404 scope / 404 tenant for every user x conversation (the model)', async () => {
    expect(await conversationCases(row, spec, cw)).toEqual([]);
  }, 240_000);
});

describe.each(rowsOf(['quickReplies']))('quick replies $route', (row) => {
  const spec = CHAT_ROUTE_SPECS[row.route]!;
  it('403 without the permission, else the permitted outcome (random id or branch)', async () => {
    const bad: string[] = [];
    for (const actor of cw.actors) {
      const token = await tokenOf(cw.a, actor.userId);
      const want = holdsPermission(matrix, actor, row.permission!) ? okOf(row, spec) : DENIED;
      const body = spec.body?.({ cw, tenant: cw.a });
      const out = await callRoute(server, row, cw.a.host, token, { id: uuidv7() }, body);
      check(bad, { route: row.route, who: actor.key, conv: '-' }, want, out, true);
    }
    expect(bad).toEqual([]);
  }, 120_000);
});

describe.each(rowsOf(['accountList', 'account'], ['connect']))('channel.connect $route', (row) => {
  const spec = CHAT_ROUTE_SPECS[row.route]!;
  // S15-03c (ADR 0003 M9): Chủ sở hữu `all`, Quản lý `branch`. A permitted call targets a fresh
  // account (or branch) on a fresh branch: `all` holders 2xx, branch-scoped holders the scoped 404;
  // lists answer every holder. Branch-scoped successes: test/channel/channel-connect-manager-http.test.ts.
  it('system roles; branch scope by links; tenant B record 404', async () => {
    const bad: string[] = [];
    if (spec.target === 'account') await ensureBaseline(row, spec, cw);
    for (const actor of cw.actors) {
      const token = await tokenOf(cw.a, actor.userId);
      const held = holdsPermission(matrix, actor, row.permission!);
      const withId = spec.target === 'account';
      if (!held) {
        const out = await callRoute(
          server,
          row,
          cw.a.host,
          token,
          withId ? { id: uuidv7() } : undefined,
          undefined, // refused before the body is read
        );
        check(bad, { route: row.route, who: actor.key, conv: '-' }, DENIED, out, true);
        continue;
      }
      // Permitted, own tenant: a fresh account (or branch) per call.
      const own = withId ? { id: await addChannelAccount(cw.a) } : undefined;
      const out = await callRoute(
        server,
        row,
        cw.a.host,
        token,
        own,
        spec.body?.({ cw, tenant: cw.a }),
      );
      const scoped = withId || spec.fresh === true;
      const want =
        !scoped || reachesFreshBranch(matrix, actor, row.permission!) ? okOf(row, spec) : NOT_FOUND;
      check(bad, { route: row.route, who: actor.key, conv: 'own' }, want, out, true);
      if (row.verb === 'GET' && !withId && out.text.includes(cw.accounts.b.q1)) {
        bad.push(`${row.route} ${actor.key}: tenant B account listed`);
      }
      // Tenant B's record (an id in the path, or a branch id in the body).
      if (withId || spec.foreignBody !== undefined) {
        const foreign = withId ? { id: await addChannelAccount(cw.b) } : undefined;
        const body = withId
          ? spec.body?.({ cw, tenant: cw.b })
          : spec.foreignBody!({ cw, tenant: cw.b });
        const outB = await callRoute(server, row, cw.a.host, token, foreign, body);
        check(bad, { route: row.route, who: actor.key, conv: 'tenant-b' }, NOT_FOUND, outB, true);
      }
    }
    expect(bad).toEqual([]);
  }, 120_000);
});

describe('negative proof: a widened scope cell is reported for exactly its role holders', () => {
  /** permissions.md §2 with one cell changed (what a careless seed or migration would write). */
  const widened = (
    permission: string,
    column: (typeof CHAT_COLUMNS)[number],
    scope: 'branch' | 'all',
  ) => {
    const copy: DocMatrix = Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, [...v]]));
    copy[permission]![CHAT_COLUMNS.indexOf(column)] = scope;
    return copy;
  };
  /** "who conv" of the cells where the widened table reaches and the document does not. */
  const newlyReached = (w: ChatWorld, wide: DocMatrix) =>
    w.actors
      .flatMap((actor) =>
        w.convs
          .filter(
            (c) =>
              holdsPermission(matrix, actor, 'chat.view') &&
              chatReadable(wide, 'a', actor, asSeenBy(c, actor.key)) &&
              !chatReadable(matrix, 'a', actor, asSeenBy(c, actor.key)),
          )
          .map((c) => `${actor.key} ${c.key}`),
      )
      .sort();
  const cellsOf = (bad: readonly string[]) =>
    bad.map((l) => l.split(' ').slice(2, 4).join(' ').replace(/:$/, '')).sort();
  const setScope = (w: ChatWorld, role: 'technician' | 'sale', permission: string, scope: string) =>
    asOwnerTenant(w.a.tenantId, async (client) => {
      const res = await client.query(
        'UPDATE role_permissions SET scope = $1 WHERE tenant_id = $2 AND role_id = $3 AND permission_key = $4',
        [scope, w.a.tenantId, w.a.roleIds[role], permission],
      );
      if (res.rowCount !== 1) throw new Error(`FIXTURE_GRANT_MISSING ${role} ${permission}`);
    });

  it('technician chat.view -> branch, then Sale chat.queue -> all', async () => {
    const scratch = await buildChatWorld(bindHost, matrix);
    const row = s2Rows.find((r) => r.route === 'GET /conversations/:id')!;
    const spec = CHAT_ROUTE_SPECS[row.route]!;
    // The world as built conforms to the documents...
    expect(await conversationCases(row, spec, scratch, matrix, false)).toEqual([]);

    // ...until one cell is widened: technician chat.view assigned -> branch.
    await setScope(scratch, 'technician', 'chat.view', 'branch');
    const tech = await conversationCases(row, spec, scratch, matrix, false);
    expect(tech.length).toBeGreaterThan(0);
    expect(tech.every((l) => l.endsWith('expected 404 NOT_FOUND, got 200'))).toBe(true);
    const techHolders = scratch.actors.filter((x) =>
      x.assignments.some((a) => a.role === 'technician'),
    );
    expect([...new Set(cellsOf(tech).map((c) => c.split(' ')[0]))]).toEqual(
      techHolders.map((x) => x.key),
    );
    expect(cellsOf(tech)).toEqual(
      newlyReached(scratch, widened('chat.view', 'technician', 'branch')),
    );

    // Back to the document: no deviation again.
    await setScope(scratch, 'technician', 'chat.view', 'assigned');
    expect(await conversationCases(row, spec, scratch, matrix, false)).toEqual([]);

    // Sale chat.queue branch -> all: only Sale holders, only on unassigned user threads.
    await setScope(scratch, 'sale', 'chat.queue', 'all');
    const queue = await conversationCases(row, spec, scratch, matrix, false);
    expect(queue.length).toBeGreaterThan(0);
    expect(queue.every((l) => l.endsWith('expected 404 NOT_FOUND, got 200'))).toBe(true);
    const saleHolders = new Set(
      scratch.actors.filter((x) => x.assignments.some((a) => a.role === 'sale')).map((x) => x.key),
    );
    expect(cellsOf(queue).every((c) => saleHolders.has(c.split(' ')[0]!))).toBe(true);
    expect(cellsOf(queue)).toContain('saleQ1 q3-queue');
    const queueKeys = new Set(
      scratch.convs
        .filter((c) => c.tenant === 'a' && c.thread === 'user' && c.sale === null)
        .map((c) => c.key),
    );
    expect(cellsOf(queue).every((c) => queueKeys.has(c.split(' ')[1]!))).toBe(true);
    expect(cellsOf(queue)).toEqual(newlyReached(scratch, widened('chat.queue', 'sale', 'all')));
  }, 300_000);
});
