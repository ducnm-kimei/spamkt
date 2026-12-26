// customer-import-match-spec.md §3-§4: the pure rules of the match import. Invented names and phones.
import { CUSTOMER_MATCH_HEADERS } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  type MatchProfile,
  matchRows,
  type MatchRow,
  parseMatchRow,
} from '../../src/modules/customer/import/match-rules.js';
import type { XlsxRow } from '../../src/platform/xlsx/read.js';

const row = (n: number, code: string | null, name: string, phone: string | null = null) =>
  ({
    row: n,
    code,
    name,
    phone,
    address: null,
    birthDate: null,
    gender: null,
    warning: null,
    invalid: false,
  }) satisfies MatchRow;
const profile = (
  id: string,
  aliases: string[],
  more: Partial<MatchProfile> = {},
): MatchProfile => ({
  id,
  fullName: null,
  displayName: null,
  customerCode: null,
  hasPhone: false,
  aliases,
  selfNamed: false,
  mergedCodes: [],
  ...more,
});
/** `phone_name:a`, `not_found`, or `name_only:a` when a customer is suggested. */
const decide = (
  rows: MatchRow[],
  profiles: MatchProfile[],
  owners: [string, string][] = [],
): string[] =>
  matchRows(rows, profiles, new Map(owners)).map((r) =>
    r.outcome === 'matched'
      ? `${r.matchedBy}:${r.customerId}`
      : `${r.reason}${r.hintCustomerId ? `:${r.hintCustomerId}` : ''}`,
  );
const P1 = '+84835550001';
const P2 = '+84835550002';
/** The code is typed for `a`, who has another one too: the name decides, `code_name:a` or
 * `name_mismatch:a`. */
const named = (name: string, alias: string, code = /HA0592/u.test(alias) ? 'HA0592' : 'KH0592') =>
  decide(
    [row(2, code, name)],
    [
      profile('a', [alias.includes('0592') ? alias : `${alias} KH0592`], {
        customerCode: 'ZZ0001',
      }),
    ],
  );

describe('matchRows: code and phone', () => {
  it.each([
    ['KH0592', 'KH0592 Thu Trà'],
    ['kh 0592', 'Trà KH592'],
    ['KH592', 'tra kh-0592 vip'],
  ])('matches code %s with alias "%s" when the given name agrees', (code, alias) => {
    expect(decide([row(2, code, 'Nguyễn Thu Trà')], [profile('a', [alias])])).toEqual([
      'code_name:a',
    ]);
  });

  it('keeps the prefix: KH0592 is not LB0592', () => {
    expect(decide([row(2, 'KH0592', 'Nguyễn Thu Trà')], [profile('a', ['LB0592 Trà'])])).toEqual([
      'not_found',
    ]);
  });

  it('matches a stored customer_code, also one of another shape', () => {
    const a = profile('a', [], { customerCode: 'VIP-A/7', fullName: 'Lê Hoa' });
    expect(decide([row(2, 'vip-a/7', 'Lê Hoa')], [a])).toEqual(['code_name:a']);
  });

  it.each(['Trà 0835550001', 'Trà 835 550 001', 'Trà 0835.550.001', 'Trà +84835550001'])(
    'matches the phone in alias "%s"',
    (alias) => {
      expect(decide([row(2, null, 'Nguyễn Thu Trà', P1)], [profile('a', [alias])])).toEqual([
        'phone_name:a',
      ]);
    },
  );

  it('matches a stored phone, the name coming from the profile without an alias', () => {
    const a = profile('a', [], { fullName: 'Thu Trà', hasPhone: true });
    expect(decide([row(2, null, 'Nguyễn Thu Trà', P1)], [a], [[P1, 'a']])).toEqual([
      'phone_name:a',
    ]);
  });

  it('prefers the phone when code and phone agree', () => {
    expect(
      decide([row(2, 'KH0592', 'Trà', P1)], [profile('a', ['KH0592 Trà 0835550001'])]),
    ).toEqual(['phone_name:a']);
  });

  it('reports every uncertain case instead of matching', () => {
    const two = [profile('a', ['KH0592 Trà']), profile('b', ['Trà 0835550001'])];
    expect(decide([row(2, 'KH0592', 'Trà', P1)], two)).toEqual(['code_phone_conflict']);
    const code2 = [profile('a', ['KH0592 Trà']), profile('b', ['KH592 Trà'])];
    expect(decide([row(2, 'KH0592', 'Trà')], code2)).toEqual(['code_many']);
    const phone2 = [profile('a', ['Trà 0835550001']), profile('b', ['Trà 835550001'])];
    expect(decide([row(2, null, 'Trà', P1)], phone2)).toEqual(['phone_many']);
  });

  it('takes the phone or the code alone, whatever the name', () => {
    expect(decide([row(2, null, 'Trà', P1)], [profile('a', ['Hoaa 0835550001'])])).toEqual([
      'phone_name:a',
    ]);
    for (const alias of ['KH0592 Hoa', 'mẹ Trà KH 0592', 'KH0592', 'Bích Hoa kh592'])
      expect(decide([row(2, 'KH0592', 'Nguyễn Thu Trà')], [profile('a', [alias])])).toEqual([
        'code_name:a',
      ]);
    const stored = profile('a', [], { customerCode: 'KH0592', fullName: 'Hoa' });
    expect(decide([row(2, 'KH0592', 'Trà')], [stored])).toEqual(['code_name:a']);
    // The phone comes first; the beginning of a phone is no code.
    expect(
      decide([row(2, 'KH0592', 'Trà', P1)], [profile('a', ['KH0592 Hoa 0835550001'])]),
    ).toEqual(['phone_name:a']);
    expect(decide([row(2, 'KH0835', 'Trà')], [profile('a', ['KH 0835 550 001 Hoa'])])).toEqual([
      'name_mismatch:a',
    ]);
  });

  it('takes the phone when two customers have the code', () => {
    const two = [profile('a', ['KH0592 Lan 0835550001']), profile('b', ['KH0592 Hoa'])];
    expect(decide([row(2, 'KH0592', 'Hoa', P1)], two)).toEqual(['phone_name:a']);
    expect(decide([row(2, 'KH0592', 'Lan')], two)).toEqual(['code_many']);
  });

  it.each([
    ['KH0592', profile('a', ['KH0600 Lan (con KH0592)'])],
    ['KH0592', profile('a', ['Lan (con KH0592)'], { customerCode: 'KH0600' })],
    ['HA1985', profile('a', ['Ha 1985'])],
  ])('needs the name too when %s may not be the code of the customer', (code, a) => {
    expect(decide([row(2, code, 'Trần Mai')], [a])).toEqual(['name_mismatch:a']);
  });

  it('refuses every row of a code or phone repeated in the file', () => {
    const a = [profile('a', ['KH0592 Trà'])];
    expect(decide([row(2, 'KH0592', 'Trà'), row(3, 'kh592', 'Trà')], a)).toEqual([
      'duplicate_in_file',
      'duplicate_in_file',
    ]);
    expect(decide([row(2, 'KH0001', 'Trà', P1), row(3, 'KH0002', 'Hoa', P1)], a)).toEqual([
      'duplicate_in_file',
      'duplicate_in_file',
    ]);
  });

  it('refuses both rows that claim one customer', () => {
    const a = [profile('a', ['KH0592 Trà 0835550002'])];
    expect(decide([row(2, 'KH0592', 'Trà'), row(3, null, 'Trà', P2)], a)).toEqual([
      'customer_claimed_twice:a',
      'customer_claimed_twice:a',
    ]);
  });
});

