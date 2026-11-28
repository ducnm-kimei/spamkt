// S7-14b: the downloadable import template: the fixed header row and no data row.
import { CUSTOMER_IMPORT_HEADERS } from '@spamkt/shared';
import { writeXlsx } from '../../../platform/xlsx/write.js';

export async function customerImportTemplate(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of writeXlsx({
    sheetName: 'Khách hàng',
    headers: CUSTOMER_IMPORT_HEADERS,
    rows: [],
  }))
    chunks.push(Buffer.from(chunk as Uint8Array));
  return new Uint8Array(Buffer.concat(chunks));
}
