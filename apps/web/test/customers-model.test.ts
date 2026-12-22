// S3-18a; US-CUS-01; brainstorm §3.2; invariants 2, 7: the pure query of the customer list. The
// server scopes and validates (a search shorter than 2 characters is a 400, so it is never sent).
import { describe, expect, it } from 'vitest';
import { CUSTOMER_SOURCES } from '@spamkt/shared';
import messages from '../messages/vi.json';
import { customerListQuery, CUSTOMERS_KEYS } from '../lib/customers/queries';
import { customFieldValue, editBranchOptions, profilePatch } from '../lib/customers/model';
import type { Me } from '../lib/auth/use-me';

const ID = '0190b2c0-0000-7000-8000-000000000001';

it('labels every customer source, including the customer app', () => {
  expect(CUSTOMER_SOURCES).toContain('customer_app');
  const labels: Record<string, string> = messages.customers.source;
  for (const source of CUSTOMER_SOURCES) {
    expect(labels[source]?.trim(), `customers.source.${source}`).toBeTruthy();
  }
});

describe('customerListQuery', () => {
  it('asks for the first page of 30 with nothing else', () => {
    expect(customerListQuery({})).toEqual({ limit: 30 });
  });

  it.each([
    ['  a ', undefined],
    ['', undefined],
    ['   ', undefined],
    ['ab', 'ab'],
    ['  Lan  ', 'Lan'],
    ['\u{1F600}\u{1F600}', '\u{1F600}\u{1F600}'],
    ['\u{1F600}', undefined],
    ['x'.repeat(100), 'x'.repeat(100)],
    ['x'.repeat(101), undefined],
  ])('sends the search %j as %j', (q, sent) => {
    const query = customerListQuery({ q });
    expect(query.q).toBe(sent);
    expect('q' in query).toBe(sent !== undefined);
  });

  it('sends each filter under the name the API reads', () => {
    expect(
      customerListQuery({
        tagId: ID,
        source: 'zalo',
        tier: 'vip',
        stage: 'in_treatment',
        assigneeUserId: ID,
      }),
    ).toEqual({
      limit: 30,
      tagId: [ID],
      source: 'zalo',
      tier: 'vip',
      stage: 'in_treatment',
      assigneeUserId: ID,
    });
  });

  it('drops empty keys', () => {
    const query = customerListQuery({
      q: '',
      tagId: '',
      source: '',
      tier: '',
      stage: '',
      assigneeUserId: '',
    });
    expect(query).toEqual({ limit: 30 });
    expect(Object.keys(query)).toEqual(['limit']);
  });

  it('puts the cursor in only when there is one', () => {
    expect(customerListQuery({}, 'abc')).toEqual({ limit: 30, cursor: 'abc' });
    expect(customerListQuery({}, null)).toEqual({ limit: 30 });
  });
});

describe('CUSTOMERS_KEYS', () => {
  it('starts every key with customers', () => {
    expect(CUSTOMERS_KEYS.list({ q: 'ab' })).toEqual(['customers', 'list', { q: 'ab' }]);
  });
});

// S3-18b; US-CUS-01; brainstorm §3.3; invariants 2, 3: which branches the add dialog offers.
describe('editBranchOptions', () => {
  const A = { id: '0190b2c0-0000-7000-8000-000000000002', name: 'Cơ sở A' };
  const B = { id: '0190b2c0-0000-7000-8000-000000000003', name: 'Cơ sở B' };
  const scope = (over: Partial<Me['permissions'][string]>) => ({
    all: false,
    branchIds: [] as string[],
    assigned: false,
    own: false,
    ...over,
  });
  const meWith = (permissions: Me['permissions']) => ({ branches: [A, B], permissions }) as Me;

  it('offers every branch to an all-scope holder (the owner)', () => {
    expect(
      editBranchOptions(meWith({ 'customer.edit': scope({ all: true }) }), 'customer.edit'),
    ).toEqual([A, B]);
  });

  it('offers only the listed branches to a branch-scoped manager', () => {
    expect(
      editBranchOptions(meWith({ 'customer.edit': scope({ branchIds: [A.id] }) }), 'customer.edit'),
    ).toEqual([A]);
  });

  it.each([['assigned'], ['own']] as const)(
    'offers every branch of me to a %s-scope sale',
    (key) => {
      expect(
        editBranchOptions(meWith({ 'customer.edit': scope({ [key]: true }) }), 'customer.edit'),
      ).toEqual([A, B]);
    },
  );

  it('offers nothing without the permission or with an empty scope', () => {
    expect(editBranchOptions(meWith({}), 'customer.edit')).toEqual([]);
    expect(editBranchOptions(meWith({ 'customer.edit': scope({}) }), 'customer.edit')).toEqual([]);
    expect(
      editBranchOptions(meWith({ 'customer.view': scope({ all: true }) }), 'customer.edit'),
    ).toEqual([]);
  });

  it('asks for the permission it is given', () => {
    expect(
      editBranchOptions(
        meWith({ 'customer.clinical.note': scope({ branchIds: [B.id] }) }),
        'customer.clinical.note',
      ),
    ).toEqual([B]);
  });
});

