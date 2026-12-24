// S20-04a: read-only order history of the signed-in customer (phase 2). One transaction; the
// customer is the session's, never a query value (a stray customerId is a strict-schema 400).
import { Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  customerOrderListQuerySchema,
  PORTAL_AUTH_ERROR_CODES,
  portalBalanceHistorySchema,
  portalOrderListQuerySchema,
  portalOrderListSchema,
  portalPaymentListSchema,
  portalTreatmentHistoryQuerySchema,
  portalTreatmentHistorySchema,
} from '@spamkt/shared';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { decodeBillingCursor } from '../../customer/billing/customer-billing-read.repository.js';
import {
  listOwnBalanceEntries,
  listOwnOrders,
  listOwnPayments,
  listOwnTreatmentHistory,
  ownBalanceView,
  ownTotalSpentVnd,
} from '../../customer/billing/customer-billing-portal.repository.js';
import { resolveSessionById } from '../auth/customer-session.repository.js';
import type { CustomerPrincipal } from '../auth/customer-session.guard.js';
import { requirePortalAvailable, requirePortalPhase2 } from '../portal-gate.js';

@Injectable()
export class CustomerMeBillingService {
  async orders(principal: CustomerPrincipal, rawQuery: unknown) {
    return withTenant(principal.tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      await requirePortalPhase2(tx);
      const session = await resolveSessionById(tx, principal.sessionId);
      if (!session || session.customerId !== principal.customerId)
        throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
      const parsed = portalOrderListQuerySchema.safeParse(rawQuery ?? {});
      if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const after =
        parsed.data.cursor === undefined ? undefined : decodeBillingCursor(parsed.data.cursor);
      if (parsed.data.cursor !== undefined && after === undefined)
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const query = { after, limit: parsed.data.limit, tab: parsed.data.tab };
      const page = await listOwnOrders(tx, principal.customerId, query);
      const totalSpentVnd = await ownTotalSpentVnd(tx, principal.customerId);
      const balance = await ownBalanceView(tx, principal.customerId);
      return portalOrderListSchema.parse({ ...page, totalSpentVnd, ...balance });
    });
  }

  async treatmentHistory(principal: CustomerPrincipal, rawQuery: unknown) {
    return withTenant(principal.tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      await requirePortalPhase2(tx);
      const session = await resolveSessionById(tx, principal.sessionId);
      if (!session || session.customerId !== principal.customerId)
        throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
      const parsed = portalTreatmentHistoryQuerySchema.safeParse(rawQuery ?? {});
      if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const after =
        parsed.data.cursor === undefined ? undefined : decodeBillingCursor(parsed.data.cursor);
      if (parsed.data.cursor !== undefined && after === undefined)
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const query = { after, limit: parsed.data.limit };
      const page = await listOwnTreatmentHistory(tx, principal.customerId, query);
      const totalSpentVnd = await ownTotalSpentVnd(tx, principal.customerId);
      const balance = await ownBalanceView(tx, principal.customerId);
      return portalTreatmentHistorySchema.parse({ ...page, totalSpentVnd, ...balance });
    });
  }

  async payments(principal: CustomerPrincipal, rawQuery: unknown) {
    return withTenant(principal.tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      await requirePortalPhase2(tx);
      const session = await resolveSessionById(tx, principal.sessionId);
      if (!session || session.customerId !== principal.customerId)
        throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
      const parsed = customerOrderListQuerySchema.safeParse(rawQuery ?? {});
      if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const after =
        parsed.data.cursor === undefined ? undefined : decodeBillingCursor(parsed.data.cursor);
      if (parsed.data.cursor !== undefined && after === undefined)
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const query = { after, limit: parsed.data.limit };
      const page = await listOwnPayments(tx, principal.customerId, query);
      return portalPaymentListSchema.parse(page);
    });
  }

  async balanceHistory(principal: CustomerPrincipal, rawQuery: unknown) {
    return withTenant(principal.tenantId, async (tx) => {
      await requirePortalAvailable(tx);
      await requirePortalPhase2(tx);
      const session = await resolveSessionById(tx, principal.sessionId);
      if (!session || session.customerId !== principal.customerId)
        throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
      const parsed = customerOrderListQuerySchema.safeParse(rawQuery ?? {});
      if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const after =
        parsed.data.cursor === undefined ? undefined : decodeBillingCursor(parsed.data.cursor);
      if (parsed.data.cursor !== undefined && after === undefined)
        throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      const query = { after, limit: parsed.data.limit };
      const page = await listOwnBalanceEntries(tx, principal.customerId, query);
      return portalBalanceHistorySchema.parse(page);
    });
  }
}
