// Match import, pure rules (customer-import-match-spec.md §3-§4; no I/O). A row is matched only on
// certain evidence: phone + name, code + name, or a full name that exactly one customer without any
// code carries. Everything else is reported with a reason, never guessed.
import {
  CUSTOMER_CODE_MAX,
  CUSTOMER_MATCH_HEADERS,
  type CustomerMatchKind,
  type CustomerMatchReason,
  type CustomerMatchWarning,
  customerCodeHasPhone,
  isWellFormedText,
  normalizePhone,
} from '@spamkt/shared';
import type { XlsxRow } from '../../../platform/xlsx/read.js';
import { birthDateCell, cellText, genderCell, type ImportGender } from './import-rows.js';

export interface MatchRow {
  row: number;
  code: string | null;
  name: string;
  /** E.164. */
  phone: string | null;
  address: string | null;
  birthDate: string | null;
  gender: ImportGender | null;
  warning: Exclude<CustomerMatchWarning, 'phone_taken'> | null;
  /** The row lacks a usable name, or both a code and a phone. */
  invalid: boolean;
}

/** One live (unmerged) customer. */
export interface MatchProfile {
  id: string;
  fullName: string | null;
  displayName: string | null;
  customerCode: string | null;
  hasPhone: boolean;
  /** Zalo aliases on every active account, joined by zalo_uid. */
  aliases: readonly string[];
}

export type MatchResult = { row: number } & (
  | { outcome: 'matched'; matchedBy: CustomerMatchKind; customerId: string }
  | { outcome: 'unmatched'; reason: CustomerMatchReason; hintCustomerId: string | null }
);

const COLUMN = Object.fromEntries(CUSTOMER_MATCH_HEADERS.map((h, i) => [h, i])) as {
  [H in (typeof CUSTOMER_MATCH_HEADERS)[number]]: number;
};
const NAME_MAX = 200;
const ADDRESS_MAX = 500;
const clean = (text: string) => isWellFormedText(text) && !text.includes('\u0000');

/** E.164, also for a number a spreadsheet stripped of its leading 0 or grouped by thousands. */
function phoneCell(text: string): string | undefined {
  const bare = text.replace(/[\s.,-]/gu, '');
  return normalizePhone(/^[35789]\d{8}$/u.test(bare) ? `0${bare}` : bare);
}

export function parseMatchRow(row: XlsxRow, today: string): MatchRow {
  const text = (h: keyof typeof COLUMN) => cellText(row, COLUMN[h]).trim();
  const [codeText, name, phoneText, addressText] = [
    text('Mã KH'),
    text('Họ tên'),
    text('SĐT'),
    text('Địa chỉ'),
  ];
  const codeOk =
    [...codeText].length <= CUSTOMER_CODE_MAX && clean(codeText) && !customerCodeHasPhone(codeText);
  const code = codeText !== '' && codeOk ? codeText : null;
  const phone = phoneText === '' ? undefined : phoneCell(phoneText);
  const addressOk = [...addressText].length <= ADDRESS_MAX && clean(addressText);
  const birthDate = birthDateCell(row, COLUMN['Ngày sinh'], today);
  const gender = genderCell(text('Giới tính'));
  const nameOk = name !== '' && [...name].length <= NAME_MAX && clean(name);
  return {
    row: row.rowNumber,
    code,
    name,
    phone: phone ?? null,
    address: addressOk && addressText !== '' ? addressText : null,
    birthDate: birthDate ?? null,
    gender: gender === 'unknown' ? null : (gender ?? null),
    warning:
      phoneText !== '' && phone === undefined
        ? 'phone_invalid'
        : !addressOk || birthDate === undefined || gender === undefined
          ? 'field_invalid'
          : null,
    invalid: !nameOk || !codeOk || (code === null && phone === undefined),
  };
}

// A Vietnamese mobile number written inside an alias, spaces, dots and dashes allowed.
const PHONE_IN_NAME = /(?<!\d)(?:\+?84|0)?[\s.]?([35789](?:[\s.-]?\d){8})(?!\d)/gu;
const CODE_IN_NAME = /(?<![\p{L}\d])([A-Za-z]{2,4})[\s._-]?(\d{3,6})(?!\d)/gu;
const WHOLE_CODE = /^([A-Za-z]{2,4})[\s._-]?(\d{3,6})$/u;
/** Anything that may be a code, however oddly written: letters directly followed by a digit. */
const CODE_LIKE = /\p{L}[._-]?\d/u;

/** `kh 0592` and `KH592` are the same code; another shape only equals itself. */
function codeKey(code: string): string {
  const m = WHOLE_CODE.exec(code.trim());
  return m ? `${m[1]!.toUpperCase()}:${Number(m[2])}` : `=${code.trim().toLowerCase()}`;
}
export const sameCode = (a: string, b: string) => codeKey(a) === codeKey(b);
const withoutPhones = (text: string) => text.replace(PHONE_IN_NAME, ' ');
const phonesIn = (text: string) =>
  [...text.matchAll(PHONE_IN_NAME)].map((m) => `+84${m[1]!.replace(/\D/gu, '')}`);
const codesIn = (text: string) =>
  [...withoutPhones(text).matchAll(CODE_IN_NAME)].map((m) => codeKey(`${m[1]}${m[2]}`));
const nameIn = (text: string) => withoutPhones(text).replace(CODE_IN_NAME, ' ');

const words = (text: string) =>
  text
    .normalize('NFC')
    .toLowerCase()
    .match(/\p{L}+/gu) ?? [];
