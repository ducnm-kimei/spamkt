// Match import, pure rules (customer-import-match-spec.md §3-§4; no I/O). A row is matched only on
// certain evidence: a phone or code only one customer has, or a full name that exactly one customer without any
// code carries. Everything else is reported with a reason, never guessed.
import { randomFillSync } from 'node:crypto';
import {
  CUSTOMER_CODE_MAX,
  CUSTOMER_MATCH_CANDIDATES_MAX,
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
  /** The customer typed that name (app sign-up), or one merged into them did. */
  selfNamed: boolean;
  displayName: string | null;
  customerCode: string | null;
  hasPhone: boolean;
  /** Codes of the profiles merged into this one. */
  mergedCodes: readonly string[];
  /** Zalo aliases on every active account, joined by zalo_uid. */
  aliases: readonly string[];
}

export type MatchResult = { row: number } & (
  | { outcome: 'matched'; matchedBy: CustomerMatchKind; customerId: string }
  | {
      outcome: 'unmatched';
      reason: CustomerMatchReason;
      hintCustomerId: string | null;
      /** name_many: the first customers of that name, for the person who decides. */
      candidateIds?: string[];
    }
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
    !/^[35789]\d{8}$/u.test(codeText.replace(/[\s.,-]/gu, '')); // a phone a sheet stripped of its 0
  const code = codeText !== '' && codeOk ? codeText : null;
  const phone = phoneText === '' ? undefined : phoneCell(phoneText);
  const addressOk = [...addressText].length <= ADDRESS_MAX && clean(addressText);
  const birthDate = birthDateCell(row, COLUMN['Ngày sinh'], today);
  const gender = genderCell(text('Giới tính'));
  const nameOk = name !== '' && [...name].length <= NAME_MAX && clean(name);
  return {
    row: row.rowNumber,
    code,
    name: nameOk ? name : '',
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

// A Vietnamese mobile number written inside an alias, spaces, dots and dashes allowed. A lookahead, so
// that readings may overlap: in `KH0592 083 555 0001` one starts inside the code, one after it.
// Group 1 is the whole text of the phone, group 2 its nine digits.
const PHONE_IN_NAME =
  /(?<!\d)(?=((?:\+?84|0084|0)?[\s.,/-]{0,3}([35789](?:[\s.,/-]{0,3}\d){8})(?!\d)))/gu;
/** Certainly a phone, in one piece with its prefix: the only digits that are never a code. */
const PLAIN_PHONE = /(?<![\p{L}\d])(?:\+?84|0)[35789]\d{8}(?!\d)/gu;
const CODE_IN_NAME = /(?<![\p{L}\d])([A-Za-z]{2,4})[\s._-]?(\d{3,6})(?!\d)/gu;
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
/** Forms of address (`anh Tuấn`): a given name only as the last word. Folded. */
const ADDRESS_WORDS = new Set('anh chi em co chu bac ba ong be chau a c e'.split(' '));
/** The same before a name, as typed. `Chu` and `Châu` are family names; `ba` is also a father, and
 * `cháu Nga` may be a niece of the customer. */
const LEADING_ADDRESS = new Set(
  'anh chị chi em cô co chú bác bac bà ông ong bé be a c e'.split(' '),
);
const BRACKETS = /[([][^)\]]*[)\]]?/gu;
/** Words of a whole name, lower case with diacritics, without a form of address before it. */
function wholeName(text: string): string[] {
  const all = words(text);
  return all.length > 1 && LEADING_ADDRESS.has(all[0]!) ? all.slice(1) : all;
}
/** Composed, with a space before a code run into the name (`NgaKH0592`). */
const spaced = (text: string) =>
  text.normalize('NFC').replace(/(\p{Ll})(?=[A-Z]{2,4}[\s._-]?\d{3})/gu, '$1 ');
