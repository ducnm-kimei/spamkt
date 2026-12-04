import { checkNormSet, normSetPutSchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  buildNormBody,
  type NormProduct,
  type NormLineDraft,
  type NormFormInput,
} from '../lib/inventory/norm-form';

const product = (n = 1): NormProduct => ({
  id: `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`,
  code: `VT-${n}`,
  name: 'Serum phục hồi',
  kind: 'consumable',
  status: 'active',
  baseUnit: 'ml',
});
const line = (overrides: Partial<NormLineDraft> = {}): NormLineDraft => ({
  key: 'row-1',
  product: product(),
  quantity: '2',
  ...overrides,
});
const form = (overrides: Partial<NormFormInput> = {}): NormFormInput => ({
  expectedVersion: 0,
  lines: [line()],
  confirmClear: false,
  ...overrides,
});

describe('buildNormBody', () => {
  it.each([0, 1, 50])(
    'accepts a whole set of %i unique products at version zero',
    async (count) => {
      const lines = Array.from({ length: count }, (_, n) =>
        line({ key: `row-${n}`, product: product(n + 1) }),
      );
      expect(await buildNormBody(form({ lines, confirmClear: count === 0 }))).toEqual({
        ok: true,
        body: {
          expectedVersion: 0,
          lines: lines.map((row) => ({ productId: row.product!.id, quantity: '2.000' })),
        },
      });
    },
  );

  it('rejects 51 lines without silently truncating the whole set', async () => {
    const lines = Array.from({ length: 51 }, (_, n) =>
      line({ key: `row-${n}`, product: product(n + 1) }),
    );
    expect(await buildNormBody(form({ lines }))).toEqual({
      ok: false,
      formError: 'tooManyLines',
      lineErrors: {},
    });
  });

  it.each([
    ['2', '2.000'],
    ['2.5', '2.500'],
    ['.001', '0.001'],
    [',001', '0.001'],
    ['0.500', '0.500'],
    [' 1,25 ', '1.250'],
    ['1,234', '1.234'],
    ['12345678901.001', '12345678901.001'],
    ['99999999999.999', '99999999999.999'],
  ])('normalizes %j to the exact base-unit decimal string %s', async (quantity, normalized) => {
    const input = form({ lines: [line({ quantity })] });
    expect(await buildNormBody(input)).toEqual({
      ok: true,
      body: {
        expectedVersion: 0,
        lines: [{ productId: product().id, quantity: normalized }],
      },
    });
    expect(input.lines[0]!.quantity).toBe(quantity);
  });

  it.each([
    '',
    ' ',
    '0',
    '0.000',
    '-1',
    '-0.001',
    '0.0001',
    '1.2345',
    '1,2345',
    '1.000',
    '12.345',
    '123.456',
    '1.234.567',
    '1,234,567',
    '1 000',
    '1.234,50',
    '1,234.50',
    '1e3',
    '+1',
    'NaN',
    'Infinity',
    '100000000000',
  ])('reports a row quantity error for invalid or ambiguous %j', async (quantity) => {
    expect(await buildNormBody(form({ lines: [line({ quantity })] }))).toEqual({
      ok: false,
      lineErrors: { 'row-1': 'quantity' },
    });
  });

  it.each([
    { label: 'missing product', product: null, error: 'product' },
    { label: 'invalid product ID', product: { ...product(), id: 'invalid' }, error: 'product' },
    { label: 'retail product', product: { ...product(), kind: 'retail' }, error: 'product' },
    {
      label: 'archived product',
      product: { ...product(), status: 'archived' },
      error: 'productArchived',
    },
  ] as const)(
    'reports $label at its row without dropping it',
    async ({ product: value, error }) => {
      expect(await buildNormBody(form({ lines: [line({ product: value })] }))).toEqual({
        ok: false,
        lineErrors: { 'row-1': error },
      });
    },
  );

  it.each(['same case', 'different UUID case'])(
    'rejects duplicate products with %s',
    async (kind) => {
      const first = { ...product(), id: '0190b2c0-abcd-7000-8000-000000000001' };
      const duplicate = { ...first, id: kind === 'same case' ? first.id : first.id.toUpperCase() };
      expect(
        await buildNormBody(
          form({
            lines: [
              line({ key: 'first', product: first }),
              line({ key: 'duplicate', product: duplicate }),
            ],
          }),
        ),
      ).toEqual({ ok: false, lineErrors: { duplicate: 'duplicateProduct' } });
    },
  );

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid expected version %s',
    async (expectedVersion) => {
      expect(await buildNormBody(form({ expectedVersion }))).toEqual({
        ok: false,
        formError: 'version',
        lineErrors: {},
      });
    },
  );

  it('requires explicit confirmation before clearing an existing recipe', async () => {
    expect(await buildNormBody(form({ expectedVersion: 7, lines: [] }))).toEqual({
      ok: false,
      formError: 'clearConfirmation',
      lineErrors: {},
    });
    expect(
      await buildNormBody(form({ expectedVersion: 7, lines: [], confirmClear: true })),
    ).toEqual({ ok: true, body: { expectedVersion: 7, lines: [] } });
  });

  it('keeps a historical archived row invalid until it is explicitly removed or replaced', async () => {
    const historical = line({
      key: 'historical',
      product: { ...product(2), status: 'archived' },
    });
    expect(await buildNormBody(form({ lines: [line(), historical] }))).toEqual({
      ok: false,
      lineErrors: { historical: 'productArchived' },
    });
    expect(await buildNormBody(form({ lines: [line()] }))).toEqual({
      ok: true,
      body: { expectedVersion: 0, lines: [{ productId: product().id, quantity: '2.000' }] },
    });
    expect(
      await buildNormBody(form({ lines: [line(), { ...historical, product: product(3) }] })),
    ).toEqual({
      ok: true,
      body: {
        expectedVersion: 0,
        lines: [
          { productId: product().id, quantity: '2.000' },
          { productId: product(3).id, quantity: '2.000' },
        ],
      },
    });
  });

  it('builds only the exact shared-schema PUT fields and preserves the draft version', async () => {
    const result = await buildNormBody(
      form({ expectedVersion: 7, confirmClear: true, lines: [line({ quantity: ' 0,125 ' })] }),
    );
    expect(result).toEqual({
      ok: true,
      body: { expectedVersion: 7, lines: [{ productId: product().id, quantity: '0.125' }] },
    });
    if (result.ok) {
      expect(normSetPutSchema.parse(result.body)).toEqual(result.body);
      expect(checkNormSet(result.body.lines)).toEqual({ ok: true });
    }
  });
});
