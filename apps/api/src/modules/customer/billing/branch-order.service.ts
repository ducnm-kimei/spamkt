// S25-05a: recent orders of one branch for the "Bán lẻ" screen. Same order of checks as
// CustomerOrderService.list: permissions and customer scope (403) before the query (400). Read
// only: no audit, no contact number (the customer name is masked in the repository). Nothing logged.
import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { customerAccessOf } from '../customer-scope.js';
import { permissionsOf } from '../customer.service.js';
import { decodeBillingCursor, listBranchOrders } from './customer-billing-read.repository.js';
import { present } from './customer-order.service.js';

type Actor = { tenantId: string; userId: string };
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);

@Injectable()
export class BranchOrderService {
  async list(actor: Actor, rawQuery: unknown): Promise<shared.BranchOrderList> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      const parsed = shared.branchOrderListQuerySchema.safeParse(rawQuery);
      if (!parsed.success) throw badRequest();
      const { cursor, ...filters } = parsed.data;
      const after = cursor === undefined ? undefined : decodeBillingCursor(cursor);
      if (cursor !== undefined && after === undefined) throw badRequest();
      const page = await listBranchOrders(tx, access, { ...filters, after });
      return shared.branchOrderListSchema.parse({
        items: page.items.map((order) => ({
          ...present(order),
          customerId: order.customerId,
          customerName: order.customerName,
        })),
        nextCursor: page.nextCursor,
      });
    });
  }
}