/** Notes that follow a name in a list. Folded. */
const NOTES = new Set(
  'vip moi cu fb facebook zalo spa nail khach quen kh cs cn hcm tphcm hn sg noi'.split(' '),
);
/** `mẹ KH0592 Hoa`, `Hoa gt KH0592 Lan`: more than one person, so such a name confirms nobody. */
const RELATIVES = new Set(
  'mẹ me má bố vợ chồng chong con cháu bạn ck vk ox bx ny gt xã gái dâu rể dì cậu yêu thiệu thieu gthieu nhà'.split(
    ' ',
  ),
);
/** `vo` is a wife (`vo Hoa`) or, before two more words, a family name (`Vo Thi Hoa`). */
const namesRelative = (all: readonly string[]) => {
  const names = all.filter((word) => !NOTES.has(fold(word).join('')));
  return names.some(
    (word, i) => RELATIVES.has(word) || (word === 'vo' && (i > 0 || names.length <= 2)),
  );
};
/** `Hoa - Lan`, `Hoa/Lan`: which of them has the code? */
const TWO_NAMES = /\p{L}[^\p{L}]*[-–—/,;&+][^\p{L}]*\p{L}/u;
/** Between two names (`Hoa em Tuấn`) these make a second person. `Anh` and `Chi` are names. */
const BETWEEN = new Set('em chị cô chú bác ông bà'.split(' '));
/**
 * True when `all`, the words typed for a customer, name the `given` of the row. The words before it
 * may only be notes, one form of address and then the rest of the row's name: anything else (`ox
 * Hoa`, `em chị Hoa`, `Hoa Lan`) may be another person, in more ways than a list can hold.
 */
function confirms(all: readonly string[], given: string, rowWords: ReadonlySet<string>): boolean {
  if (namesRelative(all)) return false;
  let step = 0; // 0 nothing yet, 1 a form of address, 2 part of the name
  for (const [i, word] of all.entries()) {
    const folded = fold(word).join('');
    if (folded === given && (i === all.length - 1 || !ADDRESS_WORDS.has(folded))) return true;
    if (step === 0 && LEADING_ADDRESS.has(word)) step = 1;
    else if (rowWords.has(folded)) step = 2;
    // `bà nội Hoa` is her grandmother; after the name it may be Hà Nội.
    else if (folded === 'noi' || !NOTES.has(folded)) return false;
  }
  return false;
}
/**
 * The word of a file row that must be found at the customer: the last one, without anything in
 * brackets. When it may be a note (`vip`, `Q1`) there is none: an earlier word is never a guess.
 */
function rowGiven(row: MatchRow): string | undefined {
  const text = rowText({ ...row, name: row.name.replace(BRACKETS, ' ') });
  const digits = /(\d+)[^\p{L}\d]*$/u.exec(text)?.[1];
  if (digits !== undefined && !YEAR.test(digits) && digits.length < 9) return undefined;
  const all = words(text);
  if (
    TWO_NAMES.test(text) ||
    namesRelative(all) ||
    all.some((word, i) => i > 0 && BETWEEN.has(word))
  )
    return undefined;
  const last = fold(text).at(-1);
  return last === undefined || NOTES.has(last) ? undefined : last;
}
/** The name of a file row, without a code typed before it, or the row's own code anywhere. */
const rowText = (row: MatchRow): string =>
  spaced(row.name).replace(CODE_IN_NAME, (all, prefix: string, digits: string, at: number) =>
    at === 0 || (row.code !== null && codeKey(`${prefix}${digits}`) === codeKey(row.code))
      ? ' '
      : all,
  );
/** `text` before the notes in brackets that end it. Undefined when a bracket has a digit (`(mẹ KH0592)`)
 * or text after it (`(mẹ) Hoa`): it may then say whose name this is. */
