// S34-01b; US-CUS-21; permissions.md §7.1 item 2i; CLAUDE.md invariants 1, 2, 3, 5. Permissions are
// read again in the transaction of the read or the write (the guard's check is not the scope);
// customer.view, chat.send and both scopes are enforced by outreach.repository.ts.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  type CustomerZaloAccountList,
  customerZaloAccountListSchema,
  openCustomerConversationBodySchema,
  type OpenCustomerConversationResult,
  openCustomerConversationResultSchema,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import type { InboxActor } from '../inbox.service.js';
import {
  listCustomerZaloAccounts,
  openCustomerConversation,
  type OutreachCaller,
} from './outreach.repository.js';

@Injectable()
export class OutreachService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private inTenant<T>(
    actor: InboxActor,
    fn: (tx: Tx, caller: OutreachCaller) => Promise<T>,
  ): Promise<T> {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      return fn(tx, { userId: actor.userId, effective: loaded.effective });
    });
  }

  accounts(actor: InboxActor, customerId: string): Promise<CustomerZaloAccountList> {
    return this.inTenant(actor, async (tx, caller) => {
      const items = await listCustomerZaloAccounts(tx, caller, customerId);
      return customerZaloAccountListSchema.parse({ items });
    });
  }

  async open(
    actor: InboxActor,
    customerId: string,
    rawBody: unknown,
  ): Promise<OpenCustomerConversationResult> {
    const body = openCustomerConversationBodySchema.safeParse(rawBody ?? {});
    if (!body.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const { channelAccountId } = body.data;
    return this.inTenant(actor, async (tx, caller) => {
      const conversationId = await openCustomerConversation(
        tx,
        this.audit,
        caller,
        customerId,
        channelAccountId,
      );
      return openCustomerConversationResultSchema.parse({ conversationId });
    });
  }
}
