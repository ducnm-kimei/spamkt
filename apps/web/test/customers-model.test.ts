// S3-18a; US-CUS-01; brainstorm §3.2; invariants 2, 7: the pure query of the customer list. The
// server scopes and validates (a search shorter than 2 characters is a 400, so it is never sent).
import { describe, expect, it } from 'vitest';
import { customerListQuery, CUSTOMERS_KEYS } from '../lib/customers/queries';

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
