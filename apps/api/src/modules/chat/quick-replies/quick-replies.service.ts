// S3-08b; US-INB-13; permissions.md §5, §7.1 item 2f, §8; CLAUDE.md invariants 1, 2, 3, 8.
// One withTenant per call; permissions are re-read in the same transaction (the guard's check is
// not the scope). Whole-spa replies (branch null) need tenant.settings besides chat.assign (else
// 403); a branch reply needs chat.assign over that branch (`all` or its branch list; assigned/own
// cover no branch), else the same 404 as a missing or foreign one. Every change is audited (ids
// and codes only). The title and body never reach a log, an audit row, an outbox or an error.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  createQuickReplyBodySchema,
  type EffectivePermissions,
  QUICK_REPLY_ERROR_CODES,
  QUICK_REPLY_MAX_PER_TENANT,
  type QuickReply,
  quickReplySchema,
  type Scope,
  scopeOf,
  updateQuickReplyBodySchema,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import type { InboxActor } from '../inbox.service.js';
import {
  countQuickReplies,
  deleteQuickReply,
  findQuickReply,
  insertQuickReply,
  isActiveBranch,
  isTitleTaken,
  lockTenantQuickReplies,
  type QuickReplyRow,
  updateQuickReply,
} from './quick-replies.repository.js';

type Change = 'created' | 'updated' | 'deleted';
const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const denied = () => new AppException(403, PERMISSION_DENIED);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });
const { QUICK_REPLY_LIMIT_REACHED, QUICK_REPLY_TITLE_TAKEN, VERSION_CONFLICT } =
  QUICK_REPLY_ERROR_CODES;

/** chat.assign (or any scope) covers this branch: `all` or the branch list only. */
export const covers = (scope: Scope | undefined, branchId: string): boolean =>
  scope !== undefined && (scope.all || scope.branchIds.includes(branchId.toLowerCase()));

/** Write check of one place: 403 without chat.assign or (whole spa) tenant.settings; else 404. */
function authorizeWrite(p: EffectivePermissions, branchId: string | null): void {
  const assign = scopeOf(p, 'chat.assign');
  if (assign === undefined) throw denied();
  if (branchId === null && scopeOf(p, 'tenant.settings') === undefined) throw denied();
  if (branchId !== null && !covers(assign, branchId)) throw scopedNotFound();
}

const titleTaken = (error: unknown): never => {
  throw isTitleTaken(error) ? new AppException(409, QUICK_REPLY_TITLE_TAKEN) : error;
};

@Injectable()
export class QuickRepliesService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inTenant<T>(actor: InboxActor, fn: (tx: Tx, p: EffectivePermissions) => Promise<T>) {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      return fn(tx, loaded.effective);
    });
  }

  private record(tx: Tx, actor: InboxActor, row: QuickReplyRow, action: Change, c?: AuditContext) {
    const fields = { action, branchId: row.branchId };
    return this.audit.record(tx, {
      action: 'quick_reply.changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: row.id,
      ...(action === 'deleted' ? { before: fields } : { after: fields }),
      ...withContext(c),
    });
  }

  /** Permission → tenant lock → limit (409) → active branch (404) → insert → audit. */
  async create(actor: InboxActor, raw: unknown, context?: AuditContext): Promise<QuickReply> {
    const parsed = createQuickReplyBodySchema.safeParse(raw ?? {});
    if (!parsed.success) throw badRequest();
    const { branchId, title, body } = parsed.data;
    const row = await this.inTenant(actor, async (tx, p) => {
      authorizeWrite(p, branchId);
      await lockTenantQuickReplies(tx);
      if ((await countQuickReplies(tx)) >= QUICK_REPLY_MAX_PER_TENANT) {
        throw new AppException(409, QUICK_REPLY_LIMIT_REACHED);
      }
      if (branchId !== null && !(await isActiveBranch(tx, branchId))) throw scopedNotFound();
      const made = await insertQuickReply(tx, { branchId, title, body, createdBy: actor.userId });
      await this.record(tx, actor, made, 'created', context);
      return made;
    }).catch(titleTaken);
    return quickReplySchema.parse({ ...row, canEdit: true });
  }

  /** Optimistic `version`: stale → 409; identical values → 200 with nothing written. */
  async update(
    actor: InboxActor,
    id: string,
    raw: unknown,
    context?: AuditContext,
  ): Promise<QuickReply> {
    const parsed = updateQuickReplyBodySchema.safeParse(raw ?? {});
    if (!parsed.success) throw badRequest();
    const input = parsed.data;
    const row = await this.inTenant(actor, async (tx, p) => {
      const current = await findQuickReply(tx, id);
      if (current === undefined) throw scopedNotFound();
      authorizeWrite(p, current.branchId);
      if (current.version !== input.version) throw new AppException(409, VERSION_CONFLICT);
      const next = { title: input.title ?? current.title, body: input.body ?? current.body };
      if (next.title === current.title && next.body === current.body) return current;
      const updated = await updateQuickReply(tx, current.id, input.version, next);
      if (updated === undefined) throw new AppException(409, VERSION_CONFLICT);
      await this.record(tx, actor, updated, 'updated', context);
      return updated;
    }).catch(titleTaken);
    return quickReplySchema.parse({ ...row, canEdit: true });
  }

  /** Real delete; a repeat is 404. */
  async remove(actor: InboxActor, id: string, context?: AuditContext): Promise<void> {
    await this.inTenant(actor, async (tx, p) => {
      const current = await findQuickReply(tx, id);
      if (current === undefined) throw scopedNotFound();
      authorizeWrite(p, current.branchId);
      if (!(await deleteQuickReply(tx, current.id))) throw scopedNotFound();
      await this.record(tx, actor, current, 'deleted', context);
    });
  }
}