// S3-18d: the edit body and the typed custom values.
const base = {
  version: 3,
  fullName: 'Nguyễn Thu Hà',
  birthDate: '1990-05-07',
  gender: 'female',
  address: '12 Lê Lợi',
  tier: 'loyal',
  stage: 'consulting',
  customFields: { skin_kind: 'dầu', vip_since: '2024-01-15' },
} as unknown as Parameters<typeof profilePatch>[0];
const same = {
  fullName: 'Nguyễn Thu Hà',
  birthDate: '1990-05-07',
  gender: 'female',
  address: '12 Lê Lợi',
  tier: 'loyal',
  stage: 'consulting',
  customFields: { skin_kind: 'dầu', vip_since: '2024-01-15' },
} as const;

describe('profilePatch', () => {
  it('is null when nothing changed', () => {
    expect(profilePatch(base, same)).toBeNull();
  });

  it('carries the version and only the keys that changed', () => {
    expect(profilePatch(base, { ...same, fullName: ' Thu Hà ' })).toEqual({
      version: 3,
      fullName: 'Thu Hà',
    });
    expect(profilePatch(base, { ...same, tier: 'vip', stage: 'dormant' })).toEqual({
      version: 3,
      tier: 'vip',
      stage: 'dormant',
    });
  });

  it('sends a new customer code and clears it with null', () => {
    expect(
      profilePatch({ ...base, customerCode: null } as typeof base, {
        ...same,
        customerCode: ' KH-09 ',
      }),
    ).toEqual({ version: 3, customerCode: 'KH-09' });
    expect(
      profilePatch({ ...base, customerCode: 'KH-09' } as typeof base, {
        ...same,
        customerCode: '  ',
      }),
    ).toEqual({ version: 3, customerCode: null });
  });

  it('clears a birth date and an address with null', () => {
    expect(profilePatch(base, { ...same, birthDate: '', address: '  ' })).toEqual({
      version: 3,
      birthDate: null,
      address: null,
    });
  });

  it('sends only the custom key that changed, null when cleared', () => {
    expect(
      profilePatch(base, { ...same, customFields: { ...same.customFields, skin_kind: 'khô' } }),
    ).toEqual({ version: 3, customFields: { skin_kind: 'khô' } });
    expect(
      profilePatch(base, { ...same, customFields: { ...same.customFields, vip_since: null } }),
    ).toEqual({ version: 3, customFields: { vip_since: null } });
    expect(profilePatch(base, { ...same, customFields: { never_set: null } })).toBeNull();
  });
});

describe('customFieldValue', () => {
  it.each([
    ['12', 12],
    ['-3.5', -3.5],
    ['', null],
  ])('number %j is %j', (raw, value) => {
    expect(customFieldValue({ type: 'number', options: null }, raw)).toEqual({ ok: true, value });
  });

  it.each(['1,5', 'abc', '1e3'])('number %j fails', (raw) => {
    expect(customFieldValue({ type: 'number', options: null }, raw)).toEqual({ ok: false });
  });

  it('takes a real day only', () => {
    const date = { type: 'date', options: null } as const;
    expect(customFieldValue(date, '2024-01-15')).toEqual({ ok: true, value: '2024-01-15' });
    expect(customFieldValue(date, '15/01/2024')).toEqual({ ok: false });
    expect(customFieldValue(date, '2024-13-45')).toEqual({ ok: false });
  });

  it('select must be one of the options', () => {
    const select = { type: 'select' as const, options: ['dầu', 'khô'] };
    expect(customFieldValue(select, 'dầu')).toEqual({ ok: true, value: 'dầu' });
    expect(customFieldValue(select, 'thường')).toEqual({ ok: false });
  });

  it('boolean is true or false', () => {
    const flag = { type: 'boolean', options: null } as const;
    expect(customFieldValue(flag, 'true')).toEqual({ ok: true, value: true });
    expect(customFieldValue(flag, 'false')).toEqual({ ok: true, value: false });
    expect(customFieldValue(flag, 'có')).toEqual({ ok: false });
  });

  it('text is trimmed and at most 500 characters', () => {
    const text = { type: 'text', options: null } as const;
    expect(customFieldValue(text, '  ab ')).toEqual({ ok: true, value: 'ab' });
    expect(customFieldValue(text, 'x'.repeat(501))).toEqual({ ok: false });
  });
});
