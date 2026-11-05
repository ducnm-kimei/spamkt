// S2-12: scoped health and chat availability reads; all tenant data stays in one transaction.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  channelHealthQuerySchema,
  type ChannelHealthList,
  type ChannelHealthQuery,
  type ChannelStatusList,
} from '@spamkt/shared';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import {
  chatViewBranchScope,
  listChannelHealth,
  listChannelStatus,
} from './channel-health.repository.js';
import type { ScopeAccess } from '../rbac/scope-sql.js';

@Injectable()
export class ChannelHealthService {
  constructor(private readonly now: () => Date = () => new Date()) {}

  async health(
    tenantId: string,
    access: ScopeAccess,
    query: ChannelHealthQuery,
  ): Promise<ChannelHealthList> {
    const parsed = channelHealthQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return withTenant(tenantId, (tx) =>
      listChannelHealth(tx, access, { ...parsed.data, asOf: this.now() }),
    );
  }

  async status(
    tenantId: string,
    userId: string,
    access: ScopeAccess,
    query: ChannelHealthQuery,
  ): Promise<ChannelStatusList> {
    if (userId !== access.userId) throw new TypeError('status user must match scoped access');
    const parsed = channelHealthQuerySchema.safeParse(query);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return withTenant(tenantId, async (tx) => {
      const asOf = this.now();
      if (access.scope === undefined)
        return { items: [], nextCursor: null, asOf: asOf.toISOString() };
      if (access.scope.all || (!access.scope.assigned && !access.scope.own)) {
        return listChannelStatus(tx, access, { ...parsed.data, asOf });
      }
      const extra = await chatViewBranchScope(tx, userId);
      if (extra === undefined) return { items: [], nextCursor: null, asOf: asOf.toISOString() };
      const narrowed = Object.freeze({
        userId: access.userId,
        scope: extra,
        branchFilter: access.branchFilter,
      });
      return listChannelStatus(tx, narrowed, { ...parsed.data, asOf });
    });
  }
}