describe('matchRows: unique name (owner rule 24/12/2026)', () => {
  const nga = row(2, 'KH0555', 'Nguyễn Thị Nga', P1);

  it.each([
    ['alias', profile('a', ['Nguyễn Thị Nga'])],
    ['full name', profile('a', ['chị Nga'], { fullName: 'Nguyễn Thị Nga' })],
  ])('matches the only customer of that name without a code (%s)', (_label, a) => {
    expect(decide([nga], [a, profile('b', ['KH0001 Hoa'])])).toEqual(['unique_name:a']);
  });

  it('counts every customer of that name, diacritics ignored, with or without a code', () => {
    const a = profile('a', ['Nguyễn Thị Nga']);
    expect(decide([nga], [a, profile('b', ['Nguyen Thi Nga'])])).toEqual(['name_many']);
    expect(decide([nga], [a, profile('b', ['KH1234 Nguyễn Thị Nga'])])).toEqual(['name_many']);
  });

  it.each([
    profile('a', ['KH1234 Nguyễn Thị Nga']),
    profile('a', ['LB0101 Nguyễn Thị Nga']),
    profile('a', ['K12 Nguyễn Thị Nga']),
    profile('a', ['Nguyễn Thị Nga'], { customerCode: 'KH1234' }),
    profile('a', ['Nguyễn Thị Nga 0835550002']),
    profile('a', ['Nguyễn Thị Nga'], { hasPhone: true }),
  ])('never matches a customer that has a code or another phone (%#)', (a) => {
    expect(decide([nga], [a])[0]).toMatch(/^(name_conflict:a|not_found)$/u);
  });

  it('needs the same diacritics, two words, and a name used once in the file', () => {
    expect(decide([nga], [profile('a', ['Nguyễn Thị Ngà'])])).toEqual(['name_only:a']);
    expect(decide([row(2, 'KH1', 'Nga')], [profile('a', ['Nga'])])).toEqual(['not_found']);
    expect(
      decide([nga, row(3, 'KH0556', 'Nguyễn Thị Nga')], [profile('a', ['Nguyễn Thị Nga'])]),
    ).toEqual(['name_duplicate_in_file', 'name_duplicate_in_file']);
  });

  it('never takes a customer that another row matched by phone', () => {
    const a = profile('a', ['Thu Trà 0835550002'], { fullName: 'Lê Thu Trà' });
    const rows = [row(2, null, 'Thu Trà', P2), row(3, 'KH0001', 'Lê Thu Trà')];
    expect(decide(rows, [a])).toEqual(['phone_name:a', 'name_only:a']);
  });
});

// Findings of the PR review: each one matched, or hid, the wrong person.
describe('matchRows: ambiguous aliases', () => {
  const nga = row(2, 'KH0555', 'Nguyễn Thị Nga');

  it.each([
    'KH - 0592 Nga',
    'Nga KH 05',
    'KH: 0592 Nga',
    'KH/0592 Nga',
    'KH#12 Nga',
    'mã 0592 Nga',
    '(KH) 0592 Nga',
    'K 0592 Nga',
    'KHVIP 0592 Nga',
    'KH  0592 Nga',
    'KH 1234567 Nga',
    'KH0592 120590 Nga',
    'KH 0592 120590 Nga',
    'KH0592 12.05.90 Nga',
  ])('never matches by name a customer whose alias may hold a code: %s', (alias) => {
    const a = profile('a', [alias], { displayName: 'Nguyễn Thị Nga' });
    expect(decide([nga], [a])).toEqual(['name_conflict:a']);
  });

  it('counts a customer whose name is followed by a year', () => {
    const two = [profile('a', ['Nguyễn Thị Nga 1985']), profile('b', ['Nguyễn Thị Nga'])];
    expect(decide([nga], two)).toEqual(['name_many']);
  });

  it.each(['KH0592 Nga 1985', 'KH0592 12.05.90 Nga', 'KH0592 Nga 0835550001'])(
    'still matches by code when a year, date or phone follows: %s',
    (alias) => {
      expect(decide([row(2, 'KH0592', 'Nguyễn Thị Nga')], [profile('a', [alias])])).toEqual([
        'code_name:a',
      ]);
    },
  );

  it('refuses two rows whose different names both belong to one customer', () => {
    const a = profile('a', ['Trần Bảo Ngọc'], { fullName: 'Nguyễn Thị Lan' });
    const rows = [row(2, 'KH0001', 'Nguyễn Thị Lan'), row(3, 'KH0002', 'Trần Bảo Ngọc')];
    expect(decide(rows, [a])).toEqual(['customer_claimed_twice:a', 'customer_claimed_twice:a']);
  });

  it.each([
    ['Lê Hoàng Anh', 'KH0592 anh Tuấn'],
    ['Nguyễn Linh Chi', 'KH0592 chị Hoa'],
    ['Nguyễn Linh Chi', 'KH0592 chi Hoa'],
    ['Lê Hoàng Anh', 'KH 0592 anh Tuấn'],
  ])('does not take a form of address for the given name: %s / %s', (name, alias) => {
    expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });

  it.each([
    ['Lê Hoàng Anh', 'KH0592 Anh'],
    ['Lê Hoàng Anh', 'KH0592 Hoàng Anh'],
    ['Nguyễn Linh Chi', 'KH0592 chị Chi'],
  ])('keeps a given name that looks like one: %s / %s', (name, alias) => {
    expect(named(name, alias)).toEqual(['code_name:a']);
  });

  it('sees a repeated name behind a code typed in the name column', () => {
    const rows = [row(2, 'KH0001', 'KH0001 Nguyễn Thị Nga'), row(3, 'KH0002', 'Nguyễn Thị Nga')];
    expect(decide(rows, [profile('a', ['Nguyễn Thị Nga'])])).toEqual([
      'name_duplicate_in_file',
      'name_duplicate_in_file',
    ]);
  });
});

