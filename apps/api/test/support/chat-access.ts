// S2-19a: the expected chat access of a fixture user, written from the documents only:
// docs/plan/permissions.md §1 (scopes), §2 (role table, parsed by parsePermissionsDoc), §3 rule 7
// (valid scopes per permission), §4.2 (union of assignments), §6 last paragraph and §7.1 (the
// unassigned queue), docs/plan/erd.md decision 11 (what "unassigned" means, groups) and the user
// story US-CH (chat availability line). PURE: no database, no server, no production import (types
// only). It never reads role_permissions, customer_assignees or the scope helpers of the API, so a
// scope widened anywhere (seed, migration, guard, SQL predicate) disagrees with it and turns the
// matrix red. The fixture tells it who is assigned to what, as built (`BuiltConv`).
import type { Actor, Loc, RoleRef, Scope } from './permission-world.js';

/** Column order of parsePermissionsDoc() (checked against SYSTEM_COLUMNS by chat-access.test). */
export const CHAT_COLUMNS = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;

/** permissions.md §2 as parsePermissionsDoc returns it (index = CHAT_COLUMNS). */
export type DocMatrix = Record<string, (Scope | undefined)[]>;
export type Grants = Readonly<Partial<Record<string, Scope>>>;
export type TenantKey = 'a' | 'b';
export type ChatLoc = 'q1' | 'q3';

/** A fixture user: S1-22 assignments, plus the grants of the custom role it holds (if any). */
export interface ChatActor {
  readonly key: string;
  readonly assignments: readonly { readonly loc: Loc; readonly role: RoleRef }[];
  /** Grants of the `custom` role of its assignments (CUSTOM_GRANTS for the S1-22 custom user). */
  readonly customGrants?: Grants;
}

/** A conversation as one actor sees its assignees. */
export interface ChatConv {
  readonly key: string;
  readonly tenant: TenantKey;
  readonly loc: ChatLoc;
  readonly thread: 'user' | 'group';
  /** The `sale`-kind assignee of the customer: the actor, someone else, or nobody. */
  readonly saleAssignee: 'self' | 'other' | null;
  /** The actor is an assignee of another kind (technician/doctor). */
  readonly otherAssignee?: 'self';
}

/** A conversation as the fixture built it: assignees named by actor key (or any other label). */
export interface BuiltConv {
  readonly key: string;
  readonly tenant: TenantKey;
  readonly loc: ChatLoc;
  readonly thread: 'user' | 'group';
  readonly sale: string | null;
  readonly others: readonly string[];
}

export const asSeenBy = (c: BuiltConv, actorKey: string): ChatConv => ({
  key: c.key,
  tenant: c.tenant,
  loc: c.loc,
  thread: c.thread,
  saleAssignee: c.sale === null ? null : c.sale === actorKey ? 'self' : 'other',
  ...(c.others.includes(actorKey) ? { otherAssignee: 'self' as const } : {}),
});

/** Same shape as an S1-22 Actor (its custom role grants CUSTOM_GRANTS, passed by the caller). */
export const chatActorOf = (a: Actor, customGrants?: Grants): ChatActor => ({
  key: a.key,
  assignments: a.assignments,
  ...(customGrants === undefined ? {} : { customGrants }),
});

/** Scope per assignment for `permission` (§2 for system roles; the custom role's own grants). */
function grantsOf(matrix: DocMatrix, actor: ChatActor, permission: string) {
  return actor.assignments.flatMap((a) => {
    let scope: Scope | undefined;
    if (a.role === 'custom') {
      if (actor.customGrants === undefined) {
        throw new Error(`fixture error: ${actor.key} holds a custom role without customGrants`);
      }
      scope = actor.customGrants[permission];
    } else {
      scope = matrix[permission]?.[CHAT_COLUMNS.indexOf(a.role)];
    }
    return scope === undefined ? [] : [{ loc: a.loc, scope }];
  });
}

/** §5: the functional permission is held at some scope (else 403 PERMISSION_DENIED). */
export const holdsPermission = (matrix: DocMatrix, actor: ChatActor, permission: string) =>
  grantsOf(matrix, actor, permission).length > 0;

/** §1, §4.2: an `all` grant or a `branch` grant of an assignment at that branch (a chain-wide
 * assignment with `branch` covers every branch). For branch-owned records (accounts, queue). */
export const reachesBranch = (
  matrix: DocMatrix,
  actor: ChatActor,
  permission: string,
  loc: ChatLoc,
) =>
  grantsOf(matrix, actor, permission).some(
    (g) => g.scope === 'all' || (g.scope === 'branch' && (g.loc === 'chain' || g.loc === loc)),
  );

/** S15-03c: a branch made for the call (no assignment there) is reached by an `all` grant, or a
 * `branch` grant of a chain-wide assignment (it covers every active branch, §4.2). */
export const reachesFreshBranch = (matrix: DocMatrix, actor: ChatActor, permission: string) =>
  grantsOf(matrix, actor, permission).some(
    (g) => g.scope === 'all' || (g.scope === 'branch' && g.loc === 'chain'),
  );

