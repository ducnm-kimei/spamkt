// S3-08b; US-INB-13; permissions.md §5, §7.1 item 2f, §8; CLAUDE.md invariants 1, 2, 3, 8.
// One withTenant per call; permissions are re-read in the same transaction (the guard's check is
// not the scope). Whole-spa replies (branch null) need tenant.settings besides chat.assign (else
// 403); a branch reply needs chat.assign over that branch (`all` or its branch list; assigned/own
// cover no branch), else the same 404 as a missing or foreign one. Every change is audited (ids
// and codes only). The title and body never reach a log, an audit row, an outbox or an error.
// S3-08c: the list (chat.send) and the replies rendered for one conversation (send scope; names
// masked without customer.phone.full, one conversation.phone_viewed when an unmasked name with a
// phone is shown). `text` is '' when there is nothing to insert: the composer never gets the raw
// template (blank result, or tooLong).
// S15-04c (M12): the conversation's replies follow its Zalo account's branch list (the branches the
// sender covers by chat.send ∪ the queue reach, or by a role there with an assigned/own send).
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type ConversationQuickReply,
  type ConversationQuickReplyList,
  conversationQuickReplyListSchema,
  createQuickReplyBodySchema,
  type EffectivePermissions,
  maskPhonesInText,
  QUICK_REPLY_ERROR_CODES,
  QUICK_REPLY_MAX_PER_TENANT,
  type QuickReply,
  type QuickReplyList,
  quickReplyListSchema,
  quickReplySchema,
  renderQuickReply,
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
import { scopedNotFound, verifiedScope } from '../../rbac/scope-sql.js';
import { queueReachOf } from '../conversation-scope.js';
import type { InboxActor } from '../inbox.service.js';
import { conversationCustomerId, nearestConfirmedStart } from './appointment-label.repository.js';
import {
  countQuickReplies,
  deleteQuickReply,
  findComposeTarget,
  findQuickReply,
  insertQuickReply,
  isActiveBranch,
  isTitleTaken,
  listForConversation,
  listQuickReplies,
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

const appointmentTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
function formatAppointment(at: Date): string {
  const parts = appointmentTime.formatToParts(at);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)!.value;
  return `${value('hour')}:${value('minute')} ${value('day')}/${value('month')}/${value('year')}`;
}

/** chat.assign (or any scope) covers this branch: `all` or the branch list only. */
export const covers = (scope: Scope | undefined, branchId: string): boolean =>
  scope !== undefined && (scope.all || scope.branchIds.includes(branchId.toLowerCase()));

/** Whether `p` may write the place `branchId`: whole spa needs tenant.settings and chat.assign. */
const canEdit = (p: EffectivePermissions, branchId: string | null): boolean =>
  branchId === null
    ? scopeOf(p, 'tenant.settings') !== undefined && scopeOf(p, 'chat.assign') !== undefined
    : covers(scopeOf(p, 'chat.assign'), branchId);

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

  /** The settings page: whole spa + the branches of chat.send ∪ chat.assign; canEdit per item. */
  async list(actor: InboxActor): Promise<QuickReplyList> {
    const items = await this.inTenant(actor, async (tx, p) => {
      const scopes = [scopeOf(p, 'chat.send'), scopeOf(p, 'chat.assign')];
      if (scopes[0] === undefined) throw denied();
      const all = scopes.some((s) => s?.all === true);
      const branchIds = [...new Set(scopes.flatMap((s) => s?.branchIds ?? []))];
      const rows = await listQuickReplies(tx, { all, branchIds });
      return rows.map((row) => ({ ...row, canEdit: canEdit(p, row.branchId) }));
    });
    return quickReplyListSchema.parse({ items });
  }

  /** S3-08c, the composer: chat.send (none = 403) in the send scope incl. the queue (else 404);
   * whole spa + the covered branches of the account's list (S15-04c), rendered. Reads only,
   * plus the phone audit. */
  async forConversation(
    actor: InboxActor,
    conversationId: string,
    context?: AuditContext,
  ): Promise<ConversationQuickReplyList> {
    const items = await this.inTenant(actor, async (tx, p) => {
      const send = scopeOf(p, 'chat.send');
      if (send === undefined) throw denied();
      const access = {
        userId: actor.userId,
        send: verifiedScope(send),
        queueReach: queueReachOf(p),
      };
      const phone = scopeOf(p, 'customer.phone.full');
      const target = await findComposeTarget(
        tx,
        access,
        phone && verifiedScope(phone),
        conversationId,
      );
      const name = target.threadType === 'group' ? null : target.customerName;
      let appointmentLabel: string | null = null;
      const appointmentView = scopeOf(p, 'appointment.view');
      if (appointmentView !== undefined && target.threadType !== 'group') {
        const customerId = await conversationCustomerId(tx, target.id);
        if (customerId !== null) {
          const start = await nearestConfirmedStart(tx, {
            customerId,
            appointmentScope: { userId: actor.userId, scope: appointmentView },
          });
          if (start !== null) appointmentLabel = formatAppointment(start);
        }
      }
      const ctx = { customerName: name, phoneFull: target.phoneFull, appointmentLabel };
      const { send: sendScope, queueReach } = access;
      const reach = {
        userId: actor.userId,
        all: sendScope.all || queueReach?.all === true,
        branchIds: [
          ...new Set(
            [...sendScope.branchIds, ...(queueReach?.branchIds ?? [])].map((id) =>
              id.toLowerCase(),
            ),
          ),
        ].sort(),
        viaRoles: sendScope.assigned || sendScope.own,
      };
      const rows = await listForConversation(tx, target.channelAccountId, reach);
      const shown = rows.map((row) => ({ row, out: renderQuickReply(row.body, ctx) }));
      const nameShown = shown.some(
        ({ row, out }) => !out.tooLong && row.body.includes('{ten_khach}'),
      );
      if (target.phoneFull && name !== null && maskPhonesInText(name) !== name && nameShown) {
        await this.audit.record(tx, {
          action: 'conversation.phone_viewed',
          actor: { kind: 'user', id: actor.userId },
          objectId: target.id,
          ...withContext(context),
        });
      }
      return shown.map(({ row, out }): ConversationQuickReply => {
        const empty = out.tooLong || out.text.trim() === '';
        const { id, branchId, branchName, title } = row;
        return {
          id,
          branchId,
          branchName,
          title,
          text: empty ? '' : out.text,
          missing: out.missing,
          tooLong: out.tooLong,
        };
      });
    });
    return conversationQuickReplyListSchema.parse({ items });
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
