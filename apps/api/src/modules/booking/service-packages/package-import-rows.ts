// S13-08c: pure planner of the service package import (no I/O); preview and confirm both run it.
// Rows are text in the column order of SERVICE_PACKAGE_IMPORT_HEADERS, grouped by importKey(name):
// a group is applied whole or not at all (one coded row skips its package: `package_skipped`).
import {
  isWellFormedText,
  MAX_PAYMENT_VND,
  PACKAGE_SESSIONS_MAX,
  PACKAGE_VALID_DAYS_MAX,
  type PackageKind,
  SERVICE_PACKAGE_ITEMS_MAX,
  SERVICE_PACKAGE_MAX,
  type ServicePackageImportRowError,
} from '@spamkt/shared';
import type { XlsxRow } from '../../../platform/xlsx/read.js';
import { AMBIGUOUS_NAME, importKey } from '../../customer/import/import-rows.js';
export type PackageImportContext = {
  /** importKey(name) -> service id or AMBIGUOUS_NAME (ACTIVE services only). */
  services: ReadonlyMap<string, string>;
  /** Every package of the tenant (active and archived). */
  packages: ReadonlyArray<{
    id: string;
    key: string;
    status: string;
    version: number;
    kind: PackageKind;
    validDays: number | null;
  }>;
  activeCount: number;
};
export type PlannedPackage = {
  key: string;
  name: string;
  description: string | null;
  price: number | null;
  kind: PackageKind;
  validDays: number | null;
  items: Array<{ serviceId: string; sessionsIncluded: number | null }>;
  existingId?: string;
  version?: number;
};
export type PackageImportPlan = {
  entries: Array<{ row: number; code?: ServicePackageImportRowError }>;
  packages: PlannedPackage[];
  counts: { valid: number; duplicate: number; invalid: number };
};
const PRICE = /^(?:\d{1,12}|\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+)$/u;
const SESSIONS = /^\d{1,3}$/u;
const VALID_DAYS = /^\d{1,4}$/u;
const KINDS = new Map<string, PackageKind>([
  [importKey('Số buổi'), 'sessions'],
  [importKey('Thời gian'), 'time'],
]);
const textOf = (row: XlsxRow, column: number): string => {
  const cell = row.cells[column];
  return cell === undefined || cell.kind === 'empty' ? '' : cell.text.normalize('NFC').trim();
};
const textOk = (text: string, max: number) =>
  [...text].length <= max && isWellFormedText(text) && !text.includes('\u0000');

/** undefined: invalid; null: blank. */
function priceOf(text: string): number | null | undefined {
  if (text === '') return null;
  if (!PRICE.test(text)) return undefined;
  const value = Number(text.replaceAll(/[.,]/gu, ''));
  return Number.isSafeInteger(value) && value <= MAX_PAYMENT_VND ? value : undefined;
}

type Line = {
  row: number;
  code?: ServicePackageImportRowError;
  name: string;
  key: string;
  description: string | null;
  price: number | null;
  serviceId: string;
  /** Raw cell text: what it may hold depends on the kind of the whole package. */
  sessions: string;
  /** null: blank. */
  kind: PackageKind | null;
  validDays: number | null;
};

/** One data row: the first failing rule (name, description, price, service, kind, days) wins. */
function parseLine(row: XlsxRow, ctx: PackageImportContext): Line {
  const name = textOf(row, 0);
  const description = textOf(row, 1);
  const price = priceOf(textOf(row, 2));
  const serviceId = ctx.services.get(importKey(textOf(row, 3)));
  const line: Line = {
    row: row.rowNumber,
    name,
    key: importKey(name),
    description: description === '' ? null : description,
    price: price ?? null,
    serviceId: serviceId ?? '',
    sessions: textOf(row, 4),
    kind: null,
    validDays: null,
  };
  if (name === '' || !textOk(name, 120)) return { ...line, code: 'package_name_invalid' };
  // A malformed or NUL description could not be stored either: the same code.
  if (!textOk(description, 1000)) return { ...line, code: 'description_too_long' };
  if (price === undefined) return { ...line, code: 'price_invalid' };
  if (serviceId === undefined || serviceId === AMBIGUOUS_NAME)
    return { ...line, code: 'service_not_found' };
  const kindText = textOf(row, 5);
  const kind = kindText === '' ? null : KINDS.get(importKey(kindText));
  if (kind === undefined) return { ...line, code: 'kind_invalid' };
  const daysText = textOf(row, 6);
  if (daysText === '') return { ...line, kind };
  const validDays = VALID_DAYS.test(daysText) ? Number(daysText) : 0;
  if (validDays < 1 || validDays > PACKAGE_VALID_DAYS_MAX)
    return { ...line, kind, code: 'valid_days_invalid' };
  return { ...line, kind, validDays };
}

