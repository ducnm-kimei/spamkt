// S3-18i; US-CUS-09; brainstorm §3.11; invariants 2, 7, 8: the pure gate of the skin/health tab and
// the no-cache options. Permission first: without customer.clinical.view nothing else matters.
import { describe, expect, it } from 'vitest';
import {
  CLINICAL_KEY,
  CLINICAL_QUERY_OPTIONS,
  clinicalGate,
  clinicalProfilePatch,
} from '../lib/customers/clinical';
import { checkPhotoFile } from '../lib/customers/clinical-photos';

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

// S3-18j; US-CUS-09; brainstorm §3.12; invariant 7: the body of PATCH …/clinical/profile carries
// the version read (0 without a profile) and only the fields that changed; an emptied one clears.
describe('clinicalProfilePatch', () => {
  type Field = 'skinCondition' | 'allergies' | 'contraindications';
  const saved = {
    version: 4,
    skinCondition: 'Da dầu',
    allergies: null,
    contraindications: 'Tránh retinol',
  };
  const draft = (over: Partial<Record<Field, string>>) => ({
    skinCondition: 'Da dầu',
    allergies: '',
    contraindications: 'Tránh retinol',
    ...over,
  });
  const cases = [
    {
      name: 'no profile yet: version 0, only what was typed',
      profile: null,
      next: draft({ contraindications: '' }),
      body: { version: 0, skinCondition: 'Da dầu' },
    },
    {
      name: 'no profile and nothing typed: nothing to send',
      profile: null,
      next: draft({ skinCondition: ' ', contraindications: '' }),
      body: null,
    },
    {
      name: 'one field changed: only that one',
      profile: saved,
      next: draft({ allergies: 'Hải sản' }),
      body: { version: 4, allergies: 'Hải sản' },
    },
    {
      name: 'a field emptied: null clears it',
      profile: saved,
      next: draft({ contraindications: '  ' }),
      body: { version: 4, contraindications: null },
    },
    {
      name: 'the same text after trimming: nothing to send',
      profile: saved,
      next: draft({ skinCondition: ' Da dầu \n' }),
      body: null,
    },
    {
      name: 'two fields changed',
      profile: saved,
      next: draft({ skinCondition: 'Da khô', allergies: 'Phấn hoa' }),
      body: { version: 4, skinCondition: 'Da khô', allergies: 'Phấn hoa' },
    },
  ];

  it.each(cases)('$name', ({ profile, next, body }) => {
    expect(clinicalProfilePatch(profile, next)).toEqual(body);
  });
});

// S3-18k; US-CUS-10; brainstorm §3.13: the file is checked before any API call.
describe('checkPhotoFile', () => {
  it.each([
    ['image/gif', 1000, 'type'],
    ['image/heic', 15_728_641, 'size'],
    ['image/jpeg', 0, 'size'],
    ['image/heic', 1_000_000, 'ok'],
    ['image/png', 15_728_640, 'ok'],
  ] as const)('%s, %s bytes -> %s', (type, size, expected) => {
    expect(checkPhotoFile({ type, size })).toBe(expected);
  });
});
