// S7-14b: pure row rules of the customer import (no DB): first failing rule wins, in-file phone
// duplicates keep the first row, ambiguous names are refused, and formulas stay literal text.
import { describe, expect, it } from 'vitest';
import {
  buildNameMap,
  type ImportContext,
  importKey,
  parseImportRow,
  planImport,
} from '../../src/modules/customer/import/import-rows.js';
import type { XlsxCell, XlsxCellKind, XlsxRow } from '../../src/platform/xlsx/read.js';

const BRANCH = '0198b0f0-0000-7000-8000-0000000000b1';
const VIP = '0198b0f0-0000-7000-8000-0000000000c1';
const NEW = '0198b0f0-0000-7000-8000-0000000000c2';
const ctx: ImportContext = {
  branchesByName: new Map([[importKey('Cơ sở Quận 1'), BRANCH]]),
  tagsByName: new Map([
    [importKey('VIP'), VIP],
    [importKey('Mới'), NEW],
  ]),
  today: '2026-11-28',
};

type Fields = {
  name?: string;
  phone?: string;
  birth?: string | XlsxCell;
  gender?: string;
  tags?: string;
  branch?: string;
};
const cell = (value: string | XlsxCell | undefined): XlsxCell =>
  typeof value === 'object'
    ? value
    : value === undefined || value === ''
      ? { text: '', kind: 'empty' }
      : { text: value, kind: 'text' };
const row = (fields: Fields = {}, rowNumber = 2): XlsxRow => {
  const f = {
    name: 'Nguyễn Thị Lan',
    phone: '0912345678',
    birth: '15/03/1990',
    gender: 'Nữ',
    tags: '',
    branch: 'Cơ sở Quận 1',
    ...fields,
  };
  return {
    rowNumber,
    cells: [f.name, f.phone, f.birth, f.gender, f.tags, f.branch].map(cell),
  };
};
const typed = (text: string, kind: XlsxCellKind): XlsxCell => ({ text, kind });
const codeOf = (fields: Fields) => {
  const result = parseImportRow(row(fields), ctx);
  return result.ok ? 'ok' : result.code;
};

describe('parseImportRow (S7-14b)', () => {
  it('accepts a full valid row with two tags', () => {
    expect(parseImportRow(row({ tags: 'VIP, Mới' }), ctx)).toEqual({
      ok: true,
      value: {
        fullName: 'Nguyễn Thị Lan',
        e164: '+84912345678',
        birthDate: '1990-03-15',
        gender: 'female',
        tagIds: [VIP, NEW],
        branchId: BRANCH,
      },
    });
  });

  it('checks the name', () => {
    expect(codeOf({ name: '' })).toBe('name_required');
    expect(codeOf({ name: '   ' })).toBe('name_required');
    expect(codeOf({ name: 'a'.repeat(201) })).toBe('name_invalid');
    expect(codeOf({ name: '🙂'.repeat(200) })).toBe('ok');
  });

  it('normalizes phones and allows none', () => {
    const spaced = parseImportRow(row({ phone: '0912 345 678' }), ctx);
    expect(spaced.ok && spaced.value.e164).toBe('+84912345678');
    expect(codeOf({ phone: 'abc' })).toBe('phone_invalid');
    const empty = parseImportRow(row({ phone: '' }), ctx);
    expect(empty).toMatchObject({ ok: true, value: { e164: null } });
  });

  it('checks birth dates', () => {
    for (const birth of ['31/02/1990', '2999-01-01', '1899-12-31', '1990/03/15', 'hôm qua'])
      expect(codeOf({ birth })).toBe('birth_date_invalid');
    expect(codeOf({ birth: typed('32874.5', 'number') })).toBe('birth_date_invalid');
    expect(codeOf({ birth: typed('2999-01-01', 'date') })).toBe('birth_date_invalid');
    const iso = parseImportRow(row({ birth: '1990-03-15' }), ctx);
    expect(iso.ok && iso.value.birthDate).toBe('1990-03-15');
    const dated = parseImportRow(row({ birth: typed('1985-07-01', 'date') }), ctx);
    expect(dated.ok && dated.value.birthDate).toBe('1985-07-01');
    const empty = parseImportRow(row({ birth: '' }), ctx);
    expect(empty.ok && empty.value.birthDate).toBeNull();
    expect(codeOf({ birth: '28/11/2026' })).toBe('ok');
    expect(codeOf({ birth: '29/11/2026' })).toBe('birth_date_invalid');
  });

  it('reads an ISO datetime at exact midnight as its date', () => {
    for (const birth of ['1990-03-15T00:00:00', typed('1990-03-15T00:00:00', 'date')]) {
      const result = parseImportRow(row({ birth }), ctx);
      expect(result.ok && result.value.birthDate).toBe('1990-03-15');
    }
    for (const birth of ['1990-03-15T00:00:01', '1990-03-15T12:00:00', '1990-02-30T00:00:00'])
      expect(codeOf({ birth })).toBe('birth_date_invalid');
  });

  it('maps genders by key', () => {
    const male = parseImportRow(row({ gender: 'nam' }), ctx);
    expect(male.ok && male.value.gender).toBe('male');
    const other = parseImportRow(row({ gender: ' KHÁC ' }), ctx);
    expect(other.ok && other.value.gender).toBe('other');
    const none = parseImportRow(row({ gender: '' }), ctx);
    expect(none.ok && none.value.gender).toBe('unknown');
    expect(codeOf({ gender: 'x' })).toBe('gender_invalid');
  });

  it('resolves tags by key, dropping empty parts and repeats', () => {
    const tags = parseImportRow(row({ tags: ' vip,,VIP , ' }), ctx);
    expect(tags.ok && tags.value.tagIds).toEqual([VIP]);
    expect(codeOf({ tags: 'VIP, Không có' })).toBe('tag_unknown');
  });

  it('requires a known branch, one code for unknown and out of scope', () => {
    expect(codeOf({ branch: '' })).toBe('branch_required');
    expect(codeOf({ branch: 'Cơ sở Khác' })).toBe('branch_invalid');
    const keyed = parseImportRow(row({ branch: ' cơ sở quận 1 ' }), ctx);
    expect(keyed.ok && keyed.value.branchId).toBe(BRANCH);
  });

  it('rejects a name two different branches or tags share after normalization', () => {
    const OTHER = '0198b0f0-0000-7000-8000-0000000000b9';
    const ambiguous: ImportContext = {
      ...ctx,
      branchesByName: buildNameMap([
        { id: BRANCH, name: 'Cơ sở Quận 1' },
        { id: OTHER, name: ' cơ sở quận 1 ' },
      ]),
      tagsByName: buildNameMap([
        { id: VIP, name: 'VIP' },
        { id: NEW, name: 'vip' },
        { id: NEW, name: 'Mới' },
        { id: NEW, name: 'mới' },
      ]),
    };
    expect(parseImportRow(row({ tags: 'Mới' }), ambiguous).ok).toBe(false);
    expect(parseImportRow(row({ tags: 'Mới' }), ambiguous)).toEqual({
      ok: false,
      code: 'branch_invalid',
    });
    expect(parseImportRow(row({ tags: 'VIP' }), ambiguous)).toEqual({
      ok: false,
      code: 'tag_unknown',
    });
    const fine: ImportContext = {
      ...ambiguous,
      branchesByName: buildNameMap([{ id: BRANCH, name: 'Cơ sở Quận 1' }]),
    };
    const result = parseImportRow(row({ tags: 'mới' }), fine);
    expect(result.ok && result.value.tagIds).toEqual([NEW]);
  });

  it('reports the first failing rule', () => {
    expect(codeOf({ name: '', branch: '' })).toBe('name_required');
    expect(codeOf({ phone: 'abc', gender: 'x' })).toBe('phone_invalid');
  });

  it('keeps a formula-looking name as literal text', () => {
    const result = parseImportRow(row({ name: '=HYPERLINK("x")' }), ctx);
    expect(result.ok && result.value.fullName).toBe('=HYPERLINK("x")');
  });
});

