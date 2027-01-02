import { describe, expect, it } from 'vitest';
import {
  CALL_DIRECTIONS,
  CALL_DUTY_HOURS,
  CALL_ERROR_CODES,
  CALL_OPEN_STATUSES,
  CALL_QUEUE_MAX,
  CALL_RING_SECONDS,
  CALL_STATUSES,
  CALL_WAIT_SECONDS,
  callDutyBodySchema,
  callDutySchema,
  callJoinSchema,
  customerCallSchema,
  customerCallSessionSchema,
  customerCurrentCallSchema,
  placeCallBodySchema,
  staffCallListSchema,
  staffCallSchema,
  staffCallSessionSchema,
  startCallBodySchema,
  startedCallSchema,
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

  it('queues up to 10 customers for 5 minutes; duty lasts 12 hours (S36-05)', () => {
    expect(CALL_WAIT_SECONDS).toBe(300);
    expect(CALL_QUEUE_MAX).toBe(10);
    expect(CALL_DUTY_HOURS).toBe(12);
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

describe('call API contract (S36-02)', () => {
  const join = {
    token: 'jwt',
    iceServers: [
      { urls: ['stun:stun.example.test:3478'] },
      { urls: ['turn:turn.example.test:3478'], username: 'u', credential: 'c' },
    ],
  };

  it('has error codes equal to their names', () => {
    expect(Object.keys(CALL_ERROR_CODES)).toEqual([
      'CALL_UNAVAILABLE',
      'CALL_NOT_RINGING',
      'CALL_BUSY',
      'CALL_STAFF_BUSY',
      'CALL_CUSTOMER_UNREACHABLE',
      'CALL_RATE_LIMITED',
    ]);
    for (const [name, code] of Object.entries(CALL_ERROR_CODES)) expect(code).toBe(name);
  });

  it.each([
    ['place', placeCallBodySchema, 'conversationId'],
    ['start', startCallBodySchema, 'branchId'],
  ] as const)('%s body: one UUID, nothing else', (_n, schema, key) => {
    expect(schema.parse({ [key]: ID })).toEqual({ [key]: ID });
    for (const bad of [{}, { [key]: 'x' }, { [key]: null }, { [key]: ID, customerId: ID }]) {
      expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('join: a token and ICE servers with at least one URL, no other field', () => {
    expect(callJoinSchema.parse(join)).toEqual(join);
    expect(callJoinSchema.parse({ ...join, iceServers: [] }).iceServers).toEqual([]);
    for (const bad of [
      { ...join, token: '' },
      { ...join, room: 'x' },
      { ...join, iceServers: [{ urls: [] }] },
      { ...join, iceServers: [{ urls: ['stun:a:1'], region: 'x' }] },
    ]) {
      expect(callJoinSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('customer session refuses staffUserId, staff session refuses phone', () => {
    expect(customerCallSessionSchema.parse({ call: customerCall, join })).toEqual({
      call: customerCall,
      join,
    });
    expect(staffCallSessionSchema.parse({ call: staffCall, join })).toEqual({
      call: staffCall,
      join,
    });
    const named = { call: { ...customerCall, staffUserId: ID }, join };
    expect(customerCallSessionSchema.safeParse(named).success).toBe(false);
    const withPhone = { call: { ...staffCall, phone: '0912345678' }, join };
    expect(staffCallSessionSchema.safeParse(withPhone).success).toBe(false);
  });

  it('a started call has no join only when it became a callback (S36-05)', () => {
    const callback = { ...customerCall, status: 'callback' };
    for (const started of [
      { call: customerCall, join },
      { call: { ...customerCall, status: 'waiting' }, join },
      { call: callback, join: null },
    ]) {
      expect(startedCallSchema.parse(started)).toEqual(started);
    }
    for (const bad of [
      { call: callback },
      { call: { ...callback, staffUserId: ID }, join: null },
      { call: callback, join: null, position: 1 },
    ]) {
      expect(startedCallSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(customerCallSessionSchema.safeParse({ call: customerCall, join: null }).success).toBe(
      false,
    );
  });

  it('staff list: every field is required and the count is never negative (S36-05)', () => {
    const list = {
      enabled: true,
      calls: [staffCall],
      onDutyUntil: '2027-01-02T12:00:00.000Z',
      waiting: 2,
      callbacks: [{ ...staffCall, status: 'callback' }],
    };
    expect(staffCallListSchema.parse(list)).toEqual(list);
    expect(staffCallListSchema.parse({ ...list, onDutyUntil: null }).onDutyUntil).toBeNull();
    for (const key of Object.keys(list)) {
      const missing = Object.fromEntries(Object.entries(list).filter(([name]) => name !== key));
      expect(staffCallListSchema.safeParse(missing).success, key).toBe(false);
    }
    for (const bad of [
      { ...list, waiting: -1 },
      { ...list, waiting: 1.5 },
      { ...list, onDutyUntil: 'soon' },
      { ...list, userId: ID },
    ]) {
      expect(staffCallListSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('duty: a boolean and nothing else, answered with its end or null (S36-05)', () => {
    for (const onDuty of [true, false]) {
      expect(callDutyBodySchema.parse({ onDuty })).toEqual({ onDuty });
    }
    for (const bad of [{}, { onDuty: 'x' }, { onDuty: null }, { onDuty: true, userId: ID }]) {
      expect(callDutyBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(callDutySchema.parse({ onDutyUntil: null })).toEqual({ onDutyUntil: null });
    expect(callDutySchema.safeParse({}).success).toBe(false);
  });

  it('the customer current call may be null', () => {
    expect(customerCurrentCallSchema.parse({ call: null })).toEqual({ call: null });
    expect(customerCurrentCallSchema.parse({ call: customerCall }).call).toEqual(customerCall);
    expect(customerCurrentCallSchema.safeParse({ call: staffCall }).success).toBe(false);
  });
});