/** chat.view / chat.send reach a conversation (§1, §4.2, erd.md decision 11). */
function conversationReach(
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  conv: ChatConv,
  permission: 'chat.view' | 'chat.send',
): boolean {
  // §5: another tenant's record is never reached (RLS), whatever the scope.
  if (conv.tenant !== tenant) return false;
  return grantsOf(matrix, actor, permission).some((g) => {
    // §1 `all`: the whole tenant.
    if (g.scope === 'all') return true;
    // §1/§4.2 `branch`: the branch of the assignment; chain-wide `branch` = every branch.
    if (g.scope === 'branch') return g.loc === 'chain' || g.loc === conv.loc;
    // §1/§4.2 `assigned`: the actor is an assignee of the customer, any kind, any branch
    // (decision 11, §7.1 item 1); a group thread has no customer, so never `assigned`.
    if (g.scope === 'assigned') {
      return (
        conv.thread === 'user' && (conv.saleAssignee === 'self' || conv.otherAssignee === 'self')
      );
    }
    // §3 rule 7: `own` is not a scope of chat.view/chat.send; it reaches nothing.
    return false;
  });
}

/** What the read routes may show: chat.view reaches it, OR chat.queue covers its branch and it is
 * an unassigned user thread (§7.1 items 2/2b, P-03 (a); decision 11: "unassigned" = no `sale`
 * assignee, a technician/doctor alone keeps it in the queue; groups never enter the queue). Only
 * `branch`/`all` of chat.queue cover a queue (§6 last paragraph: never `assigned`/`own`). */
export function chatReadable(
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  conv: ChatConv,
): boolean {
  if (conversationReach(matrix, tenant, actor, conv, 'chat.view')) return true;
  return (
    conv.tenant === tenant &&
    conv.thread === 'user' &&
    conv.saleAssignee === null &&
    reachesBranch(matrix, actor, 'chat.queue', conv.loc)
  );
}

/** What the send routes may act on: the chat.send scope alone (§3 rule 7, "chat.send không rộng
 * hơn chat.view": the queue does not open sending). */
export const chatSendable = (
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  conv: ChatConv,
): boolean => conversationReach(matrix, tenant, actor, conv, 'chat.send');

/** POST /conversations/:id/messages (S3-06a; permissions.md §7.1 items 2b-2d, US-INB-09): what
 * chatSendable reaches, OR an unassigned user thread of the queue (no `sale` assignee, decision 11)
 * when the actor holds chat.send at any scope AND covers the branch with chat.queue `branch`/`all`
 * or chat.view `branch`/`all` (2c: those count as the queue; never `assigned`/`own`). The first
 * sender becomes its `sale`; `done` and retry keep chatSendable (the queue opens sending only). */
export const chatRepliable = (
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  conv: ChatConv,
): boolean =>
  chatSendable(matrix, tenant, actor, conv) ||
  (conv.tenant === tenant &&
    conv.thread === 'user' &&
    conv.saleAssignee === null &&
    holdsPermission(matrix, actor, 'chat.send') &&
    (reachesBranch(matrix, actor, 'chat.queue', conv.loc) ||
      reachesBranch(matrix, actor, 'chat.view', conv.loc)));

/** The assignee writes (S3-06b; US-INB-10; permissions.md §2 `chat.assign` all/branch, §7.1 items
 * 2b and 6): chat.assign `all`, or `branch` at the conversation's branch, on a 1-1 thread of the
 * same tenant (a group has no customer, so no assignee). Who is assigned does not matter (a
 * manager reassigns at any time). The fixture gives each customer one conversation, so the Q-36
 * default (every 1-1 thread of the customer covered) adds nothing here. */
export const chatAssignable = (
  matrix: DocMatrix,
  tenant: TenantKey,
  actor: ChatActor,
  conv: ChatConv,
): boolean =>
  conv.tenant === tenant &&
  conv.thread === 'user' &&
  reachesBranch(matrix, actor, 'chat.assign', conv.loc);

/** GET /channel-accounts/status: user story US-CH ("Nhân viên có `chat.view` ở cơ sở đó thấy dòng
 * trạng thái"): chat.view `all` = every branch; otherwise the branches of the assignments that
 * grant chat.view at any scope (a chain-wide one = every branch). */
export const statusVisible = (matrix: DocMatrix, actor: ChatActor, loc: ChatLoc): boolean =>
  grantsOf(matrix, actor, 'chat.view').some(
    (g) => g.scope === 'all' || g.loc === 'chain' || g.loc === loc,
  );

/** An S2 route: its permission is a chat.* or channel.* one (brainstorm D3). */
export const isS2Route = (r: { readonly permission?: string | undefined }) =>
  r.permission !== undefined &&
  (r.permission.startsWith('chat.') || r.permission.startsWith('channel.'));

/** Mounted S2 routes without an entry in `specs` (a new route turns the matrix red). */
export const missingChatSpecs = (
  rows: readonly { readonly route: string; readonly permission?: string | undefined }[],
  specs: Readonly<Record<string, unknown>>,
): string[] =>
  rows
    .filter(isS2Route)
    .filter((r) => !(r.route in specs))
    .map((r) => r.route);

/** Entries of `specs` that name no mounted S2 route. */
export const staleChatSpecs = (
  rows: readonly { readonly route: string; readonly permission?: string | undefined }[],
  specs: Readonly<Record<string, unknown>>,
): string[] => {
  const mounted = new Set(rows.filter(isS2Route).map((r) => r.route));
  return Object.keys(specs).filter((k) => !mounted.has(k));
};
