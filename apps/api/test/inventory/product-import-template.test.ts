// S25-04a: the downloadable product import template is the fixed header row and nothing else.
import { PRODUCT_IMPORT_HEADERS } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { productImportTemplate } from '../../src/modules/inventory/import/product-import-template.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';

describe('product import template (S25-04)', () => {
  it('reads back with the import headers and zero rows', async () => {
    const template = await productImportTemplate();
    expect(template).toBeInstanceOf(Uint8Array);
    expect(template.byteLength).toBeGreaterThan(0);
    await expect(readXlsx(template, { headers: PRODUCT_IMPORT_HEADERS })).resolves.toEqual({
      rows: [],
    });
  });
});
