// S3-10a: permissions and search index read in the same tenant transaction as the page.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { nameOf } from '../chat/content-mask.js';
import { decodeInboxCursor, encodeInboxCursor } from '../chat/inbox-cursor.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { customerAccessOf } from './customer-scope.js';
import { listCustomers, type CustomerSearch } from './customer-read.repository.js';

@Injectable()
export class CustomerService {
  constructor(@Inject(CryptoService) private readonly crypto: CryptoService) {}
  async list(
    actor: { tenantId: string; userId: string },
    branchFilter: readonly string[] | undefined,
    rawQuery: unknown,
  ): Promise<shared.CustomerList> {
    const parsed = shared.customerListQuerySchema.safeParse(rawQuery);
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { q, cursor, limit } = parsed.data;
    const after = cursor === undefined ? undefined : decodeInboxCursor(cursor);
    if (
      cursor !== undefined &&
      (after === undefined || encodeInboxCursor(after.at, after.id) !== cursor)
    )
      throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const page = await withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined)
        throw new AppException(401, shared.AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      const access = customerAccessOf(loaded.effective, actor.userId, branchFilter);
      let search: CustomerSearch = { kind: 'none' };
      if (q !== undefined) {
        if (/\p{Nd}/u.test(q)) {
          const e164 = shared.normalizePhone(q);
          const hex =
            e164 === undefined
              ? null
              : await this.crypto.blindIndex(tx, actor.tenantId, new Sensitive(e164), 'phone');
          search = { kind: 'phone', bidx: hex === null ? null : Buffer.from(hex, 'hex') };
        } else search = { kind: 'name', q };
      }
      return listCustomers(tx, access, parsed.data, search, after, limit);
    });
    return shared.customerListSchema.parse({
      items: page.rows.map((r) => ({
        id: r.id,
        name: nameOf(r.fullName ?? r.displayName, r.phoneFull),
        phone: r.phone === null ? null : shared.maskPhone(r.phone),
        tags: r.tags,
        primaryBranch: r.primaryBranch,
        source: r.source,
        tier: r.tier,
        stage: r.stage,
        createdAt: new Date(r.createdAt).toISOString(),
        saleAssignees: r.saleAssignees,
      })),
      nextCursor: page.nextCursor,
    });
  }
}
