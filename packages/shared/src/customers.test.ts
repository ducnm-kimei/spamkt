import { describe, expect, it } from 'vitest';
import { CUSTOMER_SETTINGS_ERROR_CODES, customFieldValuesSchema } from './customer-settings.ts';
import {
  CUSTOMER_DUPLICATES_MAX,
  CUSTOMER_ERROR_CODES,
  CUSTOMER_EXPORT_FIELDS,
  CUSTOMER_LOOKUP_MAX,
  CUSTOMER_PHONE_MAX,
  customerDuplicateListSchema,
  customerDuplicateSchema,
  customerDuplicateSideSchema,
  customerDuplicatesQuerySchema,
  customerListName,
  customerLookupBodySchema,
  customerLookupItemSchema,
  customerLookupSchema,
  customerPhoneBodySchema,
  createCustomerBodySchema,
  customerDetailSchema,
  customerExportRequestSchema,
  customerListItemSchema,
  customerListQuerySchema,
  customerListSchema,
  customerPhoneRevealBodySchema,
  customerPhoneRevealSchema,
  mergeCustomerBodySchema,
  updateCustomerBodySchema,
} from './customers.ts';
import { maskPhonesInText } from './inbox.ts';

const id = '019a0000-0000-7000-8000-000000000001';
const item = {
  id,
  name: 'Lan',
  avatarName: 'Lan',
  phone: '09xx xxx 678',
  avatarUrl: null,
  tags: [],
  source: 'manual',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-11-10T00:00:00.000Z',
  saleAssignees: [],
};
describe('customer list contracts', () => {
  it('accepts the customer app source filter', () => {
    expect(customerListQuerySchema.parse({ source: 'customer_app' }).source).toBe('customer_app');
  });
  it.each(['a', 'a'.repeat(101), '   ', 'ab\u0000', 'ab\ud800', 'ab\udc00'])(
    'rejects invalid q %j',
    (q) => {
      expect(customerListQuerySchema.safeParse({ q }).success).toBe(false);
    },
  );
  it('counts code points, trims and accepts the bounds', () => {
    expect(customerListQuerySchema.parse({ q: '  hong  ' }).q).toBe('hong');
    for (const q of ['ab', '😀'.repeat(100)]) {
      expect(customerListQuerySchema.parse({ q }).q).toBe(q);
    }
  });
  it('normalizes tag filters and bounds their raw length', () => {
    expect(customerListQuerySchema.parse({ tagId: id }).tagId).toEqual([id]);
    expect(customerListQuerySchema.parse({ tagId: [id, id] }).tagId).toEqual([id]);
    expect(customerListQuerySchema.safeParse({ tagId: Array(11).fill(id) }).success).toBe(false);
    expect(customerListQuerySchema.safeParse({ tagId: 'bad' }).success).toBe(false);
  });
  it.each([0, 51, 'abc', 1.5])('rejects limit %j', (limit) => {
    expect(customerListQuerySchema.safeParse({ limit }).success).toBe(false);
  });
  it('defaults to 30 and coerces a bounded integer', () => {
    expect(customerListQuerySchema.parse({}).limit).toBe(30);
    expect(customerListQuerySchema.parse({ limit: '50' }).limit).toBe(50);
  });
  it.each([{ branchIds: id }, { foo: 'x' }, { cursor: 'a'.repeat(201) }])('rejects %j', (query) => {
    expect(customerListQuerySchema.safeParse(query).success).toBe(false);
  });
  it('accepts only masked phones and strict, bounded responses', () => {
    expect(customerListItemSchema.parse(item)).toEqual(item);
    expect(customerListItemSchema.safeParse({ ...item, phone: '+84912345678' }).success).toBe(
      false,
    );
    expect(customerListItemSchema.safeParse({ ...item, extra: true }).success).toBe(false);
    // The DB does not cap tags or sale assignees: the output schema must not turn a busy customer into a 500.
    expect(
      customerListItemSchema.safeParse({
        ...item,
        tags: Array(101).fill({ id, name: 'VIP', color: 'rose' }),
        saleAssignees: Array(21).fill({ userId: id, name: 'Sale' }),
      }).success,
    ).toBe(true);
    expect(
      customerListSchema.safeParse({ items: Array(51).fill(item), nextCursor: null }).success,
    ).toBe(false);
  });
});

