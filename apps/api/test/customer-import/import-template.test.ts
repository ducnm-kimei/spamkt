// S7-14b: the downloadable template is the fixed header row and nothing else.
import { CUSTOMER_IMPORT_HEADERS } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { customerImportTemplate } from '../../src/modules/customer/import/import-template.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';

describe('customer import template (S7-14b)', () => {
  it('reads back with the import headers and zero rows', async () => {
    const template = await customerImportTemplate();
    expect(template).toBeInstanceOf(Uint8Array);
    expect(template.byteLength).toBeGreaterThan(0);
    await expect(readXlsx(template, { headers: CUSTOMER_IMPORT_HEADERS })).resolves.toEqual({
      rows: [],
    });
  });
});
