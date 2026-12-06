import { minLevelsPutBodySchema, type MinLevelsPutBody } from '@spamkt/shared';
import { expect, it } from 'vitest';
import { buildMinLevelsBody } from '../lib/inventory/min-level-form';

type Draft = {
  warehouseId: string;
  levels: (Omit<MinLevelsPutBody['levels'][number], 'minQuantity'> & {
    key: string;
    minQuantity: string | null;
  })[];
};

const warehouseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const row = {
  key: 'edit',
  productId: productId.toUpperCase(),
  minQuantity: '1',
  expectedVersion: 0,
};
const draft = (levels: Draft['levels']): Draft => ({
  warehouseId: warehouseId.toUpperCase(),
  levels,
});

it.each([
  ['0', 0, '0.000'],
  [' .001 ', 0, '0.001'],
  ['0.001', 1, '0.001'],
  [' 12,4 ', 3, '12.400'],
  ['99999999999.999', 0, '99999999999.999'],
  [null, 1, null],
] as const)(
  'serializes minimum %s at version %i',
  async (minQuantity, expectedVersion, normalized) => {
    const input = draft([{ ...row, minQuantity, expectedVersion }]);
    const before = structuredClone(input);
    const result = await buildMinLevelsBody(input);
    expect(result).toStrictEqual({
      ok: true,
      body: { warehouseId, levels: [{ productId, expectedVersion, minQuantity: normalized }] },
    });
    if (typeof result === 'object' && result.ok)
      expect(minLevelsPutBodySchema.parse(result.body)).toEqual(result.body);
    expect(input).toStrictEqual(before);
  },
);

it.each([
  ' ',
  '',
  '-1',
  '+1',
  '1.2345',
  '100000000000',
  '1.000',
  '1.000.000',
  '1,2.3',
  '1 2',
  '1e2',
])('rejects invalid minimum %j without treating it as removal', async (minQuantity) => {
  expect(await buildMinLevelsBody(draft([{ ...row, minQuantity, expectedVersion: 1 }]))).toEqual({
    ok: false,
    errors: { 'edit.minQuantity': 'quantity' },
  });
});
it('cannot remove a minimum that has never existed', async () => {
  const result = await buildMinLevelsBody(draft([{ ...row, minQuantity: null }]));
  expect(result).toMatchObject({ ok: false });
  if (typeof result === 'object' && !result.ok) {
    expect(Object.entries(result.errors)).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([
          expect.stringMatching(/^edit\.(minQuantity|expectedVersion)$/),
          expect.stringMatching(/^(quantity|version)$/),
        ]),
      ]),
    );
  }
});
it.each([-1, 1.5])('rejects version %s', async (expectedVersion) => {
  expect(await buildMinLevelsBody(draft([{ ...row, expectedVersion }]))).toEqual({
    ok: false,
    errors: { 'edit.expectedVersion': 'version' },
  });
});
it.each([
  [{ ...draft([row]), warehouseId: 'bad' }, { warehouseId: 'warehouse' }],
  [draft([{ ...row, productId: 'bad' }]), { 'edit.productId': 'product' }],
  [draft([row, { ...row, key: 'next', productId }]), { 'next.productId': 'duplicateProduct' }],
] as const)('reports the invalid identifier at its draft path', async (input, errors) => {
  expect(await buildMinLevelsBody(input)).toMatchObject({ ok: false, errors });
});
it.each([0, 200, 201])('checks the batch boundary at %i levels', async (count) => {
  const levels = Array.from({ length: count }, (_, i) => ({
    ...row,
    key: String(i),
    productId: `bbbbbbbb-bbbb-4bbb-8bbb-${String(i).padStart(12, '0')}`,
  }));
  const result = await buildMinLevelsBody(draft(levels));
  if (count === 200)
    expect(result).toStrictEqual({
      ok: true,
      body: {
        warehouseId,
        levels: levels.map(({ productId }) => ({
          productId,
          minQuantity: '1.000',
          expectedVersion: 0,
        })),
      },
    });
  else
    expect(result).toEqual({ ok: false, errors: { levels: count ? 'tooManyLevels' : 'noLevels' } });
});
