// S7-14b: the downloadable import template: the fixed header row and no data row.
import { CUSTOMER_IMPORT_HEADERS, CUSTOMER_MATCH_HEADERS } from '@spamkt/shared';
import { writeXlsx } from '../../../platform/xlsx/write.js';

export const customerImportTemplate = () => workbook(CUSTOMER_IMPORT_HEADERS, []);
/** Match import (customer-import-match-spec.md §3). */
export const customerMatchTemplate = () => workbook(CUSTOMER_MATCH_HEADERS, []);

/** A one-sheet workbook of text cells, whole in memory (at most 5,000 rows). */
export async function workbook(
  headers: readonly string[],
  rows: Iterable<readonly string[]>,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of writeXlsx({ sheetName: 'Khách hàng', headers, rows }))
    chunks.push(Buffer.from(chunk as Uint8Array));
  return new Uint8Array(Buffer.concat(chunks));
}
