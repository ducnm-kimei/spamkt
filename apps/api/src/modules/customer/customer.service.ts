// S3-10a: permissions and search index read in the same tenant transaction as the page.
// S3-10b: the profile (phones always masked) and the audited full phone reveal; nothing logged.
// S3-10d: detailIn/maskedDetail shared with the profile writes (customer-write.service.ts).
import { Inject, Injectable, Optional } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { branches, customerExports, users } from '../../db/schema/index.js';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { Sensitive } from '../../platform/crypto/sensitive.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { enqueue } from '../../platform/queue/index.js';
import { ExportStorage } from '../../platform/storage/export-storage.js';
import type { MediaStorage } from '../../platform/storage/media-storage.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { signAvatars } from '../channel/avatar-view.js';
import { nameOf } from '../chat/content-mask.js';
import type { ConversationAccess } from '../chat/conversation-scope.js';
import { decodeInboxCursor, encodeInboxCursor } from '../chat/inbox-cursor.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { scopedNotFound, scopePredicate, verifiedScope } from '../rbac/scope-sql.js';
import {
  countCustomerExportRows,
  currentCustomerExportAccess,
  loadCustomerExport,
  type CustomerExportRecord,
} from './customer-export.repository.js';
import { customerAccessOf } from './customer-scope.js';
import {
  findCustomerAvatarKeys,
  findCustomerDetail,
  findPhonesForReveal,
  listCustomers,
  lookupCustomers,
  type CustomerSearch,
} from './customer-read.repository.js';

type Actor = { tenantId: string; userId: string };
export const CUSTOMER_MEDIA_STORAGE = Symbol('CUSTOMER_MEDIA_STORAGE');
const exportLimit = () => new AppException(409, shared.API_ERROR_CODES.EXPORT_LIMIT);
const exportStatus = (row: CustomerExportRecord): shared.CustomerExportStatus =>
  shared.customerExportStatusSchema.parse({
    id: row.id,
    status: row.status,
    format: row.format,
    rowCount: row.rowCount,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    fileExpiresAt: row.fileExpiresAt?.toISOString() ?? null,
    failureCode: row.failureCode,
  });

