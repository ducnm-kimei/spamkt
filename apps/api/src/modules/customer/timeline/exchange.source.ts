// S33-06d: returned order lines and package session conversions (with their reversals) of every
// profile of the lineage. Customer visibility is the core's (customer.view); never the reason, the
// actor or the grant id. Names are always phone-masked.
import { ApiProperty } from '@nestjs/swagger';
import type { OrderReturnItem, PackageConversionItem } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { cutOf } from '../../chat/content-mask.js';
import { hasPortalPlan } from '../../portal/portal-gate.js';
import { itemAt, type TimelineSource } from './timeline-source.js';

const masked = (name: string) => cutOf(200)(name, false)!;

type ReturnRow = {
  id: string;
  at: string;
  itemName: string;
  quantity: number;
  valueVnd: string;
  handling: OrderReturnItem['handling'];
};

export const orderReturnSource: TimelineSource = {
  kind: 'order_return',
  visible: () => true,
  async fetch(ctx) {
    const { rows } = await ctx.tx.execute<ReturnRow>(sql`SELECT r.id::text AS "id",
        to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at",
        COALESCE(s.name, pr.name, '') AS "itemName", r.quantity AS "quantity",
        r.value_vnd::text AS "valueVnd", r.handling AS "handling"
      FROM customer_order_returns r
      JOIN customer_order_items i ON i.tenant_id = r.tenant_id AND i.id = r.order_item_id
      JOIN customer_orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
      LEFT JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
      LEFT JOIN products pr ON pr.tenant_id = i.tenant_id AND pr.id = i.product_id
      WHERE o.customer_id = ANY(${ctx.lineage})
        AND ${ctx.olderThan(sql`r.created_at`, sql`r.id::text`)}
      ORDER BY r.created_at DESC, r.id::text COLLATE "C" DESC
      LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'order_return' as const,
      id: r.id,
      item: {
        kind: 'order_return' as const,
        id: r.id,
        at: itemAt(r.at),
        itemName: masked(r.itemName),
        quantity: r.quantity,
        valueVnd: Number(r.valueVnd),
        handling: r.handling,
      },
    }));
  },
};

type ConversionRow = {
  id: string;
  at: string;
  kind: 'conversion' | 'conversion_reversal';
  serviceName: string;
  packageTitle: string;
  sessions: number;
  valueVnd: string;
};

export const packageConversionSource: TimelineSource = {
  kind: 'package_conversion',
  visible: () => true,
  async fetch(ctx) {
    // Same plan gate as the staff package reads, but only this source is empty: no 403 here.
    if (!(await hasPortalPlan(ctx.tx))) return [];
    // A reversal has no grant of its own: the value is that of the conversion it gives back.
    const { rows } = await ctx.tx.execute<ConversionRow>(sql`SELECT u.id::text AS "id",
        to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at",
        u.kind AS "kind", s.name AS "serviceName", k.title AS "packageTitle",
        u.sessions AS "sessions", COALESCE(g.amount_vnd, 0)::text AS "valueVnd"
      FROM customer_package_usages u
      JOIN customer_packages k ON k.tenant_id = u.tenant_id AND k.id = u.package_id
      JOIN customer_package_items pi
        ON pi.tenant_id = u.tenant_id AND pi.id = u.package_item_id
      JOIN services s ON s.tenant_id = pi.tenant_id AND s.id = pi.service_id
      LEFT JOIN customer_package_usages src
        ON src.tenant_id = u.tenant_id AND src.id = u.reverses_usage_id
      LEFT JOIN customer_payments g
        ON g.tenant_id = u.tenant_id AND g.id = COALESCE(u.grant_id, src.grant_id)
      WHERE k.customer_id = ANY(${ctx.lineage})
        AND u.kind IN ('conversion', 'conversion_reversal')
        AND ${ctx.olderThan(sql`u.created_at`, sql`u.id::text`)}
      ORDER BY u.created_at DESC, u.id::text COLLATE "C" DESC
      LIMIT ${ctx.limit}`);
    return rows.map((r) => ({
      at: r.at,
      kind: 'package_conversion' as const,
      id: r.id,
      item: {
        kind: 'package_conversion' as const,
        id: r.id,
        at: itemAt(r.at),
        action: r.kind === 'conversion' ? ('converted' as const) : ('reversed' as const),
        serviceName: masked(r.serviceName),
        packageTitle: masked(r.packageTitle),
        sessions: r.sessions,
        valueVnd: Number(r.valueVnd),
      },
    }));
  },
};

export class OrderReturnTimelineItemDto implements OrderReturnItem {
  @ApiProperty({ enum: ['order_return'] }) kind!: 'order_return';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ maxLength: 200, description: 'Phones always masked.' }) itemName!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) quantity!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) valueVnd!: number;
  @ApiProperty({ enum: ['restock', 'discard'], nullable: true, type: String })
  handling!: 'restock' | 'discard' | null;
}

export class PackageConversionTimelineItemDto implements PackageConversionItem {
  @ApiProperty({ enum: ['package_conversion'] }) kind!: 'package_conversion';
  @ApiProperty({ format: 'uuid', maxLength: 64 }) id!: string;
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ enum: ['converted', 'reversed'] }) action!: 'converted' | 'reversed';
  @ApiProperty({ maxLength: 200, description: 'Phones always masked.' }) serviceName!: string;
  @ApiProperty({ maxLength: 200, description: 'Phones always masked.' }) packageTitle!: string;
  @ApiProperty({ type: 'integer', minimum: 1 }) sessions!: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) valueVnd!: number;
}
