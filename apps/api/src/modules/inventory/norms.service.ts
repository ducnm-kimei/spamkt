// S8-07c: permission -> plan -> parse -> service -> optimistic replace. Audit shares the write tx.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import { type Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as repo from './norms.repository.js';

type Actor = access.Actor;
const C = shared.INVENTORY_ERROR_CODES;
const conflict = () => new AppException(409, C.VERSION_CONFLICT);
const fail = (
  code: 'NORM_INVALID' | 'NORM_DUPLICATE_PRODUCT' | 'NORM_TOO_MANY_LINES' | 'PRODUCT_ARCHIVED',
) => new AppException(422, C[code]);
const serviceQuery = z.object({
  q: z.string().trim().max(120).optional(),
  cursor: z.uuid().optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(50))
    .default(50),
});

function parsedPut(raw: unknown): z.output<typeof shared.normSetPutSchema> {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'lines' in raw &&
    Array.isArray(raw.lines) &&
    raw.lines.length > shared.NORM_LINES_MAX
  )
    throw fail('NORM_TOO_MANY_LINES');
  const result = shared.normSetPutSchema.safeParse(raw);
  if (result.success) return result.data;
  if (result.error.issues.some((issue) => issue.message === 'duplicate product'))
    throw fail('NORM_DUPLICATE_PRODUCT');
  throw access.badRequest();
}

@Injectable()
export class NormsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private run<T>(actor: Actor, write: boolean, fn: (tx: Tx) => Promise<T>) {
    return access.inventoryTx(actor, async (tx, permissions) => {
      if (write) access.requireManageAll(permissions);
      else access.requireReader(permissions);
      await requireInventoryEnabled(tx);
      return fn(tx);
    });
  }

  list(actor: Actor, raw: unknown) {
    return this.run(actor, false, async (tx) => {
      const query = serviceQuery.safeParse(raw);
      if (!query.success) throw access.badRequest();
      return repo.listServices(tx, query.data);
    });
  }

  get(actor: Actor, rawServiceId: string) {
    return this.run(actor, false, async (tx) => {
      const serviceId = await repo.findService(tx, rawServiceId);
      if (serviceId === undefined) throw scopedNotFound();
      return shared.normSetSchema.parse(await repo.readNormSet(tx, serviceId));
    });
  }

  put(actor: Actor, rawServiceId: string, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx) => {
      const body = parsedPut(raw);
      const serviceId = await repo.findService(tx, rawServiceId);
      if (serviceId === undefined) throw scopedNotFound();

      const current = await repo.lockNormSet(tx, serviceId);
      if (
        current === undefined
          ? body.expectedVersion !== 0
          : body.expectedVersion !== current.version
      )
        throw conflict();

      const productIds = body.lines.map((line) => line.productId);
      const products = await repo.lockProducts(tx, productIds);
      if (
        products.length !== productIds.length ||
        products.some((product) => product.kind === 'retail')
      )
        throw fail('NORM_INVALID');
      if (products.some((product) => product.status === 'archived')) throw fail('PRODUCT_ARCHIVED');

      const unchanged =
        current === undefined
          ? body.lines.length === 0
          : await repo.sameNormLines(tx, serviceId, body.lines);
      if (unchanged) return shared.normSetSchema.parse(await repo.readNormSet(tx, serviceId));

      const version = await repo.writeNormSet(
        tx,
        serviceId,
        actor.userId,
        current?.version,
        body.lines,
      );
      if (version === undefined) throw conflict();
      await this.audit.record(tx, {
        action: 'inventory.norms_replaced',
        actor: { kind: 'user', id: actor.userId },
        objectId: serviceId,
        after: { serviceId, lineCount: body.lines.length },
        ...(context === undefined ? {} : { context }),
      });
      return shared.normSetSchema.parse(await repo.readNormSet(tx, serviceId));
    });
  }
}