// Second review: digits after letters may be a code, a phone or a year; every reading counts.
describe('matchRows: the same whole name', () => {
  it.each([
    ['Lê Uyên Thử', 'KH0592  Lê Uyên Thử ( con gái chị Lan )'],
    ['Lê Uyên Thử', 'KH0592 Lê Uyên Thử (bạn Hoa'],
    ['Lê Uyên Thử', 'chị Lê Uyên Thử [vợ anh Nam] KH0592'],
    ['Lê Uyên Thử (con chị Lan)', 'KH0592 Lê Uyên Thử (con gái chị Lan)'],
    ['Lê Thị Gái', 'KH0592 Lê Thị Gái'],
  ])('matches %s with "%s"', (name, alias) => {
    expect(named(name, alias)).toEqual(['code_name:a']);
  });

  it.each([
    ['Lê Uyên Thử', 'KH0592 chị Lan (con gái Lê Uyên Thử)'],
    ['Lê Uyên Thử', 'Lê Uyên Thử (con chị Lan KH0592)'],
    ['Lê Uyên Thử', 'KH0592 mẹ Lê Uyên Thử'],
    ['Lê Uyên Thử', 'KH0592 Lê Uyên Thử con chị Lan'],
    ['Lê Uyên Thử', 'KH0592 Lê Uyển Thư (con chị Lan)'],
    ['Lê Uyên Thử', 'KH0592 Lê Uyên - Thử (con chị Lan)'],
    ['Lê Uyên Thử 2', 'KH0592 Lê Uyên Thử (con chị Lan)'],
    ['Thử', 'KH0592 Thử (con chị Lan)'],
    ['Chị Thử', 'Uyên Thử KH0592'],
    ['Lê Uyên Thử', 'KH0592 (mẹ) Lê Uyên Thử'],
    ['Lê Uyên Thử', 'KH0592 Lê (mẹ) Uyên Thử'],
    ['Lê Uyên Thử (2)', 'KH0592 Lê Uyên Thử (con chị Lan)'],
    ['em gái Hoa', 'KH0592 chị gái Hoa'],
    ['em dâu Lan', 'KH0592 chị dâu Lan'],
  ])('still leaves %s / "%s" to a person', (name, alias) => {
    expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });
});

describe('matchRows: text with more than one reading', () => {
  const nga = row(2, 'KH0555', 'Nguyễn Thị Nga');

  it.each(['Mai0835.550.001', 'Mai0835 550 001', 'Mai-0835.550.001', 'Mai 0835.550.001'])(
    'reads the phone typed right after a short name: %s',
    (alias) => {
      const a = profile('a', [alias]);
      expect(decide([row(2, null, 'Lê Mai', P1)], [a])).toEqual(['phone_name:a']);
      const both = [a, profile('b', ['KH0592 Mai'])];
      expect(decide([row(2, 'KH0592', 'Lê Mai', P1)], both)).toEqual(['code_phone_conflict']);
    },
  );

  it.each(['KH 0592 120590 Nga', 'KH 0592 12.05.90 Nga', 'KH0592 12.05.90 Nga'])(
    'reads the code before a date: %s',
    (alias) => {
      const a = profile('a', [alias]);
      const r = row(2, 'KH0592', 'Nguyễn Thị Nga');
      expect(decide([r], [a])).toEqual(['code_name:a']);
      expect(decide([r], [a, profile('b', ['KH0592 Nga'])])).toEqual(['code_many']);
    },
  );

  it('counts namesakes behind a code stored in full_name, or a form of address', () => {
    const b = profile('b', ['Nguyễn Thị Nga']);
    for (const a of [
      profile('a', [], { fullName: 'KH1234 Nguyễn Thị Nga' }),
      profile('a', ['chị Nguyễn Thị Nga']),
      profile('a', ['KH0592 Nguyễn Thị Nga 1985']),
    ])
      expect(decide([nga], [a, b])).toEqual(['name_many']);
    expect(decide([nga], [profile('a', ['chị Nguyễn Thị Nga'])])).toEqual(['unique_name:a']);
  });

  it.each([
    ['HA0592', 'Nguyễn Thu Hà', 'HA0592 Tuấn'],
    ['HA0592', 'Nguyễn Thu Hà', 'HA0592'],
    ['KH0592', 'Nguyễn Linh Chi', 'KH0592 VIP chị Hoa'],
    ['KH0592', 'Nguyễn Minh Châu', 'KH0592 cháu Hoa'],
  ])('takes no code prefix or form of address for a name: %s %s / %s', (_code, name, alias) => {
    expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });

  it('sees another phone inside full_name', () => {
    const a = profile('a', [], { fullName: 'Nguyễn Thị Nga 0835550002' });
    expect(decide([row(2, null, 'Nguyễn Thị Nga', P1)], [a])).toEqual(['name_conflict:a']);
  });
});

