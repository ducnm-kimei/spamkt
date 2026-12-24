// S7-14b: pure row rules of the customer import (no I/O). Rows arrive as text in the fixed column
// order of CUSTOMER_IMPORT_HEADERS; nothing is evaluated, so a formula-looking name stays text.
// Whether a phone already belongs to a customer (`phone_exists`) is decided against the database
// by the caller, not here.
import {
  CUSTOMER_IMPORT_HEADERS,
  type CustomerImportRowError,
  isWellFormedText,
  normalizePhone,
} from '@spamkt/shared';
import type { XlsxRow } from '../../../platform/xlsx/read.js';

/** Lookup key of a branch, tag or gender name as typed in a cell. */
export const importKey = (name: string): string =>
  name.normalize('NFC').trim().toLocaleLowerCase('vi');

/** Map value of a key that two different ids share: the name cannot be resolved safely. */
export const AMBIGUOUS_NAME = '';

/** importKey(name) -> id; a key shared by two different ids maps to AMBIGUOUS_NAME. */
export function buildNameMap(
  entries: Iterable<{ id: string; name: string }>,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const { id, name } of entries) {
    const key = importKey(name);
    if (key === '') continue;
    const seen = map.get(key);
    map.set(key, seen === undefined || seen === id ? id : AMBIGUOUS_NAME);
  }
  return map;
}

/** The id of a typed name, or undefined when unknown or ambiguous. */
const lookup = (map: ReadonlyMap<string, string>, key: string): string | undefined => {
  const value = map.get(key);
  return value === AMBIGUOUS_NAME ? undefined : value;
};

export interface ImportContext {
  /** Built with buildNameMap: active branches inside the importer's scope only. */
  branchesByName: ReadonlyMap<string, string>;
  /** Built with buildNameMap: non-archived tags only. */
  tagsByName: ReadonlyMap<string, string>;
  /** Today in Asia/Ho_Chi_Minh, YYYY-MM-DD. */
  today: string;
}

export type ImportGender = 'male' | 'female' | 'other' | 'unknown';
export interface ImportRowValue {
  fullName: string;
  e164: string | null;
  birthDate: string | null;
  gender: ImportGender;
  tagIds: string[];
  branchId: string;
}
type ImportRowCode = Exclude<CustomerImportRowError, 'phone_exists'>;
export type ImportRowResult =
  { ok: true; value: ImportRowValue } | { ok: false; code: ImportRowCode };
export interface ImportPlan {
  entries: Array<{ row: number; result: ImportRowResult }>;
  /** Distinct primary branches of the valid rows. */
  branchIds: string[];
}

const COLUMN = Object.fromEntries(CUSTOMER_IMPORT_HEADERS.map((header, i) => [header, i])) as {
  [H in (typeof CUSTOMER_IMPORT_HEADERS)[number]]: number;
};
const NAME_MAX = 200;
const GENDERS: ReadonlyMap<string, ImportGender> = new Map([
  [importKey('Nam'), 'male'],
  [importKey('Nữ'), 'female'],
  [importKey('Khác'), 'other'],
]);
const DMY = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u;
/** A date, or a datetime at exactly midnight (how some sheets store a typed date). */
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00)?$/u;

const fail = (code: ImportRowCode): ImportRowResult => ({ ok: false, code });

/** A real calendar date as YYYY-MM-DD, or undefined. */
function calendarDate(year: string, month: string, day: string): string | undefined {
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const at = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === iso ? iso : undefined;
}

/** undefined: invalid; null: empty cell. */
export function birthDateCell(
  row: XlsxRow,
  column: number,
  today: string,
): string | null | undefined {
  const cell = row.cells[column];
  const text = cell?.text.trim() ?? '';
  if (!cell || cell.kind === 'empty' || text === '') return null;
  let iso: string | undefined;
  if (cell.kind === 'date' || cell.kind === 'text') {
    const isoMatch = ISO.exec(text);
    const dmyMatch = cell.kind === 'text' ? DMY.exec(text) : null;
    if (isoMatch) iso = calendarDate(isoMatch[1]!, isoMatch[2]!, isoMatch[3]!);
    else if (dmyMatch) iso = calendarDate(dmyMatch[3]!, dmyMatch[2]!, dmyMatch[1]!);
  }
  return iso !== undefined && iso >= '1900-01-01' && iso <= today ? iso : undefined;
}

export const cellText = (row: XlsxRow, column: number): string => {
  const cell = row.cells[column];
  return cell === undefined || cell.kind === 'empty' ? '' : cell.text;
};

/** `unknown`: empty cell; undefined: invalid. */
export function genderCell(text: string): ImportGender | undefined {
  const key = importKey(text);
  return key === '' ? 'unknown' : GENDERS.get(key);
}

/** undefined: invalid; null: empty cell. */
function phoneOf(row: XlsxRow): string | null | undefined {
  const phoneText = cellText(row, COLUMN['SĐT']).trim();
  return phoneText === '' ? null : normalizePhone(phoneText);
}

/**
 * Validates one data row; the first failing rule (in column order) wins. `claimedPhones` holds the
 * phones an earlier row of the same file already claimed (`phone_duplicate_file`, right after the
 * phone format rule).
 */
export function parseImportRow(
  row: XlsxRow,
  ctx: ImportContext,
  claimedPhones?: ReadonlySet<string>,
): ImportRowResult {
  const fullName = cellText(row, COLUMN['Họ tên']).trim();
  if (fullName === '') return fail('name_required');
  if ([...fullName].length > NAME_MAX || !isWellFormedText(fullName) || fullName.includes('\u0000'))
    return fail('name_invalid');

  const e164 = phoneOf(row);
  if (e164 === undefined) return fail('phone_invalid');
  if (e164 !== null && claimedPhones?.has(e164)) return fail('phone_duplicate_file');

  const birthDate = birthDateCell(row, COLUMN['Ngày sinh'], ctx.today);
  if (birthDate === undefined) return fail('birth_date_invalid');

  const gender = genderCell(cellText(row, COLUMN['Giới tính']));
  if (gender === undefined) return fail('gender_invalid');

  const tagIds: string[] = [];
  for (const part of cellText(row, COLUMN['Nhãn']).split(',')) {
    const key = importKey(part);
    if (key === '') continue;
    const tagId = lookup(ctx.tagsByName, key);
    if (tagId === undefined) return fail('tag_unknown');
    if (!tagIds.includes(tagId)) tagIds.push(tagId);
  }

  const branchKey = importKey(cellText(row, COLUMN['Cơ sở chính']));
  if (branchKey === '') return fail('branch_required');
  const branchId = lookup(ctx.branchesByName, branchKey);
  if (branchId === undefined) return fail('branch_invalid');

  return { ok: true, value: { fullName, e164, birthDate, gender, tagIds, branchId } };
}

/**
 * Validates every row in order. In-file duplicates keep the first row: the first row whose phone
 * parses claims it even when it fails another rule, and a later row with that phone gets
 * `phone_duplicate_file` unless a rule ordered before it (the name rules) already failed.
 */
export function planImport(rows: readonly XlsxRow[], ctx: ImportContext): ImportPlan {
  const claimed = new Set<string>();
  const branchIds = new Set<string>();
  const entries = rows.map((row) => {
    const result = parseImportRow(row, ctx, claimed);
    const e164 = phoneOf(row);
    if (typeof e164 === 'string') claimed.add(e164);
    if (result.ok) branchIds.add(result.value.branchId);
    return { row: row.rowNumber, result };
  });
  return { entries, branchIds: [...branchIds] };
}
