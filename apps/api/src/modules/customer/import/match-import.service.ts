// Match import (customer-import-match-spec.md §7-§8; Q-66; CLAUDE.md invariants 1, 2, 7, 8): upload and
// preview, creator-only status, confirmation, and the matched / unmatched lists on screen and as
// .xlsx. Nothing is written to customers here (match-import.job.ts). Names, phones and codes of the
// file are read back from the stored file for each answer, never stored in a row or logged.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { enqueue } from '../../../platform/queue/index.js';
import { ImportStorage } from '../../../platform/storage/import-storage.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import type { XlsxRow } from '../../../platform/xlsx/read.js';
import type { AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { permissionsOf, scopeIn } from '../customer.service.js';
import { phoneBlindIndex } from '../customer-write.service.js';
import { lockGlobalId } from '../customer-global-id.js';
import { lockProfilePhone } from '../zalo-profile-link.js';
import { createListed, mergeListed } from './import-lookup.job.js';
import {
  lockRow,
  lockSegmentImport,
  lookUpRow,
  matchIsOver,
  reviewRows,
} from './import-lookup.repository.js';
import { countPreviewsToday, localToday } from './import.repository.js';
import { cellText } from './import-rows.js';
import {
  confirmRun,
  fileInvalid,
  IMPORT_PREVIEWS_PER_DAY,
  limitReached,
  notFound,
  xlsxDetail,
} from './import.service.js';
import { workbook } from './import-template.js';
import { decide, phoneIndexes, readMatchFile } from './match-evidence.js';
import { FIELD_LABELS, KIND_LABELS, REASON_LABELS, WARNING_LABELS } from './match-labels.js';
import * as repo from './match-import.repository.js';
import { parseMatchRow } from './match-rules.js';

type Actor = { tenantId: string; userId: string };
const rowChanged = () =>
  new AppException(409, shared.CUSTOMER_IMPORT_ERROR_CODES.IMPORT_ROW_CHANGED);
const fileGone = () => new AppException(409, shared.CUSTOMER_IMPORT_ERROR_CODES.IMPORT_EXPIRED);

/** customer.import is usable only at `all` (ADR 0003 M6). */
async function importerPermissions(tx: Tx, actor: Actor) {
  const effective = await permissionsOf(tx, actor.userId);
  if (!scopeIn(effective, 'customer.import')?.all) throw new AppException(403, PERMISSION_DENIED);
  return {
    seesCustomers: scopeIn(effective, 'customer.view')?.all === true,
    fullPhone: scopeIn(effective, 'customer.phone.full')?.all === true,
  };
}
const textOf = (row: XlsxRow | undefined, column: number) =>
  row === undefined ? '' : cellText(row, column).trim();
const maskedText = (text: string) => (text === '' ? null : shared.maskPhonesInText(text));

/** Rows a person may decide. */
const isOpen = (reason: shared.CustomerMatchReason | null) =>
  reason === 'needs_review' || reason === 'name_mismatch';

@Injectable()
export class MatchImportService {
  constructor(
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(ImportStorage) private readonly storage: ImportStorage,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  async preview(actor: Actor, bytes: Uint8Array): Promise<shared.CustomerMatchImport> {
    const { tenantId, userId } = actor;
    const today = await withTenant(tenantId, async (tx) => {
      await importerPermissions(tx, actor);
      if ((await countPreviewsToday(tx)) >= IMPORT_PREVIEWS_PER_DAY) throw limitReached();
      return localToday(tx);
    });
    const rows = (await this.parse(bytes)).map((row) => parseMatchRow(row, today));

    const id = uuidv7();
    const fileKey = this.storage.importKey(tenantId, id);
    await this.storage.putObject(tenantId, fileKey, bytes);
    try {
      return await withTenant(tenantId, async (tx) => {
        if ((await countPreviewsToday(tx)) >= IMPORT_PREVIEWS_PER_DAY) throw limitReached();
        const { results } = await decide(
          tx,
          rows,
          await phoneIndexes(this.crypto, tx, tenantId, rows),
        );
        await repo.insertMatchPreview(
          tx,
          { id, createdBy: userId, fileKey, fileBytes: bytes.byteLength },
          results,
          new Map(rows.map((row) => [row.row, row.warning])),
        );
        await enqueue(
          tx,
          { tenantId, type: 'customer.file_purge', version: 1, data: { kind: 'import', id } },
          undefined,
          { jobId: uuidv5(`${id}/purge`, uuidv5.URL) },
        );
        return this.statusIn(tx, actor, id);
      });
    } catch (error) {
      // Best effort: the purge job was never committed, so nothing else would remove the file.
      await this.storage.deleteObject(tenantId, fileKey).catch(() => undefined);
      throw error;
    }
  }

  async status(actor: Actor, id: string): Promise<shared.CustomerMatchImport> {
    return withTenant(actor.tenantId, async (tx) => {
      await importerPermissions(tx, actor);
      return this.statusIn(tx, actor, id);
    });
  }

  async confirm(actor: Actor, id: string): Promise<shared.CustomerMatchImport> {
    await confirmRun(actor, id, 'match');
    return this.status(actor, id);
  }

  async rows(actor: Actor, id: string, rawQuery: unknown): Promise<shared.CustomerMatchRows> {
    const query = shared.customerMatchRowsQuerySchema.safeParse(rawQuery);
    if (!query.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const size = shared.CUSTOMER_MATCH_PAGE_SIZE;
    const { file, permissions, listed, reviews } = await withTenant(actor.tenantId, async (tx) => {
      const permissions = await importerPermissions(tx, actor);
      const file = await repo.matchFileOf(tx, id, actor.userId);
      if (file === undefined) throw notFound();
      const listed = await repo.listRows(tx, id, { ...query.data, limit: size + 1 });
      const open = listed.filter((r) => isOpen(r.reason)).map((r) => r.row);
      return { file, permissions, listed, reviews: await reviewRows(tx, id, open) };
    });
    const cells = file.fileAvailable ? await this.cellsOf(actor, file.fileKey) : undefined;
    const page = listed.slice(0, size);
    return shared.customerMatchRowsSchema.parse({
      items: page.map((r): shared.CustomerMatchRow => {
        const row = cells?.get(r.row);
        const phone = row === undefined ? null : parseMatchRow(row, '9999-12-31').phone;
        return {
          row: r.row,
          outcome: r.outcome,
          matchedBy: r.matchedBy,
          reason: r.reason,
          code: maskedText(textOf(row, 0)),
          name: maskedText(textOf(row, 1)),
          phoneMasked: phone === null ? null : shared.maskPhone(phone),
          customer:
            r.customerId === null
              ? null
              : { id: r.customerId, name: this.customerName(r, permissions) },
          zaloName: maskedText(reviews.get(r.row)?.zaloName ?? ''),
          candidates: (reviews.get(r.row)?.candidates ?? []).map((c) => {
            const shown = (text: string | null) =>
              !permissions.seesCustomers || text === null
                ? null
                : permissions.fullPhone
                  ? text
                  : shared.maskPhonesInText(text);
            return {
              id: c.id,
              alias: shown(c.alias),
              fullName: shown(c.fullName),
              zaloName: shown(c.zaloName),
              code: shown(c.code),
            };
          }),
          filled: r.filled,
          kept: r.kept,
          warning: r.warning,
        };
      }),
      nextCursor: listed.length > size ? page.at(-1)!.row : null,
    });
  }

  /** Staff settle a needs_review row: this customer, or a new one (segment-import-spec.md §3). A
   * name_mismatch row: the suggested customer, or someone else, whose phone is then looked up first (a
   * customer made without that could duplicate one who is only known by their Zalo). */
  async decideRow(
    actor: Actor,
    id: string,
    rowNumber: number,
    raw: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerMatchImport> {
    const body = shared.matchRowDecisionSchema.safeParse(raw);
    if (!body.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { tenantId, userId } = actor;
    const { file, today } = await withTenant(tenantId, async (tx) => {
      await importerPermissions(tx, actor);
      const file = await repo.matchFileOf(tx, id, userId);
      if (file === undefined) throw notFound();
      return { file, today: await localToday(tx) };
    });
    if (!file.fileAvailable) throw fileGone();
    const cells = (await this.cellsOf(actor, file.fileKey))?.get(rowNumber);
    if (cells === undefined) throw fileGone();
    const row = parseMatchRow(cells, today);
    return withTenant(tenantId, async (tx) => {
      await importerPermissions(tx, actor);
      const [accountId] = await lockSegmentImport(tx, id, userId);
      if (accountId === undefined) throw notFound();
      const mismatch = (await matchIsOver(tx, id))
        ? await lockRow(tx, id, rowNumber, 'name_mismatch')
        : undefined;
      const open = mismatch ?? (await lockRow(tx, id, rowNumber, 'needs_review'));
      if (open === undefined) throw rowChanged();
      const { action } = body.data;
      if (action === 'lookup') {
        if (mismatch === undefined || row.phone === null) throw rowChanged();
        if (!(await lookUpRow(tx, tenantId, id, rowNumber))) throw rowChanged();
        await this.audit.record(tx, {
          action: 'customer.import_row_decided',
          actor: { kind: 'user', id: userId },
          objectId: id,
          after: { decision: action },
          ...(context === undefined ? {} : { context }),
        });
        return this.statusIn(tx, actor, id);
      }
      if (mismatch !== undefined && action === 'create' && row.phone !== null) throw rowChanged();
      const review = (await reviewRows(tx, id, [rowNumber])).get(rowNumber);
      const found =
        open.uid === null
          ? null
          : { uid: open.uid, globalId: open.globalId, name: review?.zaloName ?? null };
      if (found?.globalId != null) await lockGlobalId(tx, found.globalId);
      const bidx =
        row.phone === null
          ? undefined
          : await phoneBlindIndex(this.crypto, tx, tenantId, row.phone);
      if (bidx !== undefined) await lockProfilePhone(tx, bidx);
      const input = { importId: id, row, accountId, userId, bidx };
      let customerId: string;
      if (body.data.action === 'create') customerId = await createListed(tx, input, found, 'staff');
      else {
        customerId = body.data.customerId;
        if (review?.candidates.some((c) => c.id === customerId) !== true) throw rowChanged();
        if (!(await mergeListed(tx, input, { customerId, by: 'staff' }, found))) throw rowChanged();
      }
      await this.audit.record(tx, {
        action: 'customer.import_row_decided',
        actor: { kind: 'user', id: userId },
        objectId: id,
        after: { decision: body.data.action, customerId },
        ...(context === undefined ? {} : { context }),
      });
      return this.statusIn(tx, actor, id);
    });
  }

  /** The whole list as a workbook of text cells; audited. */
  async download(
    actor: Actor,
    id: string,
    rawOutcome: unknown,
    context?: AuditContext,
  ): Promise<{ bytes: Uint8Array; outcome: shared.CustomerMatchOutcome }> {
    const parsed = shared.customerMatchRowsQuerySchema.safeParse({ outcome: rawOutcome });
    if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const { outcome } = parsed.data;
    const { fileKey, permissions, listed } = await withTenant(actor.tenantId, async (tx) => {
      const permissions = await importerPermissions(tx, actor);
      const file = await repo.matchFileOf(tx, id, actor.userId);
      if (file === undefined) throw notFound();
      if (!file.fileAvailable) throw fileGone();
      const listed = await repo.listRows(tx, id, { outcome });
      await this.audit.record(tx, {
        action: 'customer.import_downloaded',
        actor: { kind: 'user', id: actor.userId },
        objectId: id,
        after: { outcome, rowCount: listed.length },
        ...(context === undefined ? {} : { context }),
      });
      return { fileKey: file.fileKey, permissions, listed };
    });
    const cells = await this.cellsOf(actor, fileKey);
    if (cells === undefined) throw fileGone();
    const visible = (text: string) =>
      permissions.fullPhone ? text : shared.maskPhonesInText(text);

    // Unmatched: exactly what the user uploaded, so the file can be corrected and uploaded again.
    const bytes =
      outcome === 'unmatched'
        ? await workbook(
            [...shared.CUSTOMER_MATCH_HEADERS, shared.CUSTOMER_MATCH_REASON_HEADER],
            listed.map((r) => [
              ...shared.CUSTOMER_MATCH_HEADERS.map((_, column) => textOf(cells.get(r.row), column)),
              r.reason === null ? '' : REASON_LABELS[r.reason],
            ]),
          )
        : await workbook(
            [
              'Dòng trong file',
              'Mã KH',
              'Họ tên',
              'SĐT',
              'Khách trên hệ thống',
              'Ghép theo',
              'Đã điền',
              'Giữ nguyên trên hệ thống',
              'Lưu ý',
            ],
            listed.map((r) => {
              const row = cells.get(r.row);
              const phone = row === undefined ? null : parseMatchRow(row, '9999-12-31').phone;
              return [
                String(r.row),
                visible(textOf(row, 0)),
                visible(textOf(row, 1)),
                phone === null
                  ? ''
                  : permissions.fullPhone
                    ? phone.replace(/^\+84/u, '0')
                    : shared.maskPhone(phone),
                this.customerName(r, permissions) ?? '',
                r.matchedBy === null ? '' : KIND_LABELS[r.matchedBy],
                r.filled.map((field) => FIELD_LABELS[field]).join(', '),
                r.kept.map((field) => FIELD_LABELS[field]).join(', '),
                r.warning === null ? '' : WARNING_LABELS[r.warning],
              ];
            }),
          );
    return { bytes, outcome };
  }

  private customerName(
    row: repo.StoredMatchRow,
    permissions: { seesCustomers: boolean; fullPhone: boolean },
  ): string | null {
    if (!permissions.seesCustomers || row.customerName === null) return null;
    return permissions.fullPhone ? row.customerName : shared.maskPhonesInText(row.customerName);
  }

  private async statusIn(tx: Tx, actor: Actor, id: string) {
    const row = await repo.matchStatusOf(tx, id, actor.userId);
    if (row === undefined) throw notFound();
    return shared.customerMatchImportSchema.parse(row);
  }

  private async parse(bytes: Uint8Array): Promise<XlsxRow[]> {
    try {
      return await readMatchFile(bytes);
    } catch (error) {
      if (error instanceof XlsxError) throw fileInvalid(xlsxDetail(error));
      throw error;
    }
  }

  /** The stored file by sheet row; undefined once it is deleted. */
  private async cellsOf(actor: Actor, key: string): Promise<Map<number, XlsxRow> | undefined> {
    const bytes = await this.storage.getObject(actor.tenantId, key);
    if (bytes === undefined) return undefined;
    return new Map((await this.parse(bytes)).map((row) => [row.rowNumber, row]));
  }
}
