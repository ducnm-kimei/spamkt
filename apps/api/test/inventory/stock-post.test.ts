// S25-04c: pure tests of the stock document request hash shared by the manual post and the product
// import (no DB, no HTTP). The DB-backed replay behaviour is covered by stock-documents-http.test.ts.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { requestHash } from '../../src/modules/inventory/stock-post.js';

const USER = '0198B0F0-0000-7000-8000-0000000000A1';
const WH = '0198B0F0-0000-7000-8000-0000000000B1';
const WH_2 = '0198b0f0-0000-7000-8000-0000000000b2';
const PRODUCT = '0198B0F0-0000-7000-8000-0000000000C1';
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const body = {
  warehouseId: WH,
  reasonCode: 'opening_stock',
  note: 'Tồn đầu kỳ',
  lines: [
    {
      productId: PRODUCT,
      enteredUnit: 'hộp',
      enteredQuantity: '10.000',
      lotCode: '',
      unitCostVnd: 90000,
    },
  ],
};

describe('requestHash', () => {
  it('matches the canonical form with lowercased ids', () => {
    const expected = sha({
      u: USER.toLowerCase(),
      k: 'receipt',
      w: WH.toLowerCase(),
      d: null,
      r: 'opening_stock',
      n: 'Tồn đầu kỳ',
      l: [[PRODUCT.toLowerCase(), 'hộp', '10.000', '', null, 90000]],
    });
    expect(requestHash(USER, 'receipt', body)).toBe(expected);
  });

  it('hashes absent cost, expiry and lot as null / empty string', () => {
    const hash = requestHash(USER, 'receipt', {
      warehouseId: WH,
      lines: [{ productId: PRODUCT, enteredUnit: 'hộp', enteredQuantity: '1.000' }],
    });
    expect(hash).toBe(
      sha({
        u: USER.toLowerCase(),
        k: 'receipt',
        w: WH.toLowerCase(),
        d: null,
        r: null,
        n: null,
        l: [[PRODUCT.toLowerCase(), 'hộp', '1.000', '', null, null]],
      }),
    );
  });

  it('differs for another user, warehouse, kind or line order', () => {
    const base = requestHash(USER, 'receipt', body);
    expect(requestHash(USER.replace('A1', 'A2'), 'receipt', body)).not.toBe(base);
    expect(requestHash(USER, 'receipt', { ...body, warehouseId: WH_2 })).not.toBe(base);
    expect(requestHash(USER, 'disposal', body)).not.toBe(base);
    const other = { ...body.lines[0]!, productId: WH_2, enteredQuantity: '2.000' };
    const ab = { ...body, lines: [body.lines[0]!, other] };
    const ba = { ...body, lines: [other, body.lines[0]!] };
    expect(requestHash(USER, 'receipt', ab)).not.toBe(requestHash(USER, 'receipt', ba));
  });

  it('is case-insensitive on ids', () => {
    expect(requestHash(USER.toUpperCase(), 'receipt', body)).toBe(
      requestHash(USER.toLowerCase(), 'receipt', {
        ...body,
        warehouseId: WH.toLowerCase(),
        lines: [{ ...body.lines[0]!, productId: PRODUCT.toLowerCase() }],
      }),
    );
  });
});
