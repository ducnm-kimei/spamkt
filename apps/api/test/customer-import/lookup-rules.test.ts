// segment-import-spec.md §3: who a looked-up phone belongs to.
import { describe, expect, it } from 'vitest';
import { decideFound, type FoundEvidence } from '../../src/modules/customer/import/lookup-rules.js';

const none: FoundEvidence = {
  globalOwner: null,
  uidOwner: null,
  phoneOwner: null,
  uidOwnerOtherGlobal: false,
  named: true,
  sharedName: false,
  namesakes: [],
  conflicting: new Set(),
};
const decide = (over: Partial<FoundEvidence>) => decideFound({ ...none, ...over });

describe('decideFound', () => {
  it('trusts the globalId first, then the uid of the asked account', () => {
    const merge = { action: 'merge', customerId: 'a', by: 'zalo_id' };
    expect(decide({ globalOwner: 'a' })).toEqual(merge);
    expect(decide({ uidOwner: 'a' })).toEqual(merge);
    expect(decide({ globalOwner: 'a', uidOwner: 'a', phoneOwner: 'a' })).toEqual(merge);
    // An id wins over any namesake, and needs no name.
    expect(decide({ globalOwner: 'a', namesakes: ['b', 'c'], named: false })).toEqual(merge);
  });
  it('asks a person when the evidence points at two people', () => {
    expect(decide({ globalOwner: 'a', uidOwner: 'b' })).toEqual({ action: 'review', hint: 'a' });
    // The ids are stored with the row, so the hint keeps the one who has the phone.
    expect(decide({ uidOwner: 'a', phoneOwner: 'b' })).toEqual({ action: 'review', hint: 'b' });
    expect(decide({ uidOwner: 'a', uidOwnerOtherGlobal: true })).toEqual({
      action: 'review',
      hint: 'a',
    });
    expect(decide({ phoneOwner: 'a' })).toEqual({ action: 'review', hint: 'a' });
    for (const over of [{ globalOwner: 'a' }, { uidOwner: 'a' }, { namesakes: ['a'] }])
      expect(decide({ ...over, conflicting: new Set(['a']) })).toEqual({
        action: 'review',
        hint: 'a',
      });
  });
  it('uses the Zalo name only without an id, and only when one customer has it', () => {
    expect(decide({ namesakes: ['a'] })).toEqual({
      action: 'merge',
      customerId: 'a',
      by: 'zalo_name',
    });
    expect(decide({ namesakes: ['a', 'b'] })).toEqual({ action: 'review', hint: null });
    expect(decide({ named: false })).toEqual({ action: 'review', hint: null });
    expect(decide({})).toEqual({ action: 'create' });
  });
  it('settles a name several customers share only by an id', () => {
    const review = { action: 'review', hint: null };
    expect(decide({ sharedName: true })).toEqual(review);
    expect(decide({ sharedName: true, namesakes: ['a'] })).toEqual(review);
    expect(decide({ sharedName: true, uidOwner: 'a' })).toMatchObject({ action: 'merge' });
  });
});