// Third review, then every combination of the ways a spa writes a code, a phone and a name.
describe('matchRows: never the wrong person', () => {
  it.each([
    ['Nguyễn Linh Chi', 'KH0592 chị Hoa 1985'],
    ['Nguyễn Linh Chi', 'KH0592 chị Mai 0835 550 001'],
    ['Trần Vân Anh', 'KH0592 anh Nam 1990'],
    ['Nguyễn Thị Nga1985', 'KH0592 Nguyễn Thị Hoa'],
    ['Nguyễn Thị Nga-1985', 'KH0592 Nguyễn Thị Hoa'],
  ])('does not confirm %s with "%s"', (name, alias) => {
    expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });

  it.each([
    ['Lê Hoa', 'KH0592 Hoa 1985 vip'],
    ['Nguyễn Thị Nga1985', 'KH0592 Nga'],
    ['Nguyễn Thị Nga', 'Nguyễn Thị Nga 1985 KH0592'],
  ])('still confirms %s with "%s"', (name, alias) => {
    expect(named(name, alias)).toEqual(['code_name:a']);
  });

  it('reads forms of address in the file too', () => {
    const a = profile('a', ['Nguyễn Thị Nga']);
    expect(decide([row(2, 'KH0555', 'Chị Nguyễn Thị Nga')], [a])).toEqual(['unique_name:a']);
    expect(decide([row(2, 'KH0555', 'Chị Nga')], [profile('a', ['Chị Nga'])])).toEqual([
      'not_found',
    ]);
    const twice = [row(2, 'KH0555', 'Chị Nguyễn Thị Nga'), row(3, 'KH0556', 'Nguyễn Thị Nga')];
    expect(decide(twice, [a])).toEqual(['name_duplicate_in_file', 'name_duplicate_in_file']);
  });

  it('counts the code of a profile merged into this one', () => {
    const a = profile('a', ['Nguyễn Thị Nga'], { mergedCodes: ['KH0111'] });
    expect(decide([row(2, 'KH0555', 'Nguyễn Thị Nga')], [a])).toEqual(['name_conflict:a']);
    expect(decide([row(2, 'KH0111', 'Nguyễn Thị Nga')], [a])).toEqual(['code_name:a']);
  });

  it('only suggests a customer known by the name they gave themselves on Zalo', () => {
    const a = profile('a', [], { displayName: 'Nguyễn Thị Nga' });
    expect(decide([row(2, 'KH0555', 'Nguyễn Thị Nga')], [a])).toEqual(['name_only:a']);
    const b = profile('b', ['Nguyễn Thị Nga']);
    expect(decide([row(2, 'KH0555', 'Nguyễn Thị Nga')], [a, b])).toEqual(['name_many']);
  });

  it('only suggests a customer whose full name they typed themselves', () => {
    const a = profile('a', [], { fullName: 'Nguyễn Thị Nga', selfNamed: true, hasPhone: true });
    expect(decide([row(2, 'KH0555', 'Nguyễn Thị Nga')], [a])).toEqual(['name_only:a']);
  });

  it.each(['Nguyễn Thị Nga (Q7)', 'KH0001 Nguyễn Thị Nga vip', 'Em Nguyễn Thị Nga'])(
    'counts a namesake written with a note in the file: %s',
    (other) => {
      const file = [row(2, 'KH0555', 'Nguyễn Thị Nga'), row(3, 'KH0556', other)];
      expect(decide(file, [profile('a', ['Nguyễn Thị Nga'])])[0]).toBe('name_duplicate_in_file');
    },
  );

  it.each([
    ['Nguyễn Thị Hoa vip', 'KH0592 Lan vip'],
    ['Nguyễn Thị Hoa (Q1)', 'KH0592 Lan Q1'],
    ['Nguyễn Thị Hoa CS2', 'KH0592 Lan cs2'],
  ])('takes no shared note for a name: %s / %s', (name, alias) => {
    expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });

  it.each(['KH0592-2 Hoa', 'KH0592A Hoa', 'KH0592.1 Hoa'])(
    'never cuts a longer code: %s',
    (alias) => {
      const [result] = decide([row(2, 'KH0592', 'Nguyễn Thị Hoa')], [profile('a', [alias])]);
      expect(result).toBe('not_found');
    },
  );

  it.each(['KH0592Nguyễn Thị Hoa', 'KH0592-0835550001 Hoa', 'Nguyễn Thị HoaKH0592'])(
    'reads a code glued to the rest: %s',
    (alias) => {
      const [result] = decide([row(2, 'KH0592', 'Nguyễn Thị Hoa')], [profile('a', [alias])]);
      expect(result).toBe('code_name:a');
    },
  );

  it.each([
    ['Nguyễn Thị Chi', 'Nguyễn Thị Chinh 0835550002'],
    ['Trần Thị Hoa', 'Trần Thị Hoan 0835550002'],
    ['Lê Minh Kha', 'Lê Minh Khanh 0835550002'],
  ])('never takes a longer name for a shorter one: %s / %s', (name, other) => {
    for (const a of [profile('a', [other]), profile('a', [], { fullName: other, hasPhone: true })])
      expect(decide([row(2, 'KH0555', name)], [a])[0]).toMatch(
        /^(not_found|name_conflict:a|name_only:a)$/,
      );
  });

  it.each([
    ['Nguyễn Thị Ý', 'KH0592 Nguyễn Thị Lan'],
    ['Nguyễn Thị Như Ý', 'KH0592 Quỳnh Như'],
    ['Nguyễn Thị Mới', 'KH0592 Nguyễn Thị Lan'],
    ['Lê HoàN', 'KH0592 Hoa'],
    ['Nguyễn Thị Hoa Quận 1', 'KH0592 Lan quận 1'],
    ['Nguyễn Thị Hoa khách cũ', 'KH0592 Lan khách cũ'],
    ['Nguyễn Thị Hoa Q1', 'KH0592 Thị Q1'],
  ])('never steps back to an earlier word: %s / %s', (name, alias) => {
    expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });

  it('confirms a name of one letter', () => {
    const a = profile('a', ['KH0592 Như Ý']);
    expect(decide([row(2, 'KH0592', 'Nguyễn Như Ý')], [a])).toEqual(['code_name:a']);
  });

  it('counts a namesake typed with a stray capital', () => {
    const nga = row(2, 'KH0555', 'Nguyễn Thị Nga');
    const two = [profile('a', ['Nguyễn Thị Nga']), profile('b', ['KH0592 NguyễN Thị Nga'])];
    expect(decide([nga], two)).toEqual(['name_many']);
    expect(decide([nga, row(3, 'KH0556', 'NguyễN Thị Nga')], [two[0]!])[0]).toBe(
      'name_duplicate_in_file',
    );
  });

  it('lets a code that may be longer still raise a conflict', () => {
    const b = profile('b', ['KH0592VY']);
    const file = [row(2, 'KH0592', 'Lê Vy', P1)];
    expect(decide(file, [profile('a', ['KH0592 Vy']), b])).toEqual(['code_many']);
    expect(decide(file, [profile('a', ['Vy 0835550001']), b])).toEqual(['code_phone_conflict']);
  });

  it.each([
    'NguyễnThị Nga',
    'Nguyễn ThịNga',
    'KH0592 NguyễnThị Nga',
    'Nguyễn Thị NgaVIP',
    'Nguyễn Thị NgaQ7',
  ])('counts a namesake whose words run together: %s', (other) => {
    const nga = row(2, 'KH0777', 'Nguyễn Thị Nga');
    const a = profile('a', ['Nguyễn Thị Nga']);
    expect(decide([nga], [a, profile('b', [other])])).toEqual(['name_many']);
    expect(decide([nga, row(3, 'KH0778', other)], [a])[0]).toBe('name_duplicate_in_file');
  });

  it.each(['KH0592Vy', 'KH  0592 Vy', 'KH - 0592 Vy', 'KH: 0592 Vy', 'KH/0592 Vy', 'KH0592-2 Vy'])(
    'never gives a row to someone else when another customer may hold its code: %s',
    (alias) => {
      const file = [row(2, 'KH0592', 'Lê Thị Vy', P1)];
      const b = profile('b', [alias]);
      const inName = profile('b', [], { fullName: alias });
      for (const other of [b, inName]) {
        expect(decide(file, [profile('a', ['Lê Thị Vy']), other])).toEqual(['name_conflict:a']);
        expect(decide(file, [profile('a', ['KH0592 Vy']), other])).toEqual(['code_many']);
        expect(decide(file, [profile('a', ['Vy 0835550001']), other])).toEqual([
          'code_phone_conflict',
        ]);
      }
    },
  );

  it('never gives a row to someone else when another full_name holds its phone', () => {
    const b = profile('b', [], { fullName: 'Vy 0835550001' });
    const file = [row(2, 'KH0592', 'Lê Thị Vy', P1)];
    expect(decide(file, [profile('a', ['Lê Thị Vy']), b])).toEqual(['name_conflict:a']);
    expect(decide(file, [profile('a', ['KH0592 Vy']), b])).toEqual(['code_phone_conflict']);
  });

  it.each([
    ['Nguyen Van A', 'KH0592 a Tuấn'],
    ['Lê C', 'KH0592 c Hoa'],
    ['Nguyễn Thị Hoa nail', 'KH0592 Lan nail'],
    ['Lê Hoa', 'mẹ KH0592 Hoa'],
    ['Lê Hoa', 'KH0592 chồng chị Hoa'],
  ])('does not confirm %s with "%s"', (name, alias) => {
    expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });

  it.each(['KH0592–2 Hoa', 'KH0592 - 2 Hoa', 'KH0592(2) Hoa'])(
    'never cuts a longer code: %s',
    (alias) => {
      expect(decide([row(2, 'KH0592', 'Nguyễn Thị Hoa')], [profile('a', [alias])])).toEqual([
        'not_found',
      ]);
    },
  );

  it('stays fast on Zalo names full of codes', () => {
    const people = Array.from({ length: 300 }, (_, i) =>
      profile(String(i), [], { displayName: 'KH0592 '.repeat(285) }),
    );
    const started = process.cpuUsage();
    matchRows([row(2, 'KH0555', 'Nguyễn Thị Nga')], people, new Map());
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(2000); // was about 7 s
  }, 60_000);

  it('stays fast on names made to be slow', () => {
    const long = (i: number) =>
      Array.from({ length: 100 }, (_, k) => 'abcde'[(i + k) % 5]).join(' ');
    const people = Array.from({ length: 5000 }, (_, i) =>
      profile(String(i), [], { fullName: long(i) }),
    );
    const file = Array.from({ length: 5000 }, (_, i) =>
      row(i + 2, `KH${i + 1000}`, long(i).slice(0, 3 + 2 * (i % 99))),
    );
    const started = process.cpuUsage();
    matchRows(file, people, new Map());
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(5000); // was 52 s
  }, 60_000);

  const CODES = [
    '',
    'KH0592',
    'KH592',
    'kh 0592',
    'KH-0592',
    'KH.0592',
    'KH: 0592',
    'KH  0592',
  ].concat(['KH - 0592', 'K0592', 'KH05 92', '(KH0592)', 'KH0592 120590', 'KH 0592 12.05.90']);
  const PHONES = ['0835550001', '835550001', '+84835550001', '84 835 550 001', '0835 550 001']
    .concat(['083 555 0001', '083.555.0001', '0835.550.001', '0835-550-001', '0835 55 00 01'])
    .concat(['0835 - 550 - 001', '0835  550  001']);
  const NAMES = ['Hoa', 'chị Hoa', 'Hoa 1985', 'Thu Hoa vip', 'c Hoa'];
  const join = (...parts: string[]) => parts.filter((p) => p !== '').join(' ');

  // One code of the file, and every way another customer may carry it.
  const HELD: [string, string[]][] = [
    ['0592', ['0592', 'mã 0592', 'số 0592', 'KH 0592']],
    ['K0592', ['K0592', 'K 0592', 'k-0592', 'mã 0592', '0592']],
    ['KH12', ['KH12', 'KH 12', 'KH-012', 'kh12', '12']],
    ['KH05', ['KH 05', 'KH05', 'KH5', 'KH: 05']],
    ['KH0592A', ['KH0592A', 'KH0592', 'KH 0592 A']],
    ['KH1234567', ['KH1234567', 'KH 1234567', 'KH 1234 567']],
    [
      'KH0592',
      CODES.filter((c) => c !== '').concat(['mã 0592', 'KH số 0592', 'KH_0592', 'KH.592']),
    ],
  ];
  it.each(HELD)('never gives code %s to someone else, however it is written', (code, ways) => {
    const missed: string[] = [];
    for (const way of ways)
      for (const alias of [
        `${way} Vy`,
        `Vy ${way}`,
        `Vy${way}`,
        `${way}Vy`,
        `${way} Vy 0835550002`,
      ])
        for (const b of [profile('b', [alias]), profile('b', [], { fullName: alias })]) {
          const [result] = decide([row(2, code, 'Lê Thị Vy')], [profile('a', ['Lê Thị Vy']), b]);
          if (result?.endsWith(':a'))
            if (!result.startsWith('name_conflict')) missed.push(`${alias} => ${result}`);
        }
    expect(missed).toEqual([]);
  });

  it('still matches everyone when other branches use the same numbers', () => {
    const people = Array.from({ length: 1500 }, (_, i) => [
      profile(`k${i}`, [
        `KH${String(i + 100).padStart(4, '0')} Hoa 0835 ${String((i % 900) + 100)} 001`,
      ]),
      profile(`l${i}`, [`LB${String(i + 100).padStart(4, '0')} Hoa`]),
    ]).flat();
    const file = Array.from({ length: 1500 }, (_, i) => row(i + 2, `KH${i + 100}`, 'Lê Hoa'));
    expect(new Set(decide(file, people).map((r) => r.split(':')[0]))).toEqual(
      new Set(['code_name']),
    );
  });

  it.each([
    'nguyễnthị nga',
    'NGUYỄNTHỊ NGA',
    'Nguyễn Thịnga',
    'Nguyễn Thị Ngavip',
    'NGUYỄN THỊ NGAVIP',
    'nguyenthinga',
    'Nguyễn.Thị.Nga',
    'KH0592nguyenthinga0835550002',
  ])('counts a namesake written as %s', (other) => {
    const nga = row(2, 'KH0777', 'Nguyễn Thị Nga');
    const a = profile('a', ['Nguyễn Thị Nga']);
    expect(decide([nga], [a, profile('b', [other])])).toEqual(['name_many']);
    expect(decide([nga, row(3, 'KH0778', other)], [a])[0]).toBe('name_duplicate_in_file');
    const glued = row(2, 'KH0777', 'NguyễnThị Nga');
    expect(decide([glued], [a, profile('b', ['NguyễnThị Nga'])])).toEqual(['name_many']);
  });

  it('never confirms a name with an alias that names a relative', () => {
    const wrong: string[] = [];
    for (const who of [
      'mẹ',
      'Mẹ',
      'me',
      'má',
      'bố',
      'vợ',
      'vo',
      'chồng',
      'chong',
      'ck',
      'vk',
      'con',
      'bạn',
    ])
      for (const alias of [
        `KH0592 ${who} Hoa`,
        `${who} KH0592 Hoa`,
        `${who} Hoa KH0592`,
        `KH0592 ${who} Hoa 2015`,
        `KH0592 ${who} Hoa 0835 550 001`,
        `${who} Hoa 0835550001`,
      ]) {
        const [result] = named('Lê Hoa', alias);
        if (result !== 'name_mismatch:a') wrong.push(`${alias} => ${result}`);
      }
    expect(wrong).toEqual([]);
    expect(decide([row(2, 'KH0592', 'Vo Thi Hoa')], [profile('a', ['KH0592 Vo Thi Hoa'])])).toEqual(
      ['code_name:a'],
    );
  });

  it.each([
    ['Lê Thị Hoa', 'ox Hoa'],
    ['Lê Thị Hoa', 'bx Hoa'],
    ['Lê Thị Hoa', 'ông xã Hoa'],
    ['Lê Thị Hoa', 'ong xa Hoa'],
    ['Lê Thị Hoa', 'em gái Hoa'],
    ['Lê Thị Hoa', 'em trai Hoa'],
    ['Lê Thị Hoa', 'em chị Hoa'],
    ['Lê Thị Hoa', 'chị dâu Hoa'],
    ['Lê Thị Hoa', 'ny Hoa'],
    ['Lê Thị Hoa', 'người yêu Hoa'],
    ['Lê Thị Hoa', 'dì Hoa'],
    ['Lê Thị Hoa', 'cậu Hoa'],
    ['Lê Thị Hoa', 'người nhà Hoa'],
    ['Lê Thị Hoa', 'ba Hoa'],
    ['Lê Thị Hoa', 'bo Hoa'],
    ['Lê Thị Hoa', 'ban Hoa'],
    ['Lê Thị Hoa', 'cháu Hoa'],
    ['Võ Thị Hoa', 'vo chi Hoa'],
    ['Võ Thị Hoa', 'vo Hoa'],
    ['Trần Thị Lan', 'Hoa gt Lan'],
    ['Trần Thị Lan', 'Hoa (Lan giới thiệu)'],
    ['Trần Thị Lan', 'Hoa gioi thieu Lan'],
    ['Hoa vợ Tuấn', 'Tuấn'],
    ['Hoa vo Tuan', 'Tuan'],
    ['Hoa em Tuấn', 'Tuấn'],
    ['Lê Hoa, bx Tuấn', 'Tuấn'],
  ])('never takes %s for "%s"', (name, alias) => {
    for (const typed of [`KH0592 ${alias}`, `${alias} KH0592`, `${alias} 0835550001`])
      expect(named(name, typed), typed).toEqual(['name_mismatch:a']);
  });

  it.each([
    'KH0592 chị Hoa',
    'KH0592 Hoa vip',
    'khách Hoa KH0592',
    'KH0592 Thị Hoa 1985',
    'KH0592 Hoa em Lan',
    'c.Hoa KH0592',
  ])('still confirms Hoa with %s', (alias) => {
    expect(named('Lê Thị Hoa', alias)).toEqual(['code_name:a']);
  });

  it.each([
    'Hoa CK 0835 550 001',
    'HOA CK 0835.550.001',
    'ME 0835 550 001 Hoa',
    'BX 0835 550 001 Hoa',
    'NY 0835-550-001 Hoa',
    'LAN 0835 550 001 HOA',
    'bà nội Hoa 0835550001',
    'ông nội Hoa 0835 550 001',
    'ba noi Hoa 0835550001',
    'bà ngoại Hoa 0835550001',
    'Hoa gioi thieu Lan 0835550001',
    'vo Hoa vip 0835550001',
  ])('never takes the phone in "%s" for that of Hoa', (alias) => {
    for (const name of ['Lê Thị Hoa', 'Võ Thị Hoa'])
      expect(named(name, alias)).toEqual(['name_mismatch:a']);
  });

  it('confirms a name in capitals before a phone, or followed by a place', () => {
    for (const alias of ['HOA 0835 550 001', 'Hoa Hà Nội 0835550001'])
      expect(decide([row(2, 'KH0592', 'Lê Thị Hoa', P1)], [profile('a', [alias])])).toEqual([
        'phone_name:a',
      ]);
  });

  it.each(['Hoa - Lan', 'Hoa/Lan', 'Hoa nhà anh Lan', 'Hoa & Lan'])(
    'does not choose between %s',
    (name) => {
      expect(named(name, 'KH0592 Lan')).toEqual(['name_mismatch:a']);
    },
  );

  it('uses the name chosen on Zalo only when there is no other', () => {
    const a = (fullName: string | null) => profile('a', [], { fullName, displayName: 'Hoa' });
    const hoa = [row(2, null, 'Lê Hoa', P1)];
    expect(decide(hoa, [a('Trần Lan')], [[P1, 'a']])).toEqual(['phone_name:a']);
    expect(decide(hoa, [a(null)], [[P1, 'a']])).toEqual(['phone_name:a']);
  });

  it.each(['cháu Nguyễn Thị Nga', 'ba Nguyễn Thị Nga', 'vợ Nguyễn Thị Nga'])(
    'does not match a whole name with %s',
    (alias) => {
      const [result] = decide([row(2, 'KH0592', 'Nguyễn Thị Nga')], [profile('a', [alias])]);
      expect(result).toBe('name_only:a');
    },
  );

  it('does not take another name for a namesake', () => {
    const others = ['Lê Văn Anh', 'Nguyễn Văn Khoan'].map((n, i) => profile(`o${i}`, [n]));
    const file = [row(2, 'KH0592', 'Lê Văn An'), row(3, 'KH0593', 'Hồ An')];
    const mine = [profile('a', ['Lê Văn An']), profile('b', ['Hồ An'])];
    expect(decide(file, [...others, ...mine])).toEqual(['unique_name:a', 'unique_name:b']);
  });

  it('reads no code inside a phone typed with spaces', () => {
    const people = [profile('a', ['Lê Thị Vy']), profile('b', ['Mai 0835 550 001'])];
    expect(decide([row(2, 'KH0550', 'Lê Thị Vy')], people)).toEqual(['unique_name:a']);
  });

  it('tells codes with a shared part apart', () => {
    const code = (i: number) => `KH-2026-${String(i + 1).padStart(6, '0')}`;
    const people = Array.from({ length: 300 }, (_, i) =>
      profile(`p${i}`, [], { customerCode: code(i), fullName: 'Lê Hoa' }),
    );
    const file = people.map((_, i) => row(i + 2, code(i), 'Lê Hoa'));
    expect(decide(file, people)).toEqual(people.map((p) => `code_name:${p.id}`));
  });

  it('stays fast on names chosen to share a hash', () => {
    const hash = (s: string) => {
      let h = 0;
      for (const c of s) h = (Math.imul(h, 0x01000193) + c.charCodeAt(0)) | 0;
      return h;
    };
    const seen = new Map<number, string>();
    let pair: [string, string] | undefined;
    for (let i = 1; pair === undefined; i += 1) {
      let [s, n] = ['', Math.imul(i, 0x9e3779b1) >>> 0];
      for (let k = 0; k < 8; k += 1) {
        s += String.fromCharCode(97 + (n % 26));
        n = (Math.imul(n, 0x5bd1e995) + i) >>> 0;
      }
      const other = seen.get(hash(s));
      if (other !== undefined && other !== s) pair = [other, s];
      seen.set(hash(s), s);
    }
    // Every mix of the two blocks has the same hash: 2048 names of 88 letters.
    const [zero, one] = pair;
    const names = Array.from({ length: 2048 }, (_, i) => {
      const all = Array.from({ length: 11 }, (_x, k) => ((i >> k) & 1 ? one : zero)).join('');
      return `${all.slice(0, 44)} ${all.slice(44)}`;
    });
    expect(new Set(names.map((n) => hash(n.replace(' ', '')))).size).toBe(1);
    const people = Array.from({ length: 10_000 }, (_, i) => profile(String(i), [names[i % 2048]!]));
    const file = names.map((n, i) => row(i + 2, `KH${i + 1000}`, n));
    const started = process.cpuUsage();
    matchRows(file, people, new Map());
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(5000); // was over 40 s
  }, 60_000);

  it.each(['Nguyễn Thị Nga 2', 'Nguyễn - Thị Nga'])(
    'only suggests the one customer named like %s',
    (name) => {
      const a = profile('a', ['Nguyễn Thị Nga']);
      expect(decide([row(2, 'KH0592', name)], [a])).toEqual(['name_only:a']);
    },
  );

  const letters = (i: number) =>
    [...String(i).padStart(4, '0')].map((d) => 'bcdghklmnp'[Number(d)]).join('a');
  it.each<[string, (i: number) => MatchRow, (i: number) => string[]]>([
    [
      'numbers everyone has',
      (i) => row(i + 2, `${letters(i)}-123-x`, letters(i)),
      (i) => [`${letters(i)} ${'123 '.repeat(45)}`],
    ],
    [
      'a year everyone has',
      (i) => row(i + 2, `KH${i}-1985`, `Le ${letters(i)}`),
      (i) => [`Le ${letters(i)} 1985`],
    ],
    [
      'long names that begin alike',
      (i) => row(i + 2, `KH${i + 1000}`, `${'tranthi '.repeat(6)}${letters(i)}`),
      (i) => [`${'tranthi '.repeat(6)}${letters(i)}`, `${'tranthi '.repeat(9)}${letters(i)}`],
    ],
    [
      'names one letter off',
      (i) => row(i + 2, `KH${i + 1000}`, `${'ab'.repeat(20)} ${letters(i)}`),
      (i) => [`${'ab'.repeat(20)}${letters(i)}n`, `${'ab'.repeat(45)}n`],
    ],
    [
      'names inside one another',
      (i) => row(i + 2, `KH${i}`, i < 92 ? `bb ${'b'.repeat(i + 6)}` : 'b'.repeat(100)),
      () => ['b'.repeat(100), `${'b'.repeat(99)}a`],
    ],
    [
      'many letters before one number',
      (i) => row(i + 2, `${letters(i)}1`, `Le ${letters(i)}`, `+8483${5_000_000 + i}`),
      (i) => [
        Array.from({ length: 25 }, (_, k) => `${letters((i * 25 + k) % 10_000)}1`).join(' '),
        `Le 083${5_000_000 + i}`,
      ],
    ],
  ])(
    'stays fast with %s',
    (_, asRow, aliases) => {
      const people = Array.from({ length: 10_000 }, (_, i) => profile(String(i), aliases(i)));
      const file = Array.from({ length: 5000 }, (_, i) => asRow(i));
      const started = process.cpuUsage();
      matchRows(file, people, new Map());
      expect(process.cpuUsage(started).user / 1000).toBeLessThan(8000); // the first two never ended
    },
    60_000,
  );

  it.each(['0835/550/001', '0835,550,001', '0084835550001'])('reads phone %s', (phone) => {
    const file = [row(2, 'KH0592', 'Lê Thị Vy', P1)];
    expect(decide(file, [profile('a', ['Lê Thị Vy']), profile('b', [`Vy ${phone}`])])).toEqual([
      'phone_name:b',
    ]);
  });

  it('always sees the phone of another customer, whatever is written around it', () => {
    const missed: string[] = [];
    const file = [row(2, 'KH0777', 'Lê Mai', P1)];
    for (const code of CODES)
      for (const phone of PHONES)
        for (const name of NAMES)
          for (const alias of [
            join(code, phone, name),
            join(code, name, phone),
            join(name, code, phone),
            join(name, phone, code),
            join(phone, code, name),
          ]) {
            const [result] = decide(file, [profile('a', ['KH0777 Mai']), profile('b', [alias])]);
            if (result !== 'code_phone_conflict') missed.push(`${alias} => ${result}`);
          }
    expect(missed).toEqual([]);
  });

  it('always counts a namesake, whatever is written around the name', () => {
    const missed: string[] = [];
    const file = [row(2, 'KH0555', 'Nguyễn Thị Nga')];
    for (const code of CODES)
      for (const extra of ['', '1985', 'vip', ...PHONES])
        for (const name of [
          'Nguyễn Thị Nga',
          'chị Nguyễn Thị Nga',
          'c Nguyễn Thị Nga',
          'NGUYEN THI NGA',
        ])
          for (const alias of [
            join(code, name, extra),
            join(name, extra, code),
            join(extra, code, name),
            join(code, extra, name),
            `${name}${code}`,
          ]) {
            const [result] = decide(file, [
              profile('a', ['Nguyễn Thị Nga']),
              profile('b', [alias]),
            ]);
            if (result !== 'name_many') missed.push(`${alias} => ${result}`);
          }
    expect(missed).toEqual([]);
  });
});