/** A time package has unlimited lines (null); a sessions package needs 1..100. undefined: invalid. */
function sessionsOf(text: string, kind: PackageKind): number | null | undefined {
  if (kind === 'time') return text === '' ? null : undefined;
  const sessions = SESSIONS.test(text) ? Number(text) : 0;
  return sessions >= 1 && sessions <= PACKAGE_SESSIONS_MAX ? sessions : undefined;
}

export function planPackageImport(
  rows: readonly XlsxRow[],
  ctx: PackageImportContext,
): PackageImportPlan {
  const lines: Line[] = [];
  const groups = new Map<string, Line[]>();
  for (const row of rows) {
    if (Array.from({ length: 7 }, (_, i) => textOf(row, i)).every((text) => text === '')) continue;
    const line = parseLine(row, ctx);
    lines.push(line);
    if (line.code === 'package_name_invalid') continue;
    groups.set(line.key, [...(groups.get(line.key) ?? []), line]);
  }

  const planned = new Map<string, PlannedPackage>();
  const skipped = new Set<string>();
  for (const [key, groupLines] of groups) {
    const existing = ctx.packages.filter((p) => p.key === key);
    const active = existing.find((p) => p.status === 'active');
    if (active === undefined && existing.length > 0) {
      for (const line of groupLines) line.code = 'package_archived';
      continue;
    }
    // The kind is set on create only: an existing package keeps its own.
    const kind =
      active?.kind ??
      groupLines.find((line) => line.code === undefined && line.kind !== null)?.kind ??
      'sessions';
    let description: string | null = null;
    let price: number | null = null;
    let fileDays: number | null = null;
    const seen = new Set<string>();
    const items: PlannedPackage['items'] = [];
    for (const line of groupLines) {
      if (line.code !== undefined) continue;
      const sessionsIncluded = sessionsOf(line.sessions, kind);
      const differs =
        (line.description !== null && description !== null && line.description !== description) ||
        (line.price !== null && price !== null && line.price !== price) ||
        (line.validDays !== null && fileDays !== null && line.validDays !== fileDays);
      if (line.kind !== null && line.kind !== kind) line.code = 'package_field_conflict';
      else if (sessionsIncluded === undefined) line.code = 'sessions_invalid';
      else if (differs) line.code = 'package_field_conflict';
      else if (seen.has(line.serviceId)) line.code = 'service_duplicate';
      else if (items.length >= SERVICE_PACKAGE_ITEMS_MAX) line.code = 'too_many_services';
      else {
        description ??= line.description;
        price ??= line.price;
        fileDays ??= line.validDays;
        seen.add(line.serviceId);
        items.push({ serviceId: line.serviceId, sessionsIncluded });
      }
    }
    // A blank cell never clears the stored validity; a time package cannot be without one.
    const validDays = fileDays ?? active?.validDays ?? null;
    if (kind === 'time' && validDays === null)
      for (const line of groupLines) line.code ??= 'valid_days_invalid';
    if (groupLines.some((line) => line.code !== undefined)) {
      skipped.add(key);
      continue;
    }
    planned.set(key, {
      key,
      name: groupLines[0]!.name,
      description,
      price,
      kind,
      validDays,
      items,
      ...(active === undefined ? {} : { existingId: active.id, version: active.version }),
    });
  }

  // New packages beyond the cap of 100 active ones, in order of first appearance.
  const room = Math.max(0, SERVICE_PACKAGE_MAX - ctx.activeCount);
  const created = [...planned].filter(([, p]) => p.existingId === undefined);
  for (const [key] of created.slice(room)) {
    planned.delete(key);
    for (const line of groups.get(key)!) line.code = 'package_limit';
  }

  const counts = { valid: 0, duplicate: 0, invalid: 0 };
  const entries = lines.map((line) => {
    if (line.code === undefined && skipped.has(line.key)) line.code = 'package_skipped';
    if (line.code === undefined) counts.valid += 1;
    else if (line.code === 'service_duplicate') counts.duplicate += 1;
    else counts.invalid += 1;
    return line.code === undefined ? { row: line.row } : { row: line.row, code: line.code };
  });
  return { entries, packages: [...planned.values()], counts };
}
