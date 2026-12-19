// S25-04: the downloadable product import template: the fixed header row and no data row.
import { PRODUCT_IMPORT_HEADERS } from '@spamkt/shared';
import { writeXlsx } from '../../../platform/xlsx/write.js';

export async function productImportTemplate(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of writeXlsx({
    sheetName: 'Sản phẩm',
    headers: PRODUCT_IMPORT_HEADERS,
    rows: [],
  }))
    chunks.push(Buffer.from(chunk as Uint8Array));
  return new Uint8Array(Buffer.concat(chunks));
}
