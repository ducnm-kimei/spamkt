// S3-13a; US-CUS-07; brainstorm §3; CLAUDE.md invariants 1, 2, 7. One withTenant transaction
// (spa_app, RLS): the customer in customer.view scope, then each visible source of the injected
// registry in turn, merged. Read only: nothing is written, recorded or logged.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { customers } from '../../../db/schema/index.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import {
  type CustomerAccess,
  customerAccessOf,
  customerScopeWhere,
  notMerged,
} from '../customer-scope.js';
import { customerLineage } from '../customer-merge.repository.js';
import { permissionsOf } from '../customer.service.js';
import {
  decodeTimelineCursor,
  encodeTimelineCursor,
  mergeTimeline,
  olderThan,
  selectSources,
  TIMELINE_SOURCES_TOKEN,
  type TimelineEntry,
  type TimelineSource,
} from './timeline-source.js';

type Actor = { tenantId: string; userId: string };
const uuid = z.uuid();
const rows = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);

/** The kept id (merged id followed one step) in customer.view scope, else the same 404. */
export async function findTimelineCustomer(tx: Tx, access: CustomerAccess, id: string) {
  if (!uuid.safeParse(id).success) throw scopedNotFound();
  // Routing only, never returned: a merged id outside the scope is the same 404.
  const hop = foundInScope(
    await rows<{ id: string; into: string | null }>(
      tx,
      sql`SELECT id::text AS "id", merged_into_id::text AS "into" FROM customers
        WHERE id = ${id}::uuid`,
    ),
  );
  const found = foundInScope(
    await rows<{ id: string }>(
      tx,
      sql`SELECT ${customers.id}::text AS "id" FROM customers WHERE ${customers.id} =
        ${hop.into ?? hop.id}::uuid AND ${notMerged} AND ${customerScopeWhere(access)}`,
    ),
  );
  return found.id;
}

@Injectable()
export class CustomerTimelineService {
  constructor(
    @Inject(TIMELINE_SOURCES_TOKEN) private readonly sources: readonly TimelineSource[],
  ) {}

  async timeline(
    actor: Actor,
    id: string,
    rawQuery: unknown,
  ): Promise<shared.CustomerTimelinePage> {
    const parsed = shared.customerTimelineQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) throw badRequest();
    const { cursor: raw, kinds, limit } = parsed.data;
    const cursor = raw === undefined ? undefined : decodeTimelineCursor(raw);
    if (raw !== undefined && cursor === undefined) throw badRequest();
    const page = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const customer = customerAccessOf(effective, actor.userId);
      const keptId = await findTimelineCustomer(tx, customer, id);
      const lineage = customerLineage(sql`${keptId}::uuid`);
      const lists: TimelineEntry[][] = [];
      // One transaction, one connection: the sources run one after the other.
      for (const source of selectSources(this.sources, effective, kinds)) {
        const entries = await source.fetch({
          tx,
          userId: actor.userId,
          effective,
          customer,
          keptId,
          lineage,
          limit: limit + 1,
          cursorAt: cursor?.at,
          olderThan: (at, idExpr) => olderThan(cursor, source.kind, at, idExpr),
        });
        if (entries.some((e) => e.kind !== source.kind || e.item.kind !== source.kind))
          throw new Error(`Timeline source ${source.kind} returned another kind`);
        lists.push(entries);
      }
      return mergeTimeline(lists, limit);
    });
    return shared.customerTimelinePageSchema.parse({
      items: page.entries.map((e) => e.item),
      nextCursor: page.next === null ? null : encodeTimelineCursor(page.next),
    });
  }
}
