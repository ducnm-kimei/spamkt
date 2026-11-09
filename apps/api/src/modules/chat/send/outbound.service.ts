// S2-14a; US-INB-06; permissions.md §5, §8; CLAUDE.md invariants 2, 6, 7. chat.send and its scope
// are read in the same transaction as the write (the guard's check is not the scope): none = 403,
// out of that scope = 404. S3-06a (§7.1 items 2b-2d): a send also reaches the queue of the
// sender's queue reach (queueReachOf), and the first sender there becomes the `sale` (audited in
// the same transaction, ids only). Sending writes no log line; the text never leaves except in the
// response to the caller.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type EffectivePermissions,
  type InboxMessage,
  inboxMessageSchema,
  maskPhonesInText,
  scopeOf,
  sendMessageBodySchema,
} from '@spamkt/shared';
import { sqlStateOf, type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { type ScopeAccess, verifiedScope } from '../../rbac/scope-sql.js';
import { queueReachOf } from '../conversation-scope.js';
import type { InboxActor } from '../inbox.service.js';
import {
  type OutboundRow,
  queueOutboundMessage,
  retryFailedMessage,
} from './outbound.repository.js';

const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);

/** The response message. A message written by someone else (a retry) shows phones masked, as
 * the message page does without customer.phone.full. */
function viewOf(actor: InboxActor, row: OutboundRow): InboxMessage {
  const { message } = row;
  const own = row.sentByUserId === actor.userId;
  const text = own || message.text === null ? message.text : maskPhonesInText(message.text);
  return inboxMessageSchema.parse({ ...message, text });
}

@Injectable()
export class OutboundService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inTenant<T>(
    actor: InboxActor,
    fn: (tx: Tx, send: ScopeAccess, effective: EffectivePermissions) => Promise<T>,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      const send = scopeOf(loaded.effective, 'chat.send');
      if (send === undefined) throw new AppException(403, PERMISSION_DENIED);
      return fn(tx, { userId: actor.userId, scope: verifiedScope(send) }, loaded.effective);
    });
  }

  async send(actor: InboxActor, conversationId: string, rawBody: unknown): Promise<InboxMessage> {
    const parsed = sendMessageBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const { tenantId, userId } = actor;
    const input = { tenantId, userId, conversationId, ...parsed.data };
    const attempt = () =>
      this.inTenant(actor, (tx, send, effective) => {
        const access = { userId, send: send.scope!, queueReach: queueReachOf(effective) };
        return queueOutboundMessage(tx, access, input, this.audit);
      });
    // A concurrent request with the same key lost the unique race (23505): run once more, it
    // then replays the stored message or answers the right 409. Never more than one retry.
    const result = await attempt().catch((error: unknown) => {
      if (sqlStateOf(error) !== '23505') throw error;
      return attempt();
    });
    return viewOf(actor, result.row);
  }

  async retry(actor: InboxActor, messageId: string): Promise<InboxMessage> {
    const row = await this.inTenant(actor, (tx, send) =>
      retryFailedMessage(tx, send, { tenantId: actor.tenantId, messageId }),
    );
    return viewOf(actor, row);
  }
}
