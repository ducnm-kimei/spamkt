// Super Admin channel health (S2-18c; US-ADM-07; Q-25 (b); CLAUDE.md invariants 1 (exception 3),
// 7, 8). One `asOf` per request (injectable clock, as the tenant view of S2-12) and one withPlatform
// transaction; the answer is parsed with the shared strict schema before it leaves, so no other
// field can ever reach the Super Admin. Read only: nothing is written, not even an audit row.
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  type PlatformChannelHealthList,
  platformChannelHealthListSchema,
  type PlatformChannelHealthQuery,
  type PlatformChannelHealthTenantDetail,
  platformChannelHealthTenantDetailSchema,
  type PlatformChannelHealthTenantQuery,
} from '@spamkt/shared';
import { withPlatform } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { listTenants, overview, tenantAccounts } from './channel-health.repository.js';

@Injectable()
export class PlatformChannelHealthService {
  constructor(private readonly now: () => Date = () => new Date()) {}

  async list(query: PlatformChannelHealthQuery): Promise<PlatformChannelHealthList> {
    const asOf = this.now();
    const result = await withPlatform(async (tx) => ({
      overview: await overview(tx, asOf),
      ...(await listTenants(tx, query, asOf)),
    }));
    return platformChannelHealthListSchema.parse({ asOf: asOf.toISOString(), ...result });
  }

  /** 404 (the same as GET /platform/tenants/:id) when the tenant does not exist. */
  async tenant(
    tenantId: string,
    query: PlatformChannelHealthTenantQuery,
  ): Promise<PlatformChannelHealthTenantDetail> {
    const asOf = this.now();
    const result = await withPlatform((tx) => tenantAccounts(tx, tenantId, query, asOf));
    if (result === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    return platformChannelHealthTenantDetailSchema.parse({ asOf: asOf.toISOString(), ...result });
  }
}
