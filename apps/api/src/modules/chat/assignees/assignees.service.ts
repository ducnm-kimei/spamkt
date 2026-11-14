// S3-06b; US-INB-10; permissions.md §2 (chat.assign), §5, §7.1 items 2b, 6, §8; CLAUDE.md
// invariants 2, 3, 8. Permissions are read again in the transaction of the read or the write (the
// guard's check is not the scope): the list uses the scope of GET /conversations/:id; a write needs
// chat.assign (none = 403, even to assign oneself), scoped by assignTarget (else the same 404).
// S3-17b (brainstorm §3.2; invariants 2, 3): canAssign on the list and the candidates use
// findAssignTarget, the scope of the writes: a display flag and a suggestion; the writes check
// again.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  addAssigneeBodySchema,
  type Assignee,
  type AssigneeCandidateList,
  type AssigneeList,
  assigneeCandidateListSchema,
  assigneeCandidatesQuerySchema,
  assigneeListSchema,
  assigneeSchema,
  scopeOf,
  transferAssigneeBodySchema,
} from '@spamkt/shared';
import type { z } from 'zod';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { verifiedScope } from '../../rbac/scope-sql.js';
import { conversationAccessOf, findConversationInScope } from '../conversation-scope.js';
import type { InboxActor } from '../inbox.service.js';
import {
  assignTarget,
  changeAssignees,
  findAssignTarget,
  listAssigneeCandidates,
  listAssignees,
} from './assignee-writes.js';

type Change = Omit<Parameters<typeof changeAssignees>[3], 'actorUserId'>;
const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);

async function effectiveOf(tx: Tx, actor: InboxActor) {
  const loaded = await loadEffectivePermissions(tx, actor.userId);
  if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return loaded.effective;
}

/** The caller's chat.assign as a scope access (none = 403 PERMISSION_DENIED). */
async function assignAccessOf(tx: Tx, actor: InboxActor) {
  const assign = scopeOf(await effectiveOf(tx, actor), 'chat.assign');
  if (assign === undefined) throw new AppException(403, PERMISSION_DENIED);
  return { userId: actor.userId, scope: verifiedScope(assign) };
}

/** Display flag: chat.assign and the write routes' target reached (their 404 = false). */
async function canAssign(
  tx: Tx,
  effective: Awaited<ReturnType<typeof effectiveOf>>,
  actor: InboxActor,
  conversationId: string,
): Promise<boolean> {
  const assign = scopeOf(effective, 'chat.assign');
  if (assign === undefined) return false;
  const access = { userId: actor.userId, scope: verifiedScope(assign) };
  try {
    await findAssignTarget(tx, access, conversationId);
    return true;
  } catch (error) {
    if (error instanceof AppException && error.getStatus() === 404) return false;
    throw error;
  }
}

function parsed<S extends z.ZodType>(schema: S, raw: unknown): z.infer<S> {
  const result = schema.safeParse(raw ?? {});
  if (!result.success) throw badRequest();
  return result.data;
}

@Injectable()
export class AssigneesService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  list(actor: InboxActor, conversationId: string): Promise<AssigneeList> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await effectiveOf(tx, actor);
      const access = conversationAccessOf(effective, actor.userId);
      const { customerId } = await findConversationInScope(tx, access, conversationId);
      // A group has no customer, so no assignee and nothing to assign.
      if (customerId === null) return assigneeListSchema.parse({ items: [], canAssign: false });
      const items = await listAssignees(tx, customerId);
      const flag = await canAssign(tx, effective, actor, conversationId);
      return assigneeListSchema.parse({ items, canAssign: flag });
    });
  }

  /** S3-17b: up to 20 suggested assignees (chat.assign, the write scope, else the same 404). */
  async candidates(
    actor: InboxActor,
    conversationId: string,
    rawQuery: unknown,
  ): Promise<AssigneeCandidateList> {
    const { q } = parsed(assigneeCandidatesQuerySchema, rawQuery);
    return withTenant(actor.tenantId, async (tx) => {
      const target = await findAssignTarget(tx, await assignAccessOf(tx, actor), conversationId);
      const items = await listAssigneeCandidates(tx, target, q);
      return assigneeCandidateListSchema.parse({ items });
    });
  }

  /** One write: chat.assign re-read, the scoped and locked target, the change; then the assignee
   * `shown` as the list shows it. `created` false: nothing was written. */
  private write(actor: InboxActor, conversationId: string, change: Change, shown?: string) {
    return withTenant(actor.tenantId, async (tx) => {
      const target = await assignTarget(tx, await assignAccessOf(tx, actor), conversationId);
      const actorUserId = actor.userId;
      const created = await changeAssignees(tx, this.audit, target, { ...change, actorUserId });
      const id = shown?.toLowerCase();
      const found = (await listAssignees(tx, target.customerId)).find((a) => a.userId === id);
      return { created, assignee: found === undefined ? undefined : assigneeSchema.parse(found) };
    });
  }

  async add(actor: InboxActor, conversationId: string, rawBody: unknown) {
    const add = parsed(addAssigneeBodySchema, rawBody);
    const { created, assignee } = await this.write(actor, conversationId, { add }, add.userId);
    return { created, assignee: assignee! };
  }

  async remove(actor: InboxActor, conversationId: string, userId: string): Promise<void> {
    await this.write(actor, conversationId, { remove: userId });
  }

  async transfer(
    actor: InboxActor,
    conversationId: string,
    userId: string,
    rawBody: unknown,
  ): Promise<Assignee> {
    const { toUserId } = parsed(transferAssigneeBodySchema, rawBody);
    if (toUserId.toLowerCase() === userId.toLowerCase()) throw badRequest();
    const change = { remove: userId, add: { userId: toUserId } };
    return (await this.write(actor, conversationId, change, toUserId)).assignee!;
  }
}
