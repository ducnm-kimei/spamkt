import { describe, expect, it } from 'vitest';
import {
  CALL_DIRECTIONS,
  CALL_OPEN_STATUSES,
  CALL_RING_SECONDS,
  CALL_STATUSES,
  customerCallSchema,
  staffCallSchema,
} from './index.ts';

const ID = '0199f000-0000-7000-8000-0000000000a1';
const AT = '2027-01-02T03:04:05.000Z';
const customerCall = {
  id: ID,
  branchId: ID,
  direction: 'inbound',
  status: 'ringing',
  createdAt: AT,
  answeredAt: null,
};
const staffCall = {
  ...customerCall,
  staffUserId: null,
  customerId: ID,
  customerName: 'Khách thử',
  customerCode: 'KH0001',
};

describe('in-app calls (S36-01)', () => {
  it('rings for 30 seconds, in two directions', () => {
    expect(CALL_RING_SECONDS).toBe(30);
    expect(CALL_DIRECTIONS).toEqual(['inbound', 'outbound']);
  });

  it('has the open statuses as a proper subset of the statuses', () => {
    expect(CALL_OPEN_STATUSES).toEqual(['waiting', 'ringing', 'active']);
    for (const status of CALL_OPEN_STATUSES) expect(CALL_STATUSES).toContain(status);
    expect(
      CALL_STATUSES.filter((s) => !(CALL_OPEN_STATUSES as readonly string[]).includes(s)),
    ).toEqual(['ended', 'missed', 'rejected', 'cancelled', 'callback']);
  });

  it.each([
    ['customer', customerCallSchema, customerCall],
    ['staff', staffCallSchema, staffCall],
  ] as const)(
    '%s shape: accepts a call, refuses a phone, an unknown status or direction',
    (_n, schema, call) => {
      expect(schema.parse(call)).toEqual(call);
      expect(schema.parse({ ...call, status: 'active', answeredAt: AT }).answeredAt).toBe(AT);
      for (const bad of [
        { ...call, phone: '0912345678' },
        { ...call, status: 'busy' },
        { ...call, direction: 'internal' },
        { ...call, branchId: null },
        { ...call, createdAt: '02/01/2027' },
      ]) {
        expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
    },
  );

  it('never tells the customer which staff member is on the call', () => {
    expect(customerCallSchema.safeParse({ ...customerCall, staffUserId: ID }).success).toBe(false);
  });

  it('lets the staff shape hide the customer (outside customer.view)', () => {
    const hidden = { ...staffCall, customerId: null, customerName: null, customerCode: null };
    expect(staffCallSchema.parse(hidden)).toEqual(hidden);
  });
});