describe('parseMatchRow', () => {
  const sheet = (...cells: string[]): XlsxRow => ({
    rowNumber: 2,
    cells: CUSTOMER_MATCH_HEADERS.map((_, i) => ({
      text: cells[i] ?? '',
      kind: cells[i] ? 'text' : 'empty',
    })),
  });
  const parse = (...cells: string[]) => parseMatchRow(sheet(...cells), '2026-12-24');

  it.each(['0835592000', '835592000', '835,592,000', '84835592000', '+84 835 592 000'])(
    'reads phone %s',
    (text) => {
      expect(parse('KH0592', 'Trà', text)).toMatchObject({ phone: '+84835592000', warning: null });
    },
  );

  it.each(['1234567', '19001234', '0592'])('accepts the numeric code %s', (code) => {
    expect(parse(code, 'Trà')).toMatchObject({ code, invalid: false });
  });

  it('keeps no text of an invalid name', () => {
    expect(parse('KH0592', 'a '.repeat(150))).toMatchObject({ name: '', invalid: true });
  });

  it('reads the other columns', () => {
    expect(parse(' KH0592 ', ' Thu Trà ', '', '12 Bưởi', '01/02/1990', 'nữ')).toMatchObject({
      code: 'KH0592',
      name: 'Thu Trà',
      phone: null,
      address: '12 Bưởi',
      birthDate: '1990-02-01',
      gender: 'female',
      invalid: false,
    });
  });

  it('keeps a row with a bad phone or field but warns, and drops only that value', () => {
    expect(parse('KH0592', 'Trà', '12345')).toMatchObject({
      phone: null,
      warning: 'phone_invalid',
      invalid: false,
    });
    expect(parse('KH0592', 'Trà', '', '', '31/02/1990')).toMatchObject({
      birthDate: null,
      warning: 'field_invalid',
      invalid: false,
    });
  });

  it.each([
    ['KH0592', '', '0835592000'],
    ['', 'Trà', ''],
    ['', 'Trà', '12345'],
    ['0835592000', 'Trà', ''],
    ['835592000', 'Trà', ''],
    ['835,592,000', 'Trà', ''],
  ])('refuses code "%s", name "%s", phone "%s"', (...cells) => {
    expect(parse(...cells).invalid).toBe(true);
  });
});
