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
    [...codeText].length <= CUSTOMER_CODE_MAX &&
    clean(codeText) &&
    !customerCodeHasPhone(codeText) &&
    phoneCell(codeText) === undefined; // also a number a spreadsheet stripped of its 0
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
/** Certainly a phone, in one piece with its prefix: the only digits that are never a code. */
const PLAIN_PHONE = /(?<![\p{L}\d])(?:\+?84|0)[35789]\d{8}(?!\d)/gu;
const CODE_IN_NAME = /(?<![\p{L}\d])([A-Za-z]{2,4})[\s._-]?(\d{3,6})(?!\d)/gu;
/** A code typed in one piece; read before phones, which could otherwise start inside it. */
const TIGHT_CODE = /(?<![\p{L}\d])([A-Za-z]{2,4})[._-]?(\d{3,6})(?!\d)/gu;
const WHOLE_CODE = /^([A-Za-z]{2,4})[\s._-]?(\d{3,6})$/u;

/** `kh 0592` and `KH592` are the same code; another shape only equals itself. */
function codeKey(code: string): string {
  const m = WHOLE_CODE.exec(code.trim());
  return m ? `${m[1]!.toUpperCase()}:${Number(m[2])}` : `=${code.trim().toLowerCase()}`;
}
export const sameCode = (a: string, b: string) => codeKey(a) === codeKey(b);

const words = (text: string) =>
  text
    .normalize('NFC')
    .toLowerCase()
    .match(/\p{L}+/gu) ?? [];
const fold = (text: string) =>
  words(text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/giu, 'd'));
/** Forms of address before a name (`anh Tuấn`), not a given name there. Folded. */
const ADDRESS_WORDS = new Set(['anh', 'chi', 'em', 'co', 'chu', 'bac', 'ba', 'ong', 'be']);

interface NameParts {
  codes: string[];
  phones: string[];
  /** Folded words that may be the given name. */
  given: string[];
  /** Whole names: without anything code-like, and keeping a short name before digits (`Nga 1985`). */
  names: string[];
}

/** Splits what the spa typed as one Zalo alias, e.g. `KH0592 Thu Trà 0355…`. */
function readAlias(text: string): NameParts {
  const codes: string[] = [];
  const phones: string[] = [];
  const letters: string[] = [];
  const takeCode = (_: string, prefix: string, digits: string) => {
    codes.push(codeKey(`${prefix}${digits}`));
    letters.push(...fold(prefix));
    return ' ';
  };
  const untight = text.replace(TIGHT_CODE, takeCode).replace(PHONE_IN_NAME, (_, digits: string) => {
    phones.push(`+84${digits.replace(/\D/gu, '')}`);
    return ' ';
  });
  const bare = untight.replace(CODE_IN_NAME, takeCode);
  const given = fold(bare);
  while (given.length > 1 && ADDRESS_WORDS.has(given[0]!)) given.shift();
  return {
    codes,
    phones,
    given: [...given, ...letters],
    names: [words(bare).join(' '), words(untight).join(' ')],
  };
}

interface Indexed {
  profile: MatchProfile;
  codes: Set<string>;
  phones: Set<string>;
  hasCode: boolean;
  /** Folded words that may confirm a row's given name. */
  words: Set<string>;
  /** Whole names with their diacritics, lower case. */
  names: Set<string>;
}

function index(profile: MatchProfile): Indexed {
  const { fullName, displayName, customerCode } = profile;
  const aliases = profile.aliases.map(readAlias);
  const other = [fullName, displayName].filter((v) => v !== null);
  return {
    profile,
    codes: new Set([
      ...aliases.flatMap((a) => a.codes),
      ...(customerCode === null ? [] : [codeKey(customerCode)]),
    ]),
    phones: new Set(aliases.flatMap((a) => a.phones)),
    // Any other digit the spa typed may be a code in a shape not known here: when in doubt, it is one.
    hasCode:
      customerCode !== null ||
      [...profile.aliases, fullName ?? ''].some((v) => /\d/u.test(v.replace(PLAIN_PHONE, ' '))),
    words: new Set(
      aliases.length > 0 ? aliases.flatMap((a) => a.given) : other.flatMap((v) => fold(v)),
    ),
    names: new Set([...aliases.flatMap((a) => a.names), ...other.map((v) => words(v).join(' '))]),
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
  const nameOf = (row: MatchRow) => row.name.replace(TIGHT_CODE, ' ');
  const twiceName = repeated(rows.map((r) => fold(nameOf(r)).join(' ')));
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
    const given = fold(nameOf(row)).at(-1);
    if (given === undefined || !byId.get(id)!.words.has(given)) return no(row, 'name_mismatch', id);
    const matchedBy = phoneIds.length === 1 ? 'phone_name' : 'code_name';
    return { row: row.row, outcome: 'matched', matchedBy, customerId: id };
  };

  const customerOf = (r: MatchResult | undefined) =>
    r?.outcome === 'matched' ? r.customerId : null;
  const first = rows.map(strong);
  const claimed = new Set(first.map(customerOf));

  /** The whole name, only where nothing else was found. */
  const byUniqueName = (row: MatchRow): MatchResult => {
    const parts = fold(nameOf(row));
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
    if (claimed.has(id) || !found.names.has(words(nameOf(row)).join(' ')))
      return no(row, 'name_only', id);
    return { row: row.row, outcome: 'matched', matchedBy: 'unique_name', customerId: id };
  };

  const results = rows.map((row, i) => first[i] ?? byUniqueName(row));
  const twiceClaimed = repeated(results.map(customerOf));
  return results.map((r, i) =>
    r.outcome === 'matched' && twiceClaimed.has(r.customerId)
      ? no(rows[i]!, 'customer_claimed_twice', r.customerId)
      : r,
  );
}
