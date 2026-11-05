// S2-11; US-CH-01/04/05; invariants 2, 3, 7, 8: owner-only at the server guard.
// Lock order: connect locks branch; remove branch then account; rescan account only.
// Never access encrypted session credentials; gateway and removal trigger own that boundary.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  BRANCH_ERROR_CODES,
  CHANNEL_ACCOUNT_ERROR_CODES,
  type ChannelAccount,
  type ChannelAccountCreateRequest,
  type ChannelAccountList,
  type ChannelAccountListQuery,
  type ChannelAccountQr,
  type ChannelAccountRescanRequest,
  channelAccountListQuerySchema,
  channelAccountListSchema,
  channelAccountQrSchema,
} from '@spamkt/shared';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { SESSION_CHECK_RETRY_AFTER_S } from '../auth/auth.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import {
  channelAccountView,
  createChannelAccount,
  findActiveChannelAccount,
  listChannelAccounts,
  lockBranch,
  markChannelAccountRemoved,
  requestRunning,
} from './channel-account.repository.js';
import { writeChannelAccountCommand } from './channel-command.js';
import { ChannelQrReader, ChannelQrUnavailableError } from './channel-qr.js';

type Actor = { tenantId: string; userId: string };

@Injectable()
export class ChannelAccountService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(API_CONFIG) private readonly config: Pick<ApiConfig, 'channel'>,
    @Inject(ChannelQrReader) private readonly reader: ChannelQrReader,
  ) {}

  async list(actor: Actor, query: ChannelAccountListQuery): Promise<ChannelAccountList> {
    const parsed = channelAccountListQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return withTenant(actor.tenantId, async (tx) =>
      channelAccountListSchema.parse(await listChannelAccounts(tx, parsed.data)),
    );
  }

  async connect(
    actor: Actor,
    input: ChannelAccountCreateRequest,
    context?: AuditContext,
  ): Promise<ChannelAccount> {
    return withTenant(actor.tenantId, async (tx) => {
      const result = await createChannelAccount(
        tx,
        {
          tenantId: actor.tenantId,
          branchId: input.branchId,
          kind: 'zalo_personal',
          createdBy: actor.userId,
        },
        this.config.channel.accountsPerBranch,
      );
      if (!result.ok) {
        if (result.code === 'BRANCH_NOT_FOUND') throw scopedNotFound();
        if (result.code === 'BRANCH_ARCHIVED')
          throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_ARCHIVED);
        throw new AppException(409, CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_ACCOUNT_LIMIT);
      }
      const id = result.id;
      await writeChannelAccountCommand(tx, id, 'start');
      await this.audit.record(tx, {
        action: 'channel.connected',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { branchId: input.branchId, channelType: 'zalo_personal' },
        ...(context === undefined ? {} : { context }),
      });
      const row = await findActiveChannelAccount(tx, id);
      if (row === undefined) throw scopedNotFound();
      return channelAccountView(row);
    });
  }

  async rescan(
    actor: Actor,
    id: string,
    input: ChannelAccountRescanRequest,
    context?: AuditContext,
  ): Promise<ChannelAccount> {
    return withTenant(actor.tenantId, async (tx) => {
      const row = await findActiveChannelAccount(tx, id, 'no_key_update');
      if (row === undefined) throw scopedNotFound();
      if (row.sessionState === 'connected' && input.confirm !== true)
        throw new AppException(409, CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_RESCAN_CONFIRM_REQUIRED);
      await requestRunning(tx, id);
      await writeChannelAccountCommand(tx, id, 'rescan');
      await this.audit.record(tx, {
        action: 'channel.rescanned',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { branchId: row.branchId, channelType: row.kind },
        ...(context === undefined ? {} : { context }),
      });
      const next = await findActiveChannelAccount(tx, id);
      if (next === undefined) throw scopedNotFound();
      return channelAccountView(next);
    });
  }

  async remove(actor: Actor, id: string, context?: AuditContext): Promise<void> {
    await withTenant(actor.tenantId, async (tx) => {
      const initial = await findActiveChannelAccount(tx, id);
      if (initial === undefined) throw scopedNotFound();
      await lockBranch(tx, initial.branchId);
      const row = await findActiveChannelAccount(tx, id, 'no_key_update');
      if (row === undefined) throw scopedNotFound();
      if ((await markChannelAccountRemoved(tx, id)) !== 1) throw scopedNotFound();
      await writeChannelAccountCommand(tx, id, 'stop');
      await this.audit.record(tx, {
        action: 'channel.removed',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        before: { branchId: row.branchId, channelType: row.kind },
        ...(context === undefined ? {} : { context }),
      });
    });
  }

  async qr(actor: Actor, id: string): Promise<ChannelAccountQr> {
    const row = await withTenant(actor.tenantId, (tx) => findActiveChannelAccount(tx, id));
    if (row === undefined) throw scopedNotFound();
    let qr: ChannelAccountQr['qr'] = null;
    if (row.sessionState !== 'connected') {
      try {
        qr = await this.reader.read(actor.tenantId, id);
      } catch (error) {
        if (error instanceof ChannelQrUnavailableError)
          throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
            retryAfter: SESSION_CHECK_RETRY_AFTER_S,
            quiet: true,
          });
        throw error;
      }
    }
    return channelAccountQrSchema.parse({
      id,
      sessionState: row.sessionState,
      statusReason: row.statusReason,
      qr,
    });
  }
}