function beforeNotes(text: string): string | undefined {
  const at = text.search(/[([]/u);
  if (at < 0) return text;
  const rest = text.slice(at);
  if (/\d/u.test(rest) || /\p{L}/u.test(rest.replace(BRACKETS, ' '))) return undefined;
  return text.slice(0, at);
}
/** The words of `text` when it is one whole name, else none. */
function soleName(text: string | undefined): string[] {
  if (text === undefined || /\d/u.test(text) || TWO_NAMES.test(text)) return [];
  const name = wholeName(text);
  // `em gái Hoa` is not `chị gái Hoa`.
  return namesRelative(name) ? words(text) : name;
}
const rowSoleName = (row: MatchRow) => soleName(beforeNotes(rowText(row)));
const rowName = (row: MatchRow): string[] => wholeName(rowText(row));

const YEAR = /^(?:19[3-9]\d|20[0-2]\d)$/u;

/** Whole names are compared from 2 to 8 words: longer is no name, and would only cost time. */
const NAME_WORDS = 8;
/** Words of a customer's name that are searched for a namesake. */
const NAME_SCAN = 24;
/** The runs of 2 to 8 words in `name` that are in `wanted`; `firsts`: how those begin. */
function* wantedIn(name: string, wanted: ReadonlySet<string>, firsts: ReadonlySet<string>) {
  const all = name.split(' ', NAME_SCAN);
  for (let i = 0; i < all.length - 1; i += 1) {
    if (!firsts.has(all[i]!)) continue;
    let run = all[i]!;
    for (let j = i + 1; j < Math.min(all.length, i + NAME_WORDS); j += 1) {
      run += ` ${all[j]!}`;
      if (wanted.has(run)) yield run;
    }
  }
}

interface CodeReading {
  key: string;
  /** False inside a longer one (`KH0592-2`, `KH0592A`): a sign of a code, no evidence for this one. */
  whole: boolean;
  prefix: string;
  /** Its letters may be a name instead: a year or a phone follows them (`Nga 1985`). */
  nameLike: boolean;
  start: number;
  end: number;
}
interface Reading {
  codes: CodeReading[];
  phones: string[];
  /** Words outside every code and phone, for a row with the code `own`. The letters before a year or
   * a phone are a name too (`chị Hoa 1985`), but never those of that code. */
  wordsFor: (own: string | null) => string[];
  /** The words of the one whole name, without notes in brackets after it, for a row with the code
   * `own`; none when that is unclear. */
  wholeFor: (own: string | null) => string[];
  /** Whole names, lower case with diacritics. */
  names: string[];
}

/** Aliases hold at most 200 characters; a Zalo name beyond this is no name. */
const READ_MAX = 300;
/** Characters of a name searched for a namesake: every search reads all of them. */
const SEARCH_MAX = 100;

/**
 * Reads what someone typed as one name, e.g. `KH0592 Thu Trà 0355…`. Letters and digits side by
 * side can be a code (`KH 0592`), a phone (`Mai 0835.550.001`) or a name and a year (`Nga 1985`),
 * and dates look like phones. Every reading is kept, so an unclear text can only make the import
 * more careful, never hide a code, a phone or a namesake.
 */
function read(typed: string): Reading {
  const text = spaced(typed.slice(0, READ_MAX));
  const found = [...text.matchAll(PHONE_IN_NAME)];
  const phoneSpans = found.map((m) => ({ start: m.index, end: m.index + m[1]!.length }));
  const codes = [...text.matchAll(CODE_IN_NAME)].map((m) => {
    const [start, end] = [m.index, m.index + m[0].length];
    const after = text.slice(end, end + 8);
    const more = /^\s{0,2}[-–—./_(]\s?(?=\d)/u.exec(after);
    const phoneNext =
      more !== null &&
      found.some((p) => p.index === end + more[0].length && /^(?:\+?84|0)/u.test(p[1]!));
    return {
      key: codeKey(`${m[1]}${m[2]}`),
      whole: !/^[A-Za-z]{1,2}(?!\p{L})/u.test(after) && (phoneNext || more === null),
      prefix: m[1]!,
      nameLike:
        // `KH 1985` is a code, `Nga 1985` a name; letters before a phone (`CK 0835 550 001`) always
        // count as words too, since they may say who the phone belongs to.
        (m[1] !== m[1]!.toUpperCase() && YEAR.test(m[2]!)) ||
        phoneSpans.some((p) => p.start < end && start < p.end),
      start,
      end,
    };
  });
  const without = (spans: readonly { start: number; end: number }[]) => {
    const chars = text.split(''); // UTF-16 units, as match indexes
    for (const { start, end } of spans) chars.fill(' ', start, end);
    return chars.join('');
  };
  // No code removed, all removed, or all but one, whose letters are then part of the name.
  const texts = [
    without([]),
    without(codes),
    ...codes.map((kept) => without(codes.filter((c) => c !== kept))),
  ];
  const names = texts.flatMap((t) => [words(t).join(' '), wholeName(t).join(' ')]);
  return {
    codes,
    phones: found.map((m) => `+84${m[2]!.replace(/\D/gu, '')}`),
    wordsFor: (own) =>
      words(without([...codes.filter((c) => !c.nameLike || c.key === own), ...phoneSpans])),
    wholeFor: (own) =>
      // A code or phone after the notes is fine, one inside them is not.
      [...text.matchAll(BRACKETS)].some((m) => /\d/u.test(m[0]))
        ? []
        : soleName(
            beforeNotes(
              without([...codes.filter((c) => !c.nameLike || c.key === own), ...phoneSpans]),
            ),
          ),
    names,
  };
}

/** A number someone typed, without leading zeros, and the letters just before it, folded. */
interface TypedNumber {
  value: string;
  lead: string;
}
const plain = (digits: string) => digits.replace(/^0+(?=\d)/u, '');
/**
 * Every number in `text`, also when typed in two parts (`KH05 92`). Codes come in too many shapes to
 * list (`KH - 0592`, `mã 0592`, `ngakh0592`, `K0592`, `KH0592-2`), but the number is always there.
 */
function numbersIn(typed: string): TypedNumber[] {
  const text = typed.slice(0, READ_MAX);
  const all: TypedNumber[] = [];
  // `0550` in `Mai 0835 0550 01` is no code. The first digits of a phone may be one all the same.
  const phones = [...text.matchAll(PHONE_IN_NAME)].filter((m) => /^(?:\+?84|0)/u.test(m[1]!));
  const inPhone = (at: number) => phones.some((p) => p.index < at && at < p.index + p[1]!.length);
  let before: { digits: string; lead: string; end: number } | undefined;
  for (const m of text.matchAll(/\d+/gu)) {
    const near = /(\p{L}+)[^\p{L}\d]{0,4}$/u.exec(text.slice(Math.max(0, m.index - 24), m.index));
    const lead = near === null ? '' : fold(near[1]!).join('');
    if (lead === '' && inPhone(m.index)) continue;
    all.push({ value: plain(m[0]), lead });
    if (before !== undefined && /^[\s._-]?$/u.test(text.slice(before.end, m.index)))
      all.push({ value: plain(before.digits + m[0]), lead: before.lead });
    before = { digits: m[0], lead, end: m.index + m[0].length };
  }
  return all;
}

/** What may follow a name inside one word and make it another name: Nga, Ngan; Hoa, Hoan. */
const NAME_ENDINGS = new Set('n ng nh g h m p t c ch i y o u a e'.split(' '));
/** A shorter name must begin a word: `Hồ An` is not in `Hoàn`. */
const ANYWHERE = 8;
/**
 * Another number for every letter, new each time the server starts. V8 hashes numbers without a
 * secret, so with the letters' own numbers a file could be made whose keys all land in the same few
 * places of a map.
 */
const LETTER = (() => {
  const letters = Uint16Array.from({ length: 0x10000 }, (_, i) => i);
  const random = randomFillSync(new Uint32Array(0x10000));
  for (let i = letters.length - 1; i > 0; i -= 1) {
    const other = random[i]! % (i + 1);
    [letters[i], letters[other]] = [letters[other]!, letters[i]!];
  }
  return letters;
})();

/**
 * Who holds each of the `wanted` names (folded, no spaces), whatever the spaces, case, marks and
 * digits: `NGUYỄNTHỊ NGA`, `Nguyễn Thị Ngavip`. At most two holders of each: one is never enough to
 * know, more change nothing. All names are looked for at once (Aho-Corasick) and a name with two
 * holders is no longer looked for, so the time follows the length of the input, whatever is in it.
 */
function holdersOfNames<K>(
  entries: Iterable<readonly [K, string]>,
  wanted: ReadonlySet<string>,
): Map<string, K[]> {
  // The names as a tree of letters; node 0 is the empty beginning.
  const edges = new Map<number, number>();
  const edge = (node: number, char: number) => node * 0x10000 + LETTER[char]!;
  const parent = [0];
  const char = [0];
  const nameAt: (string | undefined)[] = [undefined];
  const byDepth: number[][] = [];
  for (const name of wanted) {
    if (name.length < 2 || name.length > SEARCH_MAX) continue;
    let node = 0;
    for (let i = 0; i < name.length; i += 1) {
      const c = name.charCodeAt(i);
      let next = edges.get(edge(node, c));
      if (next === undefined) {
        next = parent.length;
        edges.set(edge(node, c), next);
        parent.push(node);
        char.push(c);
        nameAt.push(undefined);
        (byDepth[i] ??= []).push(next);
      }
      node = next;
    }
    nameAt[node] = name;
  }
  // `shorter`: the longest other beginning of a name that ends the same way.
  const shorter = new Int32Array(parent.length);
  const step = (from: number, c: number) => {
    let node = from;
    for (;;) {
      const next = edges.get(edge(node, c));
      if (next !== undefined) return next;
      if (node === 0) return 0;
      node = shorter[node]!;
    }
  };
  for (const node of byDepth.slice(1).flat())
    shorter[node] = step(shorter[parent[node]!]!, char[node]!);
  // The longest name still looked for that ends at `node`. Paths are shortened as they are walked.
  const jump = shorter.slice();
  const nameEndingAt = (node: number) => {
    let to = node;
    while (to !== 0 && nameAt[to] === undefined) to = jump[to]!;
    for (let at = node; at !== to;) {
      const next = jump[at]!;
      jump[at] = to;
      at = next;
    }
    return to;
  };

  const found = new Map<string, K[]>();
  for (const [key, typed] of entries) {
    const words = fold(typed.slice(0, SEARCH_MAX));
    const text = words.join('');
    const wordStart = new Uint8Array(text.length + 1);
    let size = 0;
    for (const word of words) {
      wordStart[size] = 1;
      size += word.length;
    }
    wordStart[size] = 1;
    let node = 0;
    for (let end = 1; end <= size; end += 1) {
      node = step(node, text.charCodeAt(end - 1));
      let match = nameEndingAt(node);
      if (match === 0) continue;
      let next = end;
      while (wordStart[next] === 0 && next < end + 3) next += 1;
      if (next < end + 3 && NAME_ENDINGS.has(text.slice(end, next))) continue;
      for (; match !== 0; match = nameEndingAt(shorter[match]!)) {
        const name = nameAt[match]!;
        if (name.length < ANYWHERE && wordStart[end - name.length] === 0) continue;
        const holders = found.get(name);
        if (holders === undefined) found.set(name, [key]);
        else if (holders[0] !== key) {
          holders.push(key);
          nameAt[match] = undefined;
        }
      }
    }
  }
  return found;
}

interface Indexed {
  profile: MatchProfile;
  codes: Set<string>;
  /** Those that are certainly this customer's: stored ones, or the only code typed, when it cannot be a
   * phone or a year. `KH0600 Lan (con KH0592)` has two, one of them somebody else's. */
  sureCodes: Set<string>;
  /** Every number typed here, which may be a code: never evidence, only a conflict. */
  numbers: TypedNumber[];
  /** Phones typed here, also in `full_name`: likewise. */
  typedPhones: Set<string>;
  /** Phones the spa typed in an alias: evidence for a row. */
  phones: Set<string>;
  /** Those and the ones in `full_name`: another phone is a sign of another person. */
  anyPhones: Set<string>;
  hasCode: boolean;
  /** Where the given name is looked for. */
  readings: Reading[];
  /** Whole names the spa typed, lower case with diacritics. */
  names: Set<string>;
  /** Those and the name the customer chose on Zalo: it counts, but anyone can choose any name. */
  allNames: Set<string>;
}

function index(profile: MatchProfile): Indexed {
  const { fullName, displayName, customerCode, mergedCodes } = profile;
  const stored = customerCode === null ? mergedCodes : [customerCode, ...mergedCodes];
  const aliases = profile.aliases.map(read);
  const full = fullName === null ? [] : [read(fullName)];
  const trusted = profile.selfNamed ? aliases : [...aliases, ...full];
  const display = displayName === null ? [] : [read(displayName)];
  const phones = aliases.flatMap((a) => a.phones);
  const typed = aliases.flatMap((a) => a.codes.filter((c) => c.whole));
  const codes = new Set([...typed.map((c) => c.key), ...stored.map(codeKey)]);
  return {
    profile,
    codes,
    sureCodes: new Set([
      ...(codes.size === 1 ? typed.filter((c) => !c.nameLike).map((c) => c.key) : []),
      ...stored.map(codeKey),
    ]),
    numbers: [...stored, ...profile.aliases, fullName ?? ''].flatMap(numbersIn),
    typedPhones: new Set([...aliases, ...full].flatMap((r) => r.phones)),
    phones: new Set(phones),
    anyPhones: new Set([...phones, ...[...full, ...display].flatMap((f) => f.phones)]),
    // Any other digit the spa typed may be a code in a shape not known here: when in doubt, it is one.
    hasCode:
      stored.length > 0 ||
      [...profile.aliases, fullName ?? ''].some((v) => /\d/u.test(v.replace(PLAIN_PHONE, ' '))),
    readings: aliases.length > 0 ? aliases : full.length > 0 ? full : display,
    names: new Set(trusted.flatMap((r) => r.names)),
    allNames: new Set([...aliases, ...full, ...display].flatMap((r) => r.names)),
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
  const prefixOf = (code: string) => fold(/^\P{Nd}*/u.exec(code)![0]).join('');
  const prefixes = new Set(rows.flatMap((r) => (r.code === null ? [] : [prefixOf(r.code)])));
  // Who typed a number after the letters of a code of this file (`592 kh`), and who typed it after
  // no letters or others (`592`). Two are as good as all; built once, so a row costs one look-up.
  const byNumber = new Map<string, string[]>();
  const addHolder = (key: string, id: string) => {
    const ids = byNumber.get(key) ?? [];
    if (ids.length < 2 && ids[0] !== id) byNumber.set(key, [...ids, id]);
  };
  const byTypedPhone = new Map<string, Set<string>>();
  const byPhone = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  for (const [id, p] of byId) {
    for (const code of p.codes) put(byCode, code, id);
    for (const { value, lead } of p.numbers) {
      if (lead === '' || !prefixes.has(lead)) addHolder(value, id);
      if (lead === '' && prefixes.has('')) addHolder(`${value} `, id);
      for (let i = 0; i < lead.length; i += 1) {
        const prefix = lead.slice(i);
        if (prefixes.has(prefix)) addHolder(`${value} ${prefix}`, id);
      }
    }
    for (const phone of p.typedPhones) put(byTypedPhone, phone, id);
    for (const phone of p.phones) put(byPhone, phone, id);
  }
  for (const [phone, id] of phoneOwners) if (byId.has(id)) put(byPhone, phone, id);

  const twiceCode = repeated(rows.map((r) => (r.code === null ? null : codeKey(r.code))));
  const twicePhone = repeated(rows.map((r) => r.phone));
  const names = new Map(rows.map((r) => [r, rowName(r)]));
  const nameOf = (row: MatchRow) => names.get(row)!.join(' ');
  const keys = rows
    .map((r) => fold(nameOf(r)))
    .filter((k) => k.length > 1 && k.length <= NAME_WORDS);
  const wanted = new Set(keys.map((k) => k.join(' ')));
  const firsts = new Set(keys.map((k) => k[0]!));
  // A namesake, here or in the file, is anyone whose name CONTAINS the row's: the words around it
  // may be anything.
  for (const [id, p] of byId)
    for (const name of new Set([...p.allNames].map((n) => fold(n).join(' '))))
      for (const key of wantedIn(name, wanted, firsts)) put(byName, key, id);
  const twiceName = repeated(
    rows.flatMap((r) => [
      ...new Set(
        [r.name, spaced(r.name), nameOf(r)].flatMap((n) => [
          ...wantedIn(fold(n).join(' '), wanted, firsts),
        ]),
      ),
    ]),
  );
  const no = (row: MatchRow, reason: CustomerMatchReason, hint: string | null = null) =>
    ({ row: row.row, outcome: 'unmatched', reason, hintCustomerId: hint }) as const;

  const searched = new Set(keys.map((k) => k.join('')));
  const everyone = holdersOfNames(
    profiles.flatMap((p) =>
      [...p.aliases, p.fullName, p.displayName].flatMap((n) =>
        n === null ? [] : [[p.id, n] as const],
      ),
    ),
    searched,
  );
  const file = holdersOfNames(
    rows.map((r) => [r, r.name] as const),
    searched,
  );

  /** The code's number: all its digits, and its last part (`KH0592-2`, `KH-2026-000001`). */
  const valuesOf = (code: string) => {
    const runs = code.match(/\d+/gu) ?? [];
    const last = runs.filter((r) => r.length > 2).at(-1);
    return new Set([runs.join(''), ...(last === undefined ? [] : [last])].map(plain));
  };
  const sameLetters = (lead: string, prefix: string) =>
    prefix === '' ? lead === '' : lead.endsWith(prefix);
  /** Two of those who may hold the code of the row, or all when fewer: its number after the same
   * letters. `strict` false: after anything but the letters of another kind of code in this file. */
  const holders = (row: MatchRow, strict: boolean): string[] => {
    if (row.code === null) return [];
    const prefix = prefixOf(row.code);
    return [...valuesOf(row.code)].flatMap((value) => [
      ...(byNumber.get(`${value} ${prefix}`) ?? []),
      ...(strict ? [] : (byNumber.get(value) ?? [])),
    ]);
  };
  const holdsCode = (row: MatchRow, id: string): boolean => {
    if (row.code === null) return false;
    const [prefix, values] = [prefixOf(row.code), valuesOf(row.code)];
    return byId.get(id)!.numbers.some((n) => values.has(n.value) && sameLetters(n.lead, prefix));
  };
  const others = (ids: Iterable<string> | undefined, id: string) => {
    for (const other of ids ?? []) if (other !== id) return true;
    return false;
  };
  const phoneElsewhere = (row: MatchRow, id: string) =>
    row.phone !== null && others(byTypedPhone.get(row.phone), id);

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
    const codeHolders = [...codeIds, ...holders(row, true)];
    if (
      phoneIds.length === 1 &&
      codeHolders.length > 0 &&
      !codeHolders.includes(id) &&
      !holdsCode(row, id)
    )
      return no(row, 'code_phone_conflict');
    if (phoneIds.length === 0 && others(codeHolders, id)) return no(row, 'code_many');
    if (phoneElsewhere(row, id))
      return no(row, phoneIds.length === 1 ? 'phone_many' : 'code_phone_conflict');
    const given = rowGiven(row);
    const rowWords = new Set(fold(nameOf(row)));
    const { readings, sureCodes } = byId.get(id)!;
    // One customer with this phone or this code is enough, whatever the name (owner 26/12/2026).
    if (phoneIds.length === 1)
      return { row: row.row, outcome: 'matched', matchedBy: 'phone_name', customerId: id };
    if (code === null || !sureCodes.has(code)) {
      // The code may be somebody else's: the name must agree. The same whole name always does.
      const whole = rowSoleName(row).join(' ');
      const sameName =
        (whole.includes(' ') && readings.some((r) => r.wholeFor(code).join(' ') === whole)) ||
        (given !== undefined && readings.some((r) => confirms(r.wordsFor(code), given, rowWords)));
      if (!sameName) return no(row, 'name_mismatch', id);
    }
    return { row: row.row, outcome: 'matched', matchedBy: 'code_name', customerId: id };
  };

  const customerOf = (r: MatchResult | undefined) =>
    r?.outcome === 'matched' ? r.customerId : null;
  const first = rows.map(strong);
  const claimed = new Set(first.map(customerOf));

  const many = (row: MatchRow, ids: Iterable<string>): MatchResult => ({
    ...no(row, 'name_many'),
    candidateIds: [...new Set(ids)].sort().slice(0, CUSTOMER_MATCH_CANDIDATES_MAX),
  });

  /** The whole name, only where nothing else was found. */
  const byUniqueName = (row: MatchRow): MatchResult => {
    const parts = fold(nameOf(row));
    const key = parts.join(' ');
    const ids = byName.get(key);
    if (parts.length < 2 || parts.length > NAME_WORDS || ids === undefined)
      return no(row, 'not_found');
    if (ids.size > 1) return many(row, ids);
    if (twiceName.has(key)) return no(row, 'name_duplicate_in_file');
    const id = [...ids][0]!;
    const found = byId.get(id)!;
    // A stored phone is another one: the row's own would have matched above.
    const otherPhone =
      row.phone !== null &&
      (found.profile.hasPhone || [...found.anyPhones].some((p) => p !== row.phone));
    const elsewhere = others(holders(row, false), id) || phoneElsewhere(row, id);
    if (found.hasCode || otherPhone || elsewhere) return no(row, 'name_conflict', id);
    // `Nga 2` is the second Nga, `Hoa - Lan` two people.
    const unclear = rowGiven(row) === undefined;
    if (claimed.has(id) || unclear || !found.names.has(nameOf(row)))
      return no(row, 'name_only', id);
    const holding = everyone.get(parts.join('')) ?? [];
    if (others(holding, id)) return many(row, [id, ...holding]);
    if (file.get(parts.join(''))?.some((r) => r !== row)) return no(row, 'name_duplicate_in_file');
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
