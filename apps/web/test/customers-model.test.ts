// S3-18a; US-CUS-01; brainstorm §3.2; invariants 2, 7: the pure query of the customer list. The
// server scopes and validates (a search shorter than 2 characters is a 400, so it is never sent).
import { describe, expect, it } from 'vitest';
import { customerListQuery, CUSTOMERS_KEYS } from '../lib/customers/queries';
import { editBranchOptions } from '../lib/customers/model';
import type { Me } from '../lib/auth/use-me';

const ID = '0190b2c0-0000-7000-8000-000000000001';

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
