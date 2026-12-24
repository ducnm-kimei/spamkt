// S13-05a: customer portal package API. The customer is always the one in the session (gate), never
// a path or body value; a package of anyone else is the same 404 as an unknown id. Read-only: no
// consent, no audit (no clinical data). Results pass the strict shared schemas (leak guard).
import { Injectable } from '@nestjs/common';
import {
  PORTAL_AUTH_ERROR_CODES,
  portalPackageDetailSchema,
  portalPackageListQuerySchema,
  portalPackageListSchema,
  portalPackageSessionListSchema,
} from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { resolveSessionById } from '../auth/customer-session.repository.js';
import type { CustomerPrincipal } from '../auth/customer-session.guard.js';
import { requirePortalAvailable } from '../portal-gate.js';
import { findSettings } from '../portal-settings.repository.js';
import {
  getPackage,
  listPackages,
  listSessions,
  packageSummary,
  upcomingFor,
} from './portal-packages.repository.js';

const parseQuery = (raw: unknown) => {
  const result = portalPackageListQuerySchema.safeParse(raw ?? {});
  if (!result.success) throw new AppException(422, 'BAD_REQUEST');
  return result.data;
};

@Injectable()
export class PortalPackagesService {
  /** Portal available and the guard's session still live for the same customer, in this tx. */
  private async gate(tx: Tx, p: CustomerPrincipal): Promise<void> {
    await requirePortalAvailable(tx);
    const session = await resolveSessionById(tx, p.sessionId);
    if (!session || session.customerId !== p.customerId)
      throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
  }

  async list(p: CustomerPrincipal, rawQuery: unknown) {
    const query = parseQuery(rawQuery);
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      const [summary, page] = await Promise.all([
        packageSummary(tx, p.customerId),
        listPackages(tx, p.customerId, query),
      ]);
      return portalPackageListSchema.parse({ summary, ...page });
    });
  }

  async get(p: CustomerPrincipal, id: string) {
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      const found = await getPackage(tx, p.customerId, id);
      if (!found) throw scopedNotFound();
      const open = found.displayStatus === 'active' || found.displayStatus === 'near_empty';
      const upcoming = open ? await upcomingFor(tx, p.customerId, found.id) : [];
      const reminderText = (await findSettings(tx, false))?.visitReminderText ?? null;
      return portalPackageDetailSchema.parse({ ...found, upcoming, reminderText });
    });
  }

  async sessions(p: CustomerPrincipal, id: string, rawQuery: unknown) {
    const query = parseQuery(rawQuery);
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      const found = await getPackage(tx, p.customerId, id);
      if (!found) throw scopedNotFound();
      return portalPackageSessionListSchema.parse(await listSessions(tx, found.id, query));
    });
  }
}
