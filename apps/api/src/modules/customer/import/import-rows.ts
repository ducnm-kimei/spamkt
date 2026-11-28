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

export interface ImportContext {
  /** importKey(name) -> id: active branches inside the importer's scope only. */
  branchesByName: ReadonlyMap<string, string>;
  /** importKey(name) -> id: non-archived tags only. */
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
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/u;

const fail = (code: ImportRowCode): ImportRowResult => ({ ok: false, code });

/** A real calendar date as YYYY-MM-DD, or undefined. */
function calendarDate(year: string, month: string, day: string): string | undefined {
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const at = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === iso ? iso : undefined;
}

/** undefined: invalid; null: empty cell. */
function birthDateOf(row: XlsxRow, today: string): string | null | undefined {
  const cell = row.cells[COLUMN['Ngày sinh']];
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

const textOf = (row: XlsxRow, column: number): string => {
  const cell = row.cells[column];
  return cell === undefined || cell.kind === 'empty' ? '' : cell.text;
};

/** Validates one data row; the first failing rule (in column order) wins. */
export function parseImportRow(row: XlsxRow, ctx: ImportContext): ImportRowResult {
  const fullName = textOf(row, COLUMN['Họ tên']).trim();
  if (fullName === '') return fail('name_required');
  if ([...fullName].length > NAME_MAX || !isWellFormedText(fullName) || fullName.includes('\u0000'))
    return fail('name_invalid');

  const phoneText = textOf(row, COLUMN['SĐT']).trim();
  let e164: string | null = null;
  if (phoneText !== '') {
    const phone = normalizePhone(phoneText);
    if (phone === undefined) return fail('phone_invalid');
    e164 = phone;
  }

  const birthDate = birthDateOf(row, ctx.today);
  if (birthDate === undefined) return fail('birth_date_invalid');

  const genderKey = importKey(textOf(row, COLUMN['Giới tính']));
  const gender = genderKey === '' ? 'unknown' : GENDERS.get(genderKey);
  if (gender === undefined) return fail('gender_invalid');

  const tagIds: string[] = [];
  for (const part of textOf(row, COLUMN['Nhãn']).split(',')) {
    const key = importKey(part);
    if (key === '') continue;
    const tagId = ctx.tagsByName.get(key);
    if (tagId === undefined) return fail('tag_unknown');
    if (!tagIds.includes(tagId)) tagIds.push(tagId);
  }

  const branchKey = importKey(textOf(row, COLUMN['Cơ sở chính']));
  if (branchKey === '') return fail('branch_required');
  const branchId = ctx.branchesByName.get(branchKey);
  if (branchId === undefined) return fail('branch_invalid');

  return { ok: true, value: { fullName, e164, birthDate, gender, tagIds, branchId } };
}

/** Validates every row, then marks a later row whose phone a valid earlier row already claimed. */
export function planImport(rows: readonly XlsxRow[], ctx: ImportContext): ImportPlan {
  const claimed = new Set<string>();
  const branchIds = new Set<string>();
  const entries = rows.map((row) => {
    let result = parseImportRow(row, ctx);
    if (result.ok && result.value.e164 !== null) {
      if (claimed.has(result.value.e164)) result = fail('phone_duplicate_file');
      else claimed.add(result.value.e164);
    }
    if (result.ok) branchIds.add(result.value.branchId);
    return { row: row.rowNumber, result };
  });
  return { entries, branchIds: [...branchIds] };
}
