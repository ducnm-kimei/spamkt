// Match import: the uploaded workbook as rows, and one decision over the tenant's current customers.
// Shared by the preview and the job, so both always decide by the same rules.
import * as shared from '@spamkt/shared';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import type { Tx } from '../../../platform/db/index.js';
import { XlsxError } from '../../../platform/xlsx/errors.js';
import { readXlsx, type XlsxRow } from '../../../platform/xlsx/read.js';
import { phoneBlindIndex } from '../customer-write.service.js';
import * as repo from './match-import.repository.js';
import { matchRows, type MatchProfile, type MatchResult, type MatchRow } from './match-rules.js';

/** Longer than any valid cell. A 17 KB file can hold 5,000 cells of 32,767 characters. */
const CELL_MAX = 1000;
const capped = (rows: readonly XlsxRow[]): XlsxRow[] =>
  rows.map((row) => ({
    ...row,
    cells: row.cells.map((c) =>
      c.kind !== 'empty' && c.text.length > CELL_MAX
        ? { ...c, text: c.text.slice(0, CELL_MAX) }
        : c,
    ),
  }));

/** Reads the template, also with the "Lý do" column a downloaded unmatched list has at the end. */
export async function readMatchFile(bytes: Uint8Array): Promise<XlsxRow[]> {
  return capped(await readRows(bytes));
}

async function readRows(bytes: Uint8Array): Promise<XlsxRow[]> {
  const headers = shared.CUSTOMER_MATCH_HEADERS;
  try {
    return (await readXlsx(bytes, { headers })).rows;
  } catch (error) {
    const extraColumn =
      error instanceof XlsxError &&
      error.reason === 'header_mismatch' &&
      error.column === headers.length + 1;
    if (!extraColumn) throw error;
    const all = [...headers, shared.CUSTOMER_MATCH_REASON_HEADER];
    const { rows } = await readXlsx(bytes, { headers: all });
    // A row whose only text is a reason is not a customer.
    return rows.filter((r) => r.cells.slice(0, headers.length).some((c) => c.kind !== 'empty'));
  }
}

/** E.164 -> blind index, for every phone of `rows`. */
export async function phoneIndexes(
  crypto: CryptoService,
  tx: Tx,
  tenantId: string,
  rows: readonly MatchRow[],
): Promise<Map<string, Buffer>> {
  const indexes = new Map<string, Buffer>();
  for (const { phone } of rows)
    if (phone !== null && !indexes.has(phone))
      indexes.set(phone, await phoneBlindIndex(crypto, tx, tenantId, phone));
  return indexes;
}

export async function decide(
  tx: Tx,
  rows: readonly MatchRow[],
  indexes: ReadonlyMap<string, Buffer>,
): Promise<{
  results: MatchResult[];
  profiles: Map<string, MatchProfile>;
  /** Blind index (hex) -> customer, as read for these results. */
  owners: Map<string, string>;
}> {
  const owners = await repo.phoneOwners(tx, [...indexes.values()]);
  const byPhone = new Map<string, string>();
  for (const [phone, index] of indexes) {
    const owner = owners.get(index.toString('hex'));
    if (owner !== undefined) byPhone.set(phone, owner);
  }
  const profiles = await repo.loadProfiles(tx);
  return {
    results: matchRows(rows, profiles, byPhone),
    profiles: new Map(profiles.map((p) => [p.id, p])),
    owners,
  };
}