// S3-10b
const detail = {
  id,
  mergedFromId: null,
  version: 1,
  fullName: 'Lan',
  displayName: null,
  nickname: null,
  customerCode: null,
  phone: '09xx xxx 678',
  avatarUrl: null,
  birthDate: '1990-02-28',
  gender: 'female',
  address: null,
  source: 'zalo',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-11-10T00:00:00.000Z',
  updatedAt: '2026-11-10T00:00:00.000Z',
  assignees: [{ userId: id, name: 'Sale', kind: 'sale' }],
  tags: [{ id, name: 'VIP', color: 'rose', archived: true }],
  customFields: { note: 'x', count: 2, ok: true },
  identities: [
    { kind: 'zalo', id, channelAccountId: id, channelAccountName: null, zaloName: 'Lan' },
    { kind: 'phone', id, phone: '09xx xxx 678' },
  ],
  conversations: [
    {
      id,
      branchId: id,
      channelAccountId: id,
      status: 'open',
      lastMessageAt: '2026-11-10T00:00:00.000Z',
    },
  ],
  canEdit: false,
  canRevealPhone: true,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
};
describe('customer profile contracts', () => {
  it('accepts a masked profile', () => {
    expect(customerDetailSchema.parse(detail)).toEqual(detail);
  });
  it.each([
    ['full phone', { phone: '+84912345678' }],
    ['full identity phone', { identities: [{ kind: 'phone', id, phone: '0912345678' }] }],
    ['zalo uid', { identities: [{ ...detail.identities[0], value: 'uid' }] }],
    ['unknown key', { clinical: {} }],
    ['bad birth date', { birthDate: '1990-2-28' }],
    ['version 0', { version: 0 }],
    ['nested field value', { customFields: { a: { b: 1 } } }],
    [
      '31 custom fields',
      { customFields: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, 1])) },
    ],
  ])('rejects %s', (_, patch) => {
    expect(customerDetailSchema.safeParse({ ...detail, ...patch }).success).toBe(false);
  });
  it('reveal body is empty and reveal values are E.164', () => {
    expect(customerPhoneRevealBodySchema.safeParse({}).success).toBe(true);
    expect(customerPhoneRevealBodySchema.safeParse({ x: 1 }).success).toBe(false);
    const ok = { customerId: id, phones: [{ identityId: id, value: '+84912345678' }] };
    expect(customerPhoneRevealSchema.parse(ok)).toEqual(ok);
    for (const value of ['0912345678', '09xx xxx 678', '+0912345678'])
      expect(
        customerPhoneRevealSchema.safeParse({ ...ok, phones: [{ identityId: id, value }] }).success,
      ).toBe(false);
  });
});

