// segment-import-spec.md §3: who a looked-up phone belongs to.
import { describe, expect, it } from 'vitest';
import { decideFound, type FoundEvidence } from '../../src/modules/customer/import/lookup-rules.js';

const none: FoundEvidence = {
  globalOwner: null,
  uidOwner: null,
  phoneOwner: null,
  uidOwnerOtherGlobal: false,
  claimed: new Set(),
};
const decide = (over: Partial<FoundEvidence>) => decideFound({ ...none, ...over });

describe('decideFound', () => {
  it('joins the owner of the globalId, of the uid on the asked account, or of the phone', () => {
    const merge = { action: 'merge', customerId: 'a', by: 'zalo_id' };
    expect(decide({ globalOwner: 'a' })).toEqual(merge);
    expect(decide({ uidOwner: 'a' })).toEqual(merge);
    expect(decide({ globalOwner: 'a', uidOwner: 'a', phoneOwner: 'a' })).toEqual(merge);
    expect(decide({ phoneOwner: 'a' })).toEqual({ ...merge, by: 'phone_name' });
  });
  it('creates a customer when nobody has any of them', () => {
    expect(decide({})).toEqual({ action: 'create' });
  });
  it('asks a person when the evidence points at two people, or at one already in the list', () => {
    expect(decide({ globalOwner: 'a', uidOwner: 'b' })).toEqual({ action: 'review', hint: 'a' });
    // The ids are stored with the row, so the hint keeps the one who has the phone.
    expect(decide({ uidOwner: 'a', phoneOwner: 'b' })).toEqual({ action: 'review', hint: 'b' });
    expect(decide({ uidOwner: 'a', uidOwnerOtherGlobal: true })).toEqual({
      action: 'review',
      hint: 'a',
    });
    for (const over of [{ globalOwner: 'a' }, { uidOwner: 'a' }, { phoneOwner: 'a' }])
      expect(decide({ ...over, claimed: new Set(['a']) })).toEqual({ action: 'review', hint: 'a' });
  });
});
