// S2-11; US-CH-01/04/05; invariants 2, 3, 7, 8: channel.connect at the server guard, then the
// caller's scope on the branch / the account's branch list (S15-03b, ADR 0003 M9: 404 outside it;
// a shared account is removed and branch lists are edited only with `all`, else 403).
// Lock order: connect locks branch; remove branch then account; rescan account only; a branch-list
// edit locks the branch, then its accounts in ascending id.
// Never access encrypted session credentials; gateway and removal trigger own that boundary.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  BRANCH_ERROR_CODES,
  CHANNEL_ACCOUNT_ERROR_CODES,
  type ChannelAccount,
  type ChannelBranchLinks,
  type ChannelBranchLinksQuery,
  type ChannelBranchLinksUpdate,
  type ChannelBranchLinksUpdateRequest,
  type ChannelAccountCreateRequest,
  type ChannelAccountList,
  type ChannelAccountListQuery,
  type ChannelAccountQr,
  type ChannelAccountRescanRequest,
  channelAccountListQuerySchema,
  channelAccountListSchema,
  channelAccountQrSchema,
  channelBranchLinksQuerySchema,
  channelBranchLinksSchema,
  channelBranchLinksUpdateRequestSchema,
  channelBranchLinksUpdateSchema,
  scopeSchema,
} from '@spamkt/shared';
import { z } from 'zod';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { recomputeNicknamesOfAccount } from './inbound/contact-sweep.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { SESSION_CHECK_RETRY_AFTER_S } from '../auth/auth.guard.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { type ScopeAccess, scopedNotFound } from '../rbac/scope-sql.js';
import {
  accountLinkCount,
  activeBranchLinkCount,
  activeLinksOfBranch,
  type BranchLinkRow,
  coversBranch,
  deleteLinks,
  insertLinks,
  linksOf,
  listBranchLinks,
  lockActiveAccounts,
  lockBranchStatus,
  setBranchDefault,
} from './channel-account-branches.repository.js';
import {
  channelAccountView,
  createChannelAccount,
  findActiveChannelAccount,
  findConnectableAccount,
  listChannelAccounts,
  lockBranch,
  markChannelAccountRemoved,
  requestRunning,
} from './channel-account.repository.js';
import { writeChannelAccountCommand } from './channel-command.js';
import { ChannelQrReader, ChannelQrUnavailableError } from './channel-qr.js';

type Actor = { tenantId: string; userId: string };

/** `channel.connect` chain-wide (`all`): only that edits branch lists or removes a shared account. */
const holdsAll = (access: ScopeAccess) =>
  z.uuid().safeParse(access.userId).success &&
  scopeSchema.safeParse(access.scope).data?.all === true;
const denied = () => new AppException(403, PERMISSION_DENIED);
/** The audited shape of one account's branch list: sorted ids, ids only (M9). */
function linkState(links: readonly BranchLinkRow[], accountId: string) {
  const own = links.filter((link) => link.channelAccountId === accountId);
  return {
    branchIds: own.map((link) => link.branchId).sort(),
    defaultBranchIds: own
      .filter((link) => link.isDefault)
      .map((link) => link.branchId)
      .sort(),
  };
}
const sameState = (a: ReturnType<typeof linkState>, b: ReturnType<typeof linkState>) =>
  a.branchIds.join() === b.branchIds.join() &&
  a.defaultBranchIds.join() === b.defaultBranchIds.join();