describe('planImport (S7-14b)', () => {
  it('flags later in-file phone duplicates of valid rows', () => {
    const plan = planImport(
      [
        row({}, 2),
        row({ phone: '0987654321' }, 3),
        row({ phone: '' }, 4),
        row({ phone: '0912 345 678' }, 5),
        row({ phone: '' }, 6),
      ],
      ctx,
    );
    expect(plan.entries.map((e) => [e.row, e.result.ok ? 'ok' : e.result.code])).toEqual([
      [2, 'ok'],
      [3, 'ok'],
      [4, 'ok'],
      [5, 'phone_duplicate_file'],
      [6, 'ok'],
    ]);
    expect(plan.branchIds).toEqual([BRANCH]);
  });

  it('keeps the first row: an invalid first row still claims its phone', () => {
    const plan = planImport([row({ gender: 'Không rõ' }, 2), row({}, 3)], ctx);
    expect(plan.entries.map((e) => (e.result.ok ? 'ok' : e.result.code))).toEqual([
      'gender_invalid',
      'phone_duplicate_file',
    ]);
  });

  it('keeps an earlier-order error on a later duplicate row', () => {
    const plan = planImport([row({}, 2), row({ name: '' }, 3), row({ gender: 'x' }, 4)], ctx);
    expect(plan.entries.map((e) => (e.result.ok ? 'ok' : e.result.code))).toEqual([
      'ok',
      'name_required',
      'phone_duplicate_file',
    ]);
  });

  it('handles zero rows', () => {
    expect(planImport([], ctx)).toEqual({ entries: [], branchIds: [] });
  });

  it('lists only branches of valid rows', () => {
    const other = '0198b0f0-0000-7000-8000-0000000000b2';
    const two: ImportContext = {
      ...ctx,
      branchesByName: new Map([...ctx.branchesByName, [importKey('Cơ sở 2'), other]]),
    };
    const plan = planImport(
      [row({ branch: 'Cơ sở 2', name: '' }, 2), row({ phone: '0912345679' }, 3)],
      two,
    );
    expect(plan.branchIds).toEqual([BRANCH]);
  });
});
