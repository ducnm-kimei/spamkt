import { PRODUCT_UNITS_MAX } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  conversionHint,
  toCreateBody,
  toUpdateBody,
  validateProductForm,
  type ProductForm,
} from '../lib/inventory/product-form';

const valid: ProductForm = {
  code: 'VT01',
  name: 'Tinh chất',
  category: 'Da',
  kind: 'consumable',
  baseUnit: 'ống',
  units: [{ name: 'hộp', factor: '10' }],
  salePrice: '',
};

describe('product form model', () => {
  it.each([
    ['code', 0, false],
    ['code', 1, true],
    ['code', 40, true],
    ['code', 41, false],
    ['name', 0, false],
    ['name', 1, true],
    ['name', 200, true],
    ['name', 201, false],
    ['category', 0, true],
    ['category', 60, true],
    ['category', 61, false],
    ['baseUnit', 0, false],
    ['baseUnit', 1, true],
    ['baseUnit', 20, true],
    ['baseUnit', 21, false],
  ] as const)('checks %s at length %i', (field, length, accepted) => {
    const errors = validateProductForm({ ...valid, [field]: 'a'.repeat(length) });
    expect(!errors[field]).toBe(accepted);
  });

  it.each([0, 1, 20, 21])('checks conversion unit name length %i', (length) => {
    const errors = validateProductForm({
      ...valid,
      units: [{ name: 'a'.repeat(length), factor: '1' }],
    });
    expect(!errors['units.0.name']).toBe(length >= 1 && length <= 20);
  });

  it.each(['0', '0.000000', '-1', 'abc', '1.0000001', '1e2', '100000000'])(
    'rejects factor %s',
    (factor) => {
      expect(
        validateProductForm({ ...valid, units: [{ name: 'hộp', factor }] })['units.0.factor'],
      ).toBe('unitFactor');
    },
  );

  it.each(['1', '0.000001', '99999999.999999', '10.123456'])(
    'accepts exact factor %s',
    (factor) => {
      expect(validateProductForm({ ...valid, units: [{ name: 'hộp', factor }] })).toEqual({});
    },
  );

  it.each([
    {
      units: [
        { name: 'HỘP', factor: '1' },
        { name: ' hộp ', factor: '2' },
      ],
    },
    { units: [{ name: ' ỐNG ', factor: '1' }] },
  ])('rejects duplicate trimmed unit names, including the base unit', ({ units }) => {
    expect(validateProductForm({ ...valid, units }).units).toBe('unitDuplicate');
  });

  it('caps conversion rows at PRODUCT_UNITS_MAX', () => {
    const units = Array.from({ length: PRODUCT_UNITS_MAX + 1 }, (_, n) => ({
      name: `u${n}`,
      factor: '1',
    }));
    expect(validateProductForm({ ...valid, units: units.slice(0, PRODUCT_UNITS_MAX) })).toEqual({});
    expect(validateProductForm({ ...valid, units }).units).toBe('unitsMax');
  });

  it('trims fields without converting decimal strings to numbers', () => {
    expect(
      toCreateBody({
        ...valid,
        code: ' VT01 ',
        name: ' Tinh chất ',
        category: ' Da ',
        units: [{ name: ' hộp ', factor: ' 10.000001 ' }],
      }),
    ).toEqual({
      code: 'VT01',
      name: 'Tinh chất',
      category: 'Da',
      kind: 'consumable',
      baseUnit: 'ống',
      units: [{ name: 'hộp', factor: '10.000001' }],
    });
    expect(toCreateBody({ ...valid, category: '  ' })).not.toHaveProperty('category');
  });

  it('updates mutable fields with expectedVersion and the complete replacement unit set', () => {
    expect(toUpdateBody(valid, 7)).toEqual({
      expectedVersion: 7,
      name: valid.name,
      category: 'Da',
      baseUnit: 'ống',
      salePriceVnd: null,
      units: valid.units,
    });
    expect(toUpdateBody({ ...valid, category: '', units: [] }, 8)).toEqual({
      expectedVersion: 8,
      name: valid.name,
      category: null,
      baseUnit: 'ống',
      salePriceVnd: null,
      units: [],
    });
    expect(toUpdateBody(valid, 7)).not.toHaveProperty('code');
    expect(toUpdateBody(valid, 7)).not.toHaveProperty('kind');
  });

  it('maps a retail sale price into create and update bodies', () => {
    const retail: ProductForm = { ...valid, kind: 'retail', salePrice: '150000' };
    expect(toCreateBody(retail)).toMatchObject({ salePriceVnd: 150000 });
    expect(toUpdateBody(retail, 7)).toMatchObject({ salePriceVnd: 150000 });
  });

  it('omits a blank create price and clears the price on update', () => {
    const retail: ProductForm = { ...valid, kind: 'retail' };
    expect(toCreateBody({ ...retail, salePrice: '  ' })).not.toHaveProperty('salePriceVnd');
    expect(toUpdateBody({ ...retail, salePrice: '' }, 7)).toHaveProperty('salePriceVnd', null);
    expect(toUpdateBody({ ...retail, salePrice: '   ' }, 7)).toHaveProperty('salePriceVnd', null);
  });

  it('ignores sale price text for consumables', () => {
    const consumable: ProductForm = { ...valid, kind: 'consumable', salePrice: '150000' };
    expect(toCreateBody(consumable)).not.toHaveProperty('salePriceVnd');
    expect(toUpdateBody(consumable, 7)).toHaveProperty('salePriceVnd', null);
  });

  it.each(['-1', '1.5', 'abc', '2147483648'])('rejects retail sale price %s', (salePrice) => {
    expect(validateProductForm({ ...valid, kind: 'retail', salePrice }).salePrice).toBe(
      'salePrice',
    );
  });

  it('accepts the maximum retail sale price and a blank price', () => {
    expect(validateProductForm({ ...valid, kind: 'retail', salePrice: '2147483647' })).toEqual({});
    expect(validateProductForm({ ...valid, kind: 'retail', salePrice: '' })).toEqual({});
  });

  it('builds a conversion hint without floating point arithmetic', () => {
    expect(conversionHint({ name: ' hộp ', factor: ' 10 ' }, ' ống ')).toBe('1 hộp = 10 ống');
  });
});
