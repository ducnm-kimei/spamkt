// S3-18i; US-CUS-09; brainstorm §3.11; invariants 2, 7, 8: the pure gate of the skin/health tab and
// the no-cache options. Permission first: without customer.clinical.view nothing else matters.
import { describe, expect, it } from 'vitest';
import { CLINICAL_KEY, CLINICAL_QUERY_OPTIONS, clinicalGate } from '../lib/customers/clinical';

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const EMPTY = { all: false, branchIds: [], assigned: false, own: false };
const meWith = (permissions: Record<string, typeof SCOPE>) => ({ permissions });
const viewer = meWith({ 'customer.view': SCOPE, 'customer.clinical.view': SCOPE });
const sale = meWith({ 'customer.view': SCOPE });
const entry = (status: 'granted' | 'withdrawn') => ({
  id: '0190b2c0-0000-7000-8000-000000000080',
  status,
  textVersion: 'v1',
  method: 'staff_attested' as const,
  branchId: '0190b2c0-0000-7000-8000-000000000003',
  recordedBy: { id: '0190b2c0-0000-7000-8000-000000000004', name: 'Lễ Tân A' },
  recordedAt: '2026-10-05T03:00:00.000Z',
});
const consents = (effective: ReturnType<typeof entry> | null) => ({
  customerId: '0190b2c0-0000-7000-8000-000000000070',
  effective,
  currentTextVersion: 'v1',
  history: effective ? [effective] : [],
});

describe('clinicalGate', () => {
  it.each([
    ['no permission, consent granted', sale, consents(entry('granted')), 'no_permission'],
    ['no permission, consents not read', sale, undefined, 'no_permission'],
    [
      'an empty scope grants nothing',
      meWith({ 'customer.view': SCOPE, 'customer.clinical.view': EMPTY }),
      consents(entry('granted')),
      'no_permission',
    ],
    ['me not loaded yet', undefined, undefined, 'loading'],
    ['consents not loaded yet', viewer, undefined, 'loading'],
    ['no consent ever', viewer, consents(null), 'no_consent'],
    ['consent withdrawn', viewer, consents(entry('withdrawn')), 'no_consent'],
    ['consent granted', viewer, consents(entry('granted')), 'ready'],
  ] as const)('%s -> %s', (_name, me, data, gate) => {
    expect(clinicalGate(me, data)).toBe(gate);
  });
});

describe('clinical cache rules', () => {
  it('the key prefix starts with customers/clinical/<id>', () => {
    expect(CLINICAL_KEY('x')).toEqual(['customers', 'clinical', 'x']);
  });

  it('nothing is kept, refetched behind the user or retried', () => {
    expect(CLINICAL_QUERY_OPTIONS).toEqual({
      gcTime: 0,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: false,
    });
  });
});
