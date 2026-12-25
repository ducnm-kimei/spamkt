// What a phone lookup of an uploaded list means (segment-import-spec.md §3; owner 25/12/2026). Pure.
// The globalId is the most certain evidence, then the uid on the account that was asked. A name
// decides only when no id is known, and only the Zalo name against stored Zalo names.

export interface FoundEvidence {
  /** Customers holding the globalId, the uid on the asked account, or (since the preview) the phone. */
  globalOwner: string | null;
  uidOwner: string | null;
  phoneOwner: string | null;
  /** The uid owner holds another globalId than the one found. */
  uidOwnerOtherGlobal: boolean;
  /** The Zalo name is known. */
  named: boolean;
  /** The file's name already fits several customers: without an id only a person can tell. */
  sharedName: boolean;
  /** Up to two customers with exactly that Zalo name, no globalId, and no uid on the account. */
  namesakes: readonly string[];
  /** Of all those: another code or phone than the row, or already matched by another row. */
  conflicting: ReadonlySet<string>;
}
export type FoundDecision =
  | { action: 'merge'; customerId: string; by: 'zalo_id' | 'zalo_name' }
  | { action: 'review'; hint: string | null }
  | { action: 'create' };

export function decideFound(e: FoundEvidence): FoundDecision {
  const byId = e.globalOwner ?? e.uidOwner;
  const holders = new Set([e.globalOwner, e.uidOwner, e.phoneOwner].filter((id) => id !== null));
  // The owners of the ids are read back from the stored ids; only the phone's owner needs the hint.
  if (holders.size > 1 || (e.uidOwner !== null && e.uidOwnerOtherGlobal))
    return { action: 'review', hint: e.phoneOwner ?? byId };
  if (byId !== null)
    return e.conflicting.has(byId)
      ? { action: 'review', hint: byId }
      : { action: 'merge', customerId: byId, by: 'zalo_id' };
  // Someone got this phone after the preview: their name was never compared.
  if (e.phoneOwner !== null) return { action: 'review', hint: e.phoneOwner };
  if (!e.named || e.sharedName) return { action: 'review', hint: null };
  const [namesake, another] = e.namesakes;
  if (namesake === undefined) return { action: 'create' };
  if (another !== undefined) return { action: 'review', hint: null };
  return e.conflicting.has(namesake)
    ? { action: 'review', hint: namesake }
    : { action: 'merge', customerId: namesake, by: 'zalo_name' };
}
