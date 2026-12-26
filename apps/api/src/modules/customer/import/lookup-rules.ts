// What a phone lookup of an uploaded list means (segment-import-spec.md §3; owner 26/12/2026). Pure.
// The globalId is the most certain evidence, then the uid on the account that was asked, then the phone.
// A name never decides: without any of them the row is a new customer.

export interface FoundEvidence {
  /** Customers holding the globalId, the uid on the asked account, or (since the preview) the phone. */
  globalOwner: string | null;
  uidOwner: string | null;
  phoneOwner: string | null;
  /** The uid owner holds another globalId than the one found. */
  uidOwnerOtherGlobal: boolean;
  /** Of those: already matched by another row of the list. */
  claimed: ReadonlySet<string>;
}
export type FoundDecision =
  | { action: 'merge'; customerId: string; by: 'zalo_id' | 'phone_name' }
  | { action: 'review'; hint: string }
  | { action: 'create' };

export function decideFound(e: FoundEvidence): FoundDecision {
  const byId = e.globalOwner ?? e.uidOwner;
  // The owners of the ids are read back from the stored ids; only the phone's owner needs the hint.
  const hint = e.phoneOwner ?? byId;
  if (hint === null) return { action: 'create' };
  const holders = new Set([e.globalOwner, e.uidOwner, e.phoneOwner].filter((id) => id !== null));
  if (holders.size > 1 || (e.uidOwner !== null && e.uidOwnerOtherGlobal) || e.claimed.has(hint))
    return { action: 'review', hint };
  return { action: 'merge', customerId: hint, by: byId === null ? 'phone_name' : 'zalo_id' };
}