// S3-10d: profile edit and manual creation bodies.
describe('customer edit and create contracts (S3-10d)', () => {
  const s = updateCustomerBodySchema;
  it('error codes are the same strings as the settings codes', () => {
    expect(CUSTOMER_ERROR_CODES).toEqual({
      CUSTOMER_MERGED: 'CUSTOMER_MERGED',
      VERSION_CONFLICT: 'VERSION_CONFLICT',
      PHONE_EXISTS: 'PHONE_EXISTS',
      PHONE_LIMIT_REACHED: 'PHONE_LIMIT_REACHED',
      CUSTOM_FIELD_INVALID: 'CUSTOM_FIELD_INVALID',
      MERGE_NOT_DUPLICATE: 'MERGE_NOT_DUPLICATE',
      MERGE_CROSS_BRANCH: 'MERGE_CROSS_BRANCH',
    });
    expect(CUSTOMER_ERROR_CODES.VERSION_CONFLICT).toBe(
      CUSTOMER_SETTINGS_ERROR_CODES.VERSION_CONFLICT,
    );
    expect(CUSTOMER_ERROR_CODES.CUSTOM_FIELD_INVALID).toBe(
      CUSTOMER_SETTINGS_ERROR_CODES.CUSTOM_FIELD_INVALID,
    );
  });
  it('update: version plus at least one field; trims, empty address is null', () => {
    expect(s.parse({ version: 1, fullName: '  Trần Văn Bình ' })).toEqual({
      version: 1,
      fullName: 'Trần Văn Bình',
    });
    expect(s.parse({ version: 1, customerCode: ' KH-001 ' })).toEqual({
      version: 1,
      customerCode: 'KH-001',
    });
    expect(s.parse({ version: 1, customerCode: '   ' })).toEqual({
      version: 1,
      customerCode: null,
    });
    expect(s.parse({ version: 1, customerCode: null })).toEqual({
      version: 1,
      customerCode: null,
    });
    expect(s.parse({ version: 2, address: '   ' })).toEqual({ version: 2, address: null });
    expect(s.parse({ version: 2, address: null, birthDate: null })).toEqual({
      version: 2,
      address: null,
      birthDate: null,
    });
    expect(
      s.parse({
        version: 3,
        birthDate: '1990-02-28',
        gender: 'female',
        tier: 'vip',
        stage: 'booked',
        customFields: { visits: 3, note: null, vip: true, since: '2020-01-01' },
      }).customFields,
    ).toEqual({ visits: 3, note: null, vip: true, since: '2020-01-01' });
    expect(s.parse({ version: 1, fullName: '😀'.repeat(200) }).fullName).toHaveLength(400);
  });
  it.each([
    ['only version', { version: 1 }],
    ['no version', { fullName: 'A' }],
    ['version 0', { version: 0, tier: 'vip' }],
    ['version 1.5', { version: 1.5, tier: 'vip' }],
    ['displayName', { version: 1, displayName: 'A' }],
    ['primaryBranchId', { version: 1, primaryBranchId: id }],
    ['phone', { version: 1, phone: '0912345678' }],
    ['source', { version: 1, source: 'manual' }],
    ['mergedIntoId', { version: 1, mergedIntoId: id }],
    ['blank name', { version: 1, fullName: '   ' }],
    ['null name', { version: 1, fullName: null }],
    ['51-char code', { version: 1, customerCode: 'a'.repeat(51) }],
    ['NUL in code', { version: 1, customerCode: 'a\u0000b' }],
    ['201 code points', { version: 1, fullName: 'a'.repeat(201) }],
    ['NUL in name', { version: 1, fullName: 'a\u0000b' }],
    ['lone surrogate', { version: 1, fullName: 'a\ud800' }],
    ['501 address', { version: 1, address: 'a'.repeat(501) }],
    ['birth date shape', { version: 1, birthDate: '1990-2-28' }],
    ['birth date not real', { version: 1, birthDate: '1990-02-30' }],
    ['birth date before 1900', { version: 1, birthDate: '1899-12-31' }],
    ['birth date in the future', { version: 1, birthDate: '2999-01-01' }],
    ['unknown gender', { version: 1, gender: 'x' }],
    ['unknown tier', { version: 1, tier: 'gold' }],
    ['unknown stage', { version: 1, stage: 'lost' }],
    ['nested custom value', { version: 1, customFields: { visits: { a: 1 } } }],
    ['bad custom key', { version: 1, customFields: { 'Bad Key': 1 } }],
    [
      '31 custom keys',
      {
        version: 1,
        customFields: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}x`, 1])),
      },
    ],
  ])('update rejects %s', (_, body) => {
    expect(updateCustomerBodySchema.safeParse(body).success).toBe(false);
  });
  it('create: fullName required, phone 1-32 chars', () => {
    expect(createCustomerBodySchema.parse({ fullName: ' Lan ', customerCode: ' KH-1 ' })).toEqual({
      fullName: 'Lan',
      customerCode: 'KH-1',
    });
    expect(
      createCustomerBodySchema.parse({
        fullName: 'Lan',
        phone: '0912 345 678',
        gender: 'female',
        birthDate: '1990-02-28',
        address: '',
      }),
    ).toEqual({
      fullName: 'Lan',
      phone: '0912 345 678',
      gender: 'female',
      birthDate: '1990-02-28',
      address: null,
    });
    for (const body of [
      {},
      { fullName: 'Lan', phone: '' },
      { fullName: 'Lan', phone: '1'.repeat(33) },
      { fullName: 'Lan', source: 'manual' },
      { fullName: 'Lan', displayName: 'x' },
      { fullName: 'Lan', customerCode: 'a'.repeat(51) },
      { fullName: 'Lan', tier: 'vip' },
      { fullName: 'Lan', stage: 'booked' },
      { fullName: 'Lan', customFields: {} },
    ])
      expect(createCustomerBodySchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
  });
  it('the custom field values shape matches customFieldValuesSchema', () => {
    const samples: unknown[] = [
      {},
      { visits: 1, note: 'x', vip: false, gone: null },
      { 'Bad Key': 1 },
      { a: 1 },
      { ab: [1] },
      Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}x`, 1])),
      Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}x`, 1])),
    ];
    for (const customFields of samples)
      expect(updateCustomerBodySchema.safeParse({ version: 1, customFields }).success).toBe(
        customFieldValuesSchema.safeParse(customFields).success,
      );
  });

  it('create body is strict and needs fullName', () => {
    expect(createCustomerBodySchema.safeParse({ fullName: 'A' }).success).toBe(true);
    expect(createCustomerBodySchema.safeParse({}).success).toBe(false);
    for (const extra of [
      { source: 'import' },
      { displayName: 'x' },
      { tier: 'vip' },
      { customFields: {} },
    ])
      expect(createCustomerBodySchema.safeParse({ fullName: 'A', ...extra }).success).toBe(false);
  });

  it.each([id, id.toUpperCase(), '0198a000-0000-7000-8000-000000000001', 'abc', null])(
    'create rejects the removed primaryBranchId key with value %j',
    (primaryBranchId) => {
      expect(createCustomerBodySchema.safeParse({ fullName: 'Lan', primaryBranchId }).success).toBe(
        false,
      );
    },
  );
});

describe('customer phone input (S3-11b)', () => {
  it('trims, requires a phone, and bounds the strict body', () => {
    expect(CUSTOMER_PHONE_MAX).toBe(5);
    expect(customerPhoneBodySchema.parse({ phone: ' 0912 345 678 ' })).toEqual({
      phone: '0912 345 678',
    });
    for (const body of [
      {},
      { phone: '' },
      { phone: ' ' },
      { phone: '1'.repeat(33) },
      { phone: '0912345678', kind: 'phone' },
      { phone: '0912345678', zalo: 'uid' },
    ])
      expect(customerPhoneBodySchema.safeParse(body).success).toBe(false);
    expect(customerPhoneBodySchema.safeParse({ phone: '1'.repeat(32) }).success).toBe(true);
    expect(CUSTOMER_ERROR_CODES.PHONE_LIMIT_REACHED).toBe('PHONE_LIMIT_REACHED');
  });
});

describe('customer merge input (S3-11e)', () => {
  const body = { mergedCustomerId: id, keptVersion: 1, mergedVersion: 3 };
  it('accepts the strict body and lower-cases the id', () => {
    expect(mergeCustomerBodySchema.parse(body)).toEqual(body);
    expect(mergeCustomerBodySchema.parse({ ...body, mergedCustomerId: id.toUpperCase() })).toEqual(
      body,
    );
  });
  it.each([
    {},
    { mergedCustomerId: id, keptVersion: 1 },
    { mergedCustomerId: id, mergedVersion: 1 },
    { ...body, mergedCustomerId: 'not-a-uuid' },
    { ...body, keptVersion: 0 },
    { ...body, mergedVersion: 1.5 },
    { ...body, keptVersion: '1' },
    { ...body, reason: 'phone' },
    { ...body, zaloUid: 'uid' },
  ])('rejects %j', (value) => {
    expect(mergeCustomerBodySchema.safeParse(value).success).toBe(false);
  });
});

describe('customer duplicates (S3-11f)', () => {
  const side = {
    id,
    name: 'Lan',
    phone: '09xx xxx 678',
    version: 1,
  };
  const pair = { reason: 'phone', customers: [side, { ...side, phone: null }] };
  it('query: an optional lower-cased customerId, nothing else', () => {
    expect(customerDuplicatesQuerySchema.parse({})).toEqual({});
    expect(customerDuplicatesQuerySchema.parse({ customerId: id.toUpperCase() })).toEqual({
      customerId: id,
    });
    for (const bad of [{ customerId: 'x' }, { customerId: [id, id] }, { limit: '5' }])
      expect(customerDuplicatesQuerySchema.safeParse(bad).success).toBe(false);
  });
  it('a pair of two masked sides, at most 50, strict', () => {
    expect(CUSTOMER_DUPLICATES_MAX).toBe(50);
    expect(customerDuplicateSchema.parse(pair)).toEqual(pair);
    expect(customerDuplicateListSchema.parse({ items: [pair] })).toEqual({ items: [pair] });
    const many = { items: Array.from({ length: 51 }, () => pair) };
    expect(customerDuplicateListSchema.safeParse(many).success).toBe(false);
    for (const bad of [
      { ...pair, reason: 'zalo' },
      { ...pair, customers: [side] },
      { ...pair, customers: [side, side, side] },
      { ...pair, customers: [{ ...side, phone: '0912345678' }, side] },
      { ...pair, customers: [{ ...side, phone: '+84912345678' }, side] },
      { ...pair, customers: [{ ...side, valueBidx: 'ab' }, side] },
      { ...pair, customers: [{ ...side, version: 0 }, side] },
      { ...pair, extra: 1 },
    ])
      expect(customerDuplicateSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe('customer responses omit primaryBranch (S15-07a, ADR 0003 M19)', () => {
  const side = {
    id,
    name: 'Lan',
    phone: '09xx xxx 678',
    version: 1,
  };
  const cases = [
    ['list item', customerListItemSchema, item],
    ['detail', customerDetailSchema, detail],
    ['duplicate side', customerDuplicateSideSchema, side],
  ] as const;
  it.each(cases)('%s accepts a response without primaryBranch', (_, schema, base) => {
    expect(schema.parse(base)).toEqual(base);
  });
  it.each(cases)('%s rejects the removed primaryBranch key', (_, schema, base) => {
    for (const primaryBranch of [null, { id, name: 'B' }, { id: null, name: null }])
      expect(schema.safeParse({ ...base, primaryBranch }).success).toBe(false);
  });
});

describe('customer exports omit primary_branch (S15-07b)', () => {
  it('does not publish the removed export field', () => {
    expect(CUSTOMER_EXPORT_FIELDS).not.toContain('primary_branch');
  });

  it('rejects a legacy client-selected field list', () => {
    expect(
      customerExportRequestSchema.safeParse({ fields: ['name', 'phone', 'primary_branch'] })
        .success,
    ).toBe(false);
  });
});

// S18-07a: the segment editor resolves up to 200 saved customer ids in one request.
describe('customer lookup contracts (S18-07a)', () => {
  const uuidAt = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const ids = (n: number) => Array.from({ length: n }, (_, i) => uuidAt(i + 1));
  it('body: 1-200 distinct ids, lower-cased', () => {
    expect(CUSTOMER_LOOKUP_MAX).toBe(200);
    expect(customerLookupBodySchema.parse({ ids: [id] })).toEqual({ ids: [id] });
    expect(customerLookupBodySchema.parse({ ids: [id.toUpperCase()] })).toEqual({ ids: [id] });
    expect(customerLookupBodySchema.parse({ ids: ids(200) }).ids).toHaveLength(200);
  });
  it.each([
    ['201 distinct', { ids: ids(201) }],
    ['empty', { ids: [] }],
    ['same uuid twice', { ids: [id, id] }],
    ['same uuid upper/lower', { ids: [id, id.toUpperCase()] }],
    ['non-uuid', { ids: ['x'] }],
    ['extra key', { ids: [id], x: 1 }],
    ['missing ids', {}],
  ])('body rejects %s', (_, body) => {
    expect(customerLookupBodySchema.safeParse(body).success).toBe(false);
  });
  it('response: id, name and masked phone only', () => {
    const item = { id, name: 'Lan', phone: '09xx xxx 678' };
    expect(customerLookupSchema.parse({ items: [item] })).toEqual({ items: [item] });
    expect(customerLookupItemSchema.parse({ ...item, phone: null })).toEqual({
      ...item,
      phone: null,
    });
    expect(
      customerLookupSchema.safeParse({ items: [{ ...item, phone: '0987654321' }] }).success,
    ).toBe(false);
    expect(customerLookupItemSchema.safeParse({ ...item, extra: 1 }).success).toBe(false);
    expect(customerLookupSchema.safeParse({ items: Array(201).fill(item) }).success).toBe(false);
  });
});

describe('customer avatarUrl (S26-02c)', () => {
  const signed = 'https://s.test/a?X-Amz-Expires=300';
  it.each([null, signed])('list item and detail accept avatarUrl %j', (avatarUrl) => {
    expect(customerListItemSchema.parse({ ...item, avatarUrl }).avatarUrl).toBe(avatarUrl);
    expect(customerDetailSchema.parse({ ...detail, avatarUrl }).avatarUrl).toBe(avatarUrl);
    expect(customerListSchema.parse({ items: [{ ...item, avatarUrl }], nextCursor: null })).toEqual(
      { items: [{ ...item, avatarUrl }], nextCursor: null },
    );
  });
  it.each([
    ['missing', undefined],
    ['javascript scheme', 'javascript:x'],
    ['ftp scheme', 'ftp://x'],
    ['not a URL', 'avatar.webp'],
  ])('rejects avatarUrl %s', (_, value) => {
    const itemRest: Record<string, unknown> = { ...item };
    delete itemRest.avatarUrl;
    const detailRest: Record<string, unknown> = { ...detail };
    delete detailRest.avatarUrl;
    const listBody = value === undefined ? itemRest : { ...item, avatarUrl: value };
    const detailBody = value === undefined ? detailRest : { ...detail, avatarUrl: value };
    expect(customerListItemSchema.safeParse(listBody).success).toBe(false);
    expect(customerDetailSchema.safeParse(detailBody).success).toBe(false);
  });
  it.each(['sourceUrl', 'storageKey'])('rejects an extra %s key', (key) => {
    expect(customerListItemSchema.safeParse({ ...item, [key]: 'x' }).success).toBe(false);
    expect(customerDetailSchema.safeParse({ ...detail, [key]: 'x' }).success).toBe(false);
  });
  it('the lookup item stays without an avatar', () => {
    const lookup = { id, name: 'Lan', phone: '09xx xxx 678' };
    expect(customerLookupItemSchema.parse(lookup)).toEqual(lookup);
    expect(customerLookupItemSchema.safeParse({ ...lookup, avatarUrl: null }).success).toBe(false);
  });
});

describe('customer code (S29-01)', () => {
  const parse = (customerCode: string) =>
    createCustomerBodySchema.safeParse({ fullName: 'A', customerCode }).success;

  it('accepts dated codes and refuses a code holding a phone', () => {
    expect(parse('KH-2026-000123')).toBe(true);
    expect(parse('202612220001')).toBe(true);
    expect(parse('KH-0000012345')).toBe(true);
    expect(parse('0912/345/678')).toBe(false);
    for (const code of [
      '(0912) 345 678',
      '0912 - 345 - 678',
      '0912_345_678',
      '0912  345 678',
      '0084912345678',
      '(+84) 912 345 678',
      '02812345678',
      'KH-02438251234',
      '+84 28 1234 5678',
    ]) {
      expect(parse(code), code).toBe(false);
    }
    expect(parse('KH-0912345678')).toBe(false);
    expect(parse('+84 912 345 678')).toBe(false);
  });
});

describe('customerListName (S35-01)', () => {
  it.each([
    ['Chị Lan', 'Nguyễn Lan', 'Lan Z', 'KH1', 'Chị Lan', 'Chị Lan'],
    [null, 'Nguyễn Lan', 'Lan Z', 'KH1', 'KH1 - Nguyễn Lan', 'Nguyễn Lan'],
    [null, null, 'Lan Z', 'KH1', 'KH1 - Lan Z', 'Lan Z'],
    [null, null, null, 'KH1', 'KH1', null],
    [null, 'Nguyễn Lan', 'Lan Z', null, 'Nguyễn Lan', 'Nguyễn Lan'],
    ['  ', '  ', 'Lan Z', '  ', 'Lan Z', 'Lan Z'],
    ['  ', null, '', '   ', null, null],
    [undefined, undefined, undefined, undefined, null, null],
  ])(
    'nickname %j, full %j, Zalo %j, code %j -> %j',
    (nickname, fullName, displayName, customerCode, label, baseName) => {
      expect(customerListName({ nickname, fullName, displayName, customerCode })).toEqual({
        label,
        baseName,
      });
    },
  );
  it('masks the name part and never the code', () => {
    const fullName = 'Lan 0901234567';
    const masked = maskPhonesInText(fullName);
    expect(masked).not.toContain('0901234567');
    expect(
      customerListName(
        { nickname: null, fullName, displayName: null, customerCode: 'KH4688' },
        maskPhonesInText,
      ),
    ).toEqual({ label: `KH4688 - ${masked}`, baseName: masked });
  });
});