async function exportAccess(tx: Tx, actor: Actor) {
  const access = await currentCustomerExportAccess(tx, { createdBy: actor.userId });
  if (!access.active || access.view === undefined || access.export === undefined)
    throw new AppException(403, PERMISSION_DENIED);
  return { userId: actor.userId, view: access.view, export: access.export };
}
export const scopeIn = (effective: shared.EffectivePermissions, key: shared.Permission) => {
  const found = shared.scopeOf(effective, key);
  return found === undefined ? undefined : verifiedScope(found);
};
export async function permissionsOf(tx: Tx, userId: string) {
  const loaded = await loadEffectivePermissions(tx, userId);
  if (loaded === undefined)
    throw new AppException(401, shared.AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return loaded.effective;
}

/** The raw profile of `id` in the caller's transaction (S3-10d: also after a write). */
export function detailIn(
  tx: Tx,
  effective: shared.EffectivePermissions,
  userId: string,
  id: string,
) {
  const access = customerAccessOf(effective, userId);
  // Not conversationAccessOf: without chat permissions the profile still answers, with [].
  const [view, queue] = [scopeIn(effective, 'chat.view'), scopeIn(effective, 'chat.queue')];
  const chat: ConversationAccess | undefined = (view ?? queue) && { userId, view, queue };
  return findCustomerDetail(tx, access, id, scopeIn(effective, 'customer.edit'), chat);
}

/** The profile as answered: profile text is always masked, full numbers come only from the
 * audited reveal route. `avatarUrl` is signed by GET detail only; the write routes answer null
 * by design (S26-02c). */
export function maskedDetail(
  row: Awaited<ReturnType<typeof findCustomerDetail>>,
  avatarUrl: string | null = null,
): shared.CustomerDetail {
  const { phoneFull, phone, mergedFromId, customFields, ...rest } = row;
  void phoneFull; // consumed only by the reveal route
  const text = (value: string | null) => nameOf(value, false);
  const at = (value: string) => new Date(value).toISOString();
  return shared.customerDetailSchema.parse({
    ...rest,
    mergedFromId,
    fullName: text(row.fullName),
    displayName: text(row.displayName),
    nickname: text(row.nickname),
    phone: phone === null ? null : shared.maskPhone(phone),
    avatarUrl,
    address: text(row.address),
    createdAt: at(row.createdAt),
    updatedAt: at(row.updatedAt),
    optedOutAt: row.optedOutAt === null ? null : at(row.optedOutAt),
    customFields: Object.fromEntries(
      Object.entries(customFields).map(([k, v]) => [k, typeof v === 'string' ? text(v) : v]),
    ),
    identities: row.identities.map(({ kind, id, value, ...zalo }) =>
      kind === 'phone'
        ? { kind, id, phone: shared.maskPhone(value ?? '') }
        : {
            kind,
            id,
            ...zalo,
            channelAccountName: text(zalo.channelAccountName),
            zaloName: text(zalo.zaloName),
          },
    ),
    conversations: row.conversations.map((c) => ({ ...c, lastMessageAt: at(c.lastMessageAt) })),
  });
}

@Injectable()
export class CustomerService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(ExportStorage) private readonly exportStorage: ExportStorage,
    @Optional()
    @Inject(CUSTOMER_MEDIA_STORAGE)
    private readonly media: Pick<MediaStorage, 'createReadUrl'> | null = null,
  ) {}

  async createExport(
    actor: Actor,
    branchFilter: readonly string[] | undefined,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerExportStatus> {
    const parsed = shared.customerExportRequestSchema.safeParse(rawBody);
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    return withTenant(actor.tenantId, async (tx) => {
      // Only the creator row is locked: users precedes export rows; no RBAC writes/locks here.
      // NO KEY UPDATE serializes quotas without blocking foreign-key KEY SHARE readers.
      await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, actor.userId))
        .for('no key update');
      const scopes = await exportAccess(tx, actor);
      if (!this.exportStorage.available)
        throw new AppException(503, 'STORAGE_UNAVAILABLE', undefined, { quiet: true });
      const domain = await tx
        .select({ id: branches.id })
        .from(branches)
        .where(
          and(
            eq(branches.status, 'active'),
            scopePredicate(
              { branchId: branches.id },
              { userId: actor.userId, scope: scopes.view, branchFilter },
            ),
            scopePredicate(
              { branchId: branches.id },
              { userId: actor.userId, scope: scopes.export, branchFilter },
            ),
            parsed.data.branchIds === undefined
              ? undefined
              : inArray(branches.id, parsed.data.branchIds),
          ),
        )
        .orderBy(asc(branches.id))
        .limit(201);
      if (domain.length === 0) throw scopedNotFound();
      if (domain.length > 200) throw exportLimit();
      const branchIds = domain.map(({ id }) => id);
      const { rows: quota } = await tx.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM customer_exports
        WHERE created_by=${actor.userId}::uuid
          AND (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`);
      if (quota[0]!.count >= 5) throw exportLimit();
      // Keep PostgreSQL microseconds intact for both the count cutoff and immutable snapshot.
      const { rows: requestTime } = await tx.execute<{ createdAt: string }>(
        sql`SELECT now()::text AS "createdAt"`,
      );
      const createdAt = sql`${requestTime[0]!.createdAt}::timestamptz`;
      const snapshot = { id: uuidv7(), tenantId: actor.tenantId, filter: parsed.data, branchIds };
      const rowCount = await countCustomerExportRows(tx, snapshot, scopes, createdAt);
      if (rowCount > 20_000) throw exportLimit();
      const [row] = await tx
        .insert(customerExports)
        .values({
          ...snapshot,
          createdBy: actor.userId,
          status: 'pending',
          format: 'xlsx',
          fullPhone: false,
          rowCount,
          createdAt,
        })
        .returning();
      await this.audit.record(tx, {
        action: 'customer.exported',
        actor: { kind: 'user', id: actor.userId },
        objectId: row!.id,
        after: {
          format: 'xlsx',
          rowCount,
          branchIds,
          fields: [...shared.CUSTOMER_EXPORT_FIELDS],
          fullPhone: false,
        },
        ...(context === undefined ? {} : { context }),
      });
      await enqueue(
        tx,
        {
          tenantId: actor.tenantId,
          type: 'customer.export',
          version: 1,
          data: { exportId: row!.id },
        },
        undefined,
        { jobId: row!.id },
      );
      return exportStatus(row!);
    });
  }

  async exportStatus(actor: Actor, id: string): Promise<shared.CustomerExportStatus> {
    return withTenant(actor.tenantId, async (tx) => {
      await exportAccess(tx, actor);
      return exportStatus(await loadCustomerExport(tx, id.toLowerCase(), actor.userId));
    });
  }

  async downloadExport(actor: Actor, id: string): Promise<shared.CustomerExportDownload> {
    return withTenant(actor.tenantId, async (tx) => {
      await exportAccess(tx, actor);
      const row = await loadCustomerExport(tx, id.toLowerCase(), actor.userId);
      const { rows } = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp() AS now`);
      const now = new Date(rows[0]!.now);
      const seconds = Math.min(
        300,
        Math.floor(((row.fileExpiresAt?.getTime() ?? 0) - now.getTime()) / 1000),
      );
      if (
        row.status !== 'ready' ||
        row.fileDeletedAt !== null ||
        row.fileKey === null ||
        seconds < 1
      )
        throw scopedNotFound();
      const url = await this.exportStorage.createReadUrl(actor.tenantId, row.fileKey, seconds);
      return shared.customerExportDownloadSchema.parse({
        url,
        expiresAt: new Date(now.getTime() + seconds * 1000).toISOString(),
      });
    });
  }

  async list(
    actor: Actor,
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
      const access = customerAccessOf(
        await permissionsOf(tx, actor.userId),
        actor.userId,
        branchFilter,
      );
      let search: CustomerSearch = { kind: 'none' };
      if (q !== undefined) {
        if (/\p{Nd}/u.test(q)) {
          const e164 = shared.normalizePhone(q);
          if (e164 === undefined)
            // Not a full phone (a code such as KH3682): only the alias, which holds no phone.
            search = { kind: 'alias', q };
          else {
            const hex = await this.crypto.blindIndex(
              tx,
              actor.tenantId,
              new Sensitive(e164),
              'phone',
            );
            search = { kind: 'phone', bidx: hex === null ? null : Buffer.from(hex, 'hex') };
          }
        } else search = { kind: 'name', q };
      }
      const listed = await listCustomers(tx, access, parsed.data, search, after, limit);
      // One statement per page for every avatar key; signed after the transaction.
      const ids = listed.rows.map((r) => r.id);
      return { ...listed, avatarKeys: await findCustomerAvatarKeys(tx, ids) };
    });
    const urls = await signAvatars(
      this.media,
      actor.tenantId,
      page.rows.map((r) => page.avatarKeys.get(r.id) ?? null),
    );
    return shared.customerListSchema.parse({
      items: page.rows.map((r, i) => {
        const who = shared.customerListName(r, (s) =>
          r.phoneFull ? s : shared.maskPhonesInText(s),
        );
        return {
          id: r.id,
          name: who.label,
          avatarName: who.baseName,
          phone: r.phone === null ? null : shared.maskPhone(r.phone),
          avatarUrl: urls[i] ?? null,
          tags: r.tags,
          source: r.source,
          tier: r.tier,
          stage: r.stage,
          createdAt: new Date(r.createdAt).toISOString(),
          saleAssignees: r.saleAssignees,
        };
      }),
      nextCursor: page.nextCursor,
    });
  }

  async detail(actor: Actor, id: string): Promise<shared.CustomerDetail> {
    const { row, key } = await withTenant(actor.tenantId, async (tx) => {
      const found = await detailIn(tx, await permissionsOf(tx, actor.userId), actor.userId, id);
      // found.id is the kept customer after a merge; scope and 404 were enforced by detailIn.
      const avatarKey = (await findCustomerAvatarKeys(tx, [found.id])).get(found.id) ?? null;
      return { row: found, key: avatarKey };
    });
    const [avatarUrl] = await signAvatars(this.media, actor.tenantId, [key]);
    return maskedDetail(row, avatarUrl ?? null);
  }

  /** S18-07a: names and masked phones of up to 200 ids in customer.view, in request order. */
  async lookup(actor: Actor, rawBody: unknown): Promise<shared.CustomerLookup> {
    const parsed = shared.customerLookupBodySchema.safeParse(rawBody);
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { ids } = parsed.data;
    const rows = await withTenant(actor.tenantId, async (tx) =>
      lookupCustomers(
        tx,
        customerAccessOf(await permissionsOf(tx, actor.userId), actor.userId),
        ids,
      ),
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return shared.customerLookupSchema.parse({
      items: ids.flatMap((id) => {
        const r = byId.get(id);
        return r === undefined
          ? []
          : [
              {
                id,
                name: shared.customerListName(r, shared.maskPhonesInText).label,
                phone: r.phone === null ? null : shared.maskPhone(r.phone),
              },
            ];
      }),
    });
  }

  /** Full numbers for customer.phone.full within customer.view; one audit row (same transaction,
   * before anything is returned) per call that returns at least one number. */
  async revealPhone(
    actor: Actor,
    id: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPhoneReveal> {
    if (!shared.customerPhoneRevealBodySchema.safeParse(rawBody ?? {}).success)
      throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const phones = await withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      if (shared.scopeOf(effective, 'customer.phone.full') === undefined)
        throw new AppException(403, PERMISSION_DENIED);
      const access = customerAccessOf(effective, actor.userId);
      const found = await findPhonesForReveal(tx, access, id);
      if (found.length > 0)
        await this.audit.record(tx, {
          action: 'customer.phone_viewed',
          actor: { kind: 'user', id: actor.userId },
          objectId: id.toLowerCase(),
          ...(context === undefined ? {} : { context }),
        });
      return found;
    });
    return shared.customerPhoneRevealSchema.parse({ customerId: id.toLowerCase(), phones });
  }
}