@Injectable()
export class ChannelAccountService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(API_CONFIG) private readonly config: Pick<ApiConfig, 'channel'>,
    @Inject(ChannelQrReader) private readonly reader: ChannelQrReader,
  ) {}

  async list(
    actor: Actor,
    access: ScopeAccess,
    query: ChannelAccountListQuery,
  ): Promise<ChannelAccountList> {
    const parsed = channelAccountListQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return withTenant(actor.tenantId, async (tx) =>
      channelAccountListSchema.parse(await listChannelAccounts(tx, access, parsed.data)),
    );
  }

  async connect(
    actor: Actor,
    access: ScopeAccess,
    input: ChannelAccountCreateRequest,
    context?: AuditContext,
  ): Promise<ChannelAccount> {
    // A branch outside the scope is the same 404 as a missing one, before any write.
    if (!coversBranch(access, input.branchId)) throw scopedNotFound();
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
    access: ScopeAccess,
    id: string,
    input: ChannelAccountRescanRequest,
    context?: AuditContext,
  ): Promise<ChannelAccount> {
    return withTenant(actor.tenantId, async (tx) => {
      const row = await findConnectableAccount(tx, access, id, 'no_key_update');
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

  /** "Đồng bộ tin nhắn": asks the gateway for one phone history sync; the phone owner confirms. */
  async syncMessages(
    actor: Actor,
    access: ScopeAccess,
    id: string,
    context?: AuditContext,
  ): Promise<ChannelAccount> {
    return withTenant(actor.tenantId, async (tx) => {
      const row = await findConnectableAccount(tx, access, id, 'no_key_update');
      if (row === undefined) throw scopedNotFound();
      if (row.sessionState !== 'connected')
        throw new AppException(409, CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_SYNC_NOT_CONNECTED);
      await writeChannelAccountCommand(tx, id, 'sync_messages');
      await this.audit.record(tx, {
        action: 'channel.sync_requested',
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

  async remove(
    actor: Actor,
    access: ScopeAccess,
    id: string,
    context?: AuditContext,
  ): Promise<void> {
    await withTenant(actor.tenantId, async (tx) => {
      const initial = await findConnectableAccount(tx, access, id);
      if (initial === undefined) throw scopedNotFound();
      await lockBranch(tx, initial.branchId);
      const row = await findConnectableAccount(tx, access, id, 'no_key_update');
      if (row === undefined) throw scopedNotFound();
      // A shared account (any other link, archived branches included) needs `all` (M9).
      if (!holdsAll(access) && (await accountLinkCount(tx, id)) !== 1) throw denied();
      if ((await markChannelAccountRemoved(tx, id)) !== 1) throw scopedNotFound();
      await writeChannelAccountCommand(tx, id, 'stop');
      await recomputeNicknamesOfAccount(tx, id);
      await this.audit.record(tx, {
        action: 'channel.removed',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        before: { branchId: row.branchId, channelType: row.kind },
        ...(context === undefined ? {} : { context }),
      });
    });
  }

  async qr(actor: Actor, access: ScopeAccess, id: string): Promise<ChannelAccountQr> {
    const row = await withTenant(actor.tenantId, (tx) => findConnectableAccount(tx, access, id));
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

  /** S15-03b: the branch lists of the active accounts in the caller's channel.connect scope. */
  async branchLinks(
    actor: Actor,
    access: ScopeAccess,
    query: ChannelBranchLinksQuery,
  ): Promise<ChannelBranchLinks> {
    const parsed = channelBranchLinksQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return withTenant(actor.tenantId, async (tx) =>
      channelBranchLinksSchema.parse(await listBranchLinks(tx, access, parsed.data)),
    );
  }

  /**
   * S15-03b (ADR 0003 M9): replaces the active Zalo accounts of a branch and its default. Owner
   * only (`all`, else 403 before any read). One transaction: branch lock, account locks, link
   * rows, default, one audit per account whose list changed. Links of removed accounts are kept.
   */
  async updateBranchLinks(
    actor: Actor,
    access: ScopeAccess,
    branchId: string,
    input: ChannelBranchLinksUpdateRequest,
    context?: AuditContext,
  ): Promise<ChannelBranchLinksUpdate> {
    if (!holdsAll(access)) throw denied();
    const parsed = channelBranchLinksUpdateRequestSchema.safeParse(input);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const requested = parsed.data.channelAccountIds.map((id) => id.toLowerCase()).sort();
    const defaultId = parsed.data.defaultChannelAccountId?.toLowerCase() ?? null;
    const result = await withTenant(actor.tenantId, async (tx) => {
      const status = await lockBranchStatus(tx, branchId);
      if (status === undefined) throw scopedNotFound();
      if (status === 'archived') throw new AppException(409, BRANCH_ERROR_CODES.BRANCH_ARCHIVED);
      const current = await activeLinksOfBranch(tx, branchId);
      const currentIds = current.map((link) => link.channelAccountId);
      const locked = new Set(
        await lockActiveAccounts(tx, [...new Set([...currentIds, ...requested])].sort()),
      );
      // A requested account that is missing, removed or another tenant's: the scoped 404.
      if (requested.some((id) => !locked.has(id))) throw scopedNotFound();
      if (defaultId !== null && !requested.includes(defaultId))
        throw new AppException(422, CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_DEFAULT_INVALID);
      // Accounts removed meanwhile are no longer locked: their links are never touched.
      const dropped = currentIds.filter((id) => locked.has(id) && !requested.includes(id));
      const added = requested.filter((id) => !currentIds.includes(id));
      const currentDefault = current.find((link) => link.isDefault)?.channelAccountId ?? null;
      const response = {
        branchId: branchId.toLowerCase(),
        channelAccountIds: requested,
        defaultChannelAccountId: defaultId,
      };
      if (dropped.length === 0 && added.length === 0 && currentDefault === defaultId)
        return response;
      for (const id of dropped) {
        if ((await activeBranchLinkCount(tx, id)) === 1)
          throw new AppException(409, CHANNEL_ACCOUNT_ERROR_CODES.CHANNEL_ACCOUNT_NEEDS_BRANCH);
      }
      const touched = [...locked].sort();
      const before = await linksOf(tx, touched);
      await deleteLinks(tx, branchId, dropped);
      await insertLinks(tx, {
        tenantId: actor.tenantId,
        branchId,
        accountIds: added,
        createdBy: actor.userId,
      });
      await setBranchDefault(tx, branchId, defaultId);
      const after = await linksOf(tx, touched);
      for (const id of touched) {
        const was = linkState(before, id);
        const now = linkState(after, id);
        if (sameState(was, now)) continue;
        await this.audit.record(tx, {
          action: 'channel_account.branches_changed',
          actor: { kind: 'user', id: actor.userId },
          objectId: id,
          before: was,
          after: now,
          ...(context === undefined ? {} : { context }),
        });
      }
      return response;
    });
    return channelBranchLinksUpdateSchema.parse(result);
  }
}