const fold = (text: string) =>
  words(text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/giu, 'd'));

interface Indexed {
  profile: MatchProfile;
  codes: Set<string>;
  phones: Set<string>;
  hasCode: boolean;
  /** Folded words that may confirm a row's given name. */
  words: Set<string>;
  /** Whole names with their diacritics. */
  names: Set<string>;
}

function index(profile: MatchProfile): Indexed {
  const { aliases, fullName, displayName, customerCode } = profile;
  const other = [fullName, displayName].filter((v) => v !== null);
  const confirming = aliases.length > 0 ? aliases : other;
  return {
    profile,
    codes: new Set([...aliases.flatMap(codesIn), ...(customerCode ? [codeKey(customerCode)] : [])]),
    phones: new Set(aliases.flatMap(phonesIn)),
    hasCode:
      customerCode !== null ||
      aliases.some((a) => codesIn(a).length > 0 || CODE_LIKE.test(withoutPhones(a))),
    words: new Set(confirming.flatMap((v) => fold(nameIn(v)))),
    names: new Set([...aliases, ...other].map((v) => words(nameIn(v)).join(' '))),
  };
}

function put<T>(map: Map<string, Set<T>>, key: string, value: T): void {
  const found = map.get(key);
  if (found) found.add(value);
  else map.set(key, new Set([value]));
}
const repeated = (keys: readonly (string | null)[]): Set<string> => {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const key of keys)
    if (key !== null) {
      if (seen.has(key)) twice.add(key);
      seen.add(key);
    }
  return twice;
};

/**
 * Decides every row of the file. `phoneOwners` maps an E.164 phone of the file to the live customer
 * that already stores it.
 */
export function matchRows(
  rows: readonly MatchRow[],
  profiles: readonly MatchProfile[],
  phoneOwners: ReadonlyMap<string, string>,
): MatchResult[] {
  const byId = new Map(profiles.map((p) => [p.id, index(p)]));
  const byCode = new Map<string, Set<string>>();
  const byPhone = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  for (const [id, p] of byId) {
    for (const code of p.codes) put(byCode, code, id);
    for (const phone of p.phones) put(byPhone, phone, id);
    for (const name of p.names) if (name !== '') put(byName, fold(name).join(' '), id);
  }
  for (const [phone, id] of phoneOwners) if (byId.has(id)) put(byPhone, phone, id);

  const twiceCode = repeated(rows.map((r) => (r.code === null ? null : codeKey(r.code))));
  const twicePhone = repeated(rows.map((r) => r.phone));
  const twiceName = repeated(rows.map((r) => fold(r.name).join(' ')));
  const no = (row: MatchRow, reason: CustomerMatchReason, hint: string | null = null) =>
    ({ row: row.row, outcome: 'unmatched', reason, hintCustomerId: hint }) as const;

  /** Phone and code evidence; undefined when there is none. */
  const strong = (row: MatchRow): MatchResult | undefined => {
    if (row.invalid) return no(row, 'row_invalid');
    const code = row.code === null ? null : codeKey(row.code);
    if ((code !== null && twiceCode.has(code)) || (row.phone && twicePhone.has(row.phone)))
      return no(row, 'duplicate_in_file');
    const phoneIds = [...((row.phone && byPhone.get(row.phone)) || [])];
    const codeIds = [...((code !== null && byCode.get(code)) || [])];
    if (phoneIds.length > 1) return no(row, 'phone_many');
    const id = phoneIds[0] ?? codeIds[0];
    if (id === undefined) return undefined;
    if (phoneIds.length === 1 && codeIds.length > 0 && !codeIds.includes(id))
      return no(row, 'code_phone_conflict');
    if (phoneIds.length === 0 && codeIds.length > 1) return no(row, 'code_many');
    const given = fold(row.name).at(-1);
    if (given === undefined || !byId.get(id)!.words.has(given)) return no(row, 'name_mismatch', id);
    const matchedBy = phoneIds.length === 1 ? 'phone_name' : 'code_name';
    return { row: row.row, outcome: 'matched', matchedBy, customerId: id };
  };

  const first = rows.map(strong);
  const claims = repeated(first.map((r) => (r?.outcome === 'matched' ? r.customerId : null)));
  const claimed = new Set(first.map((r) => (r?.outcome === 'matched' ? r.customerId : null)));

  /** The whole name, only where nothing else was found. */
  const byUniqueName = (row: MatchRow): MatchResult => {
    const parts = fold(row.name);
    const key = parts.join(' ');
    const ids = [...(byName.get(key) ?? [])];
    if (parts.length < 2 || ids.length === 0) return no(row, 'not_found');
    if (ids.length > 1) return no(row, 'name_many');
    if (twiceName.has(key)) return no(row, 'name_duplicate_in_file');
    const id = ids[0]!;
    const found = byId.get(id)!;
    // Any phone found here is another one: the row's own would have matched above.
    const otherPhone = row.phone !== null && (found.phones.size > 0 || found.profile.hasPhone);
    if (found.hasCode || otherPhone) return no(row, 'name_conflict', id);
    if (claimed.has(id) || !found.names.has(words(row.name).join(' ')))
      return no(row, 'name_only', id);
    return { row: row.row, outcome: 'matched', matchedBy: 'unique_name', customerId: id };
  };

  return rows.map((row, i) => {
    const result = first[i];
    if (result === undefined) return byUniqueName(row);
    if (result.outcome === 'matched' && claims.has(result.customerId))
      return no(row, 'customer_claimed_twice', result.customerId);
    return result;
  });
}
