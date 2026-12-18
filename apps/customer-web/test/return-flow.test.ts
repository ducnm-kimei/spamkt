// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearDraft,
  DRAFT_KEY,
  DRAFT_TTL_MS,
  loadDraft,
  RETURN_ALLOW,
  RETURN_PARAM,
  safeReturnPath,
  saveDraft,
} from '../lib/return-flow';

const BRANCH = '0199f000-0000-7000-8000-00000000c001';
const SERVICE = '0199f000-0000-7000-8000-00000000c101';
const STARTS_AT = '2026-12-20T09:30:00+07:00';
const NOW = Date.UTC(2026, 11, 17, 3, 0, 0);

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('safeReturnPath', () => {
  it('exports the return query parameter and allow-list', () => {
    expect(RETURN_PARAM).toBe('tiep-tuc');
    expect(RETURN_ALLOW).toEqual([
      '/',
      '/lieu-trinh',
      '/lich-hen',
      '/tai-khoan',
      '/dat-lich',
      '/don-hang',
    ]);
  });

  it.each([
    ['/lich-hen', '/lich-hen'],
    ['/dat-lich?x=1', '/dat-lich'],
    ['/don-hang', '/don-hang'],
    ['/don-hang?x=1', '/don-hang'],
    ['/don-hang/x', '/'],
    ['/', '/'],
    ['/tai-khoan#tab', '/tai-khoan'],
    ['//evil.example', '/'],
    ['/\\evil', '/'],
    ['https://evil', '/'],
    ['/dang-nhap', '/'],
    ['/a/..//evil', '/'],
    ['/%2e%2e//evil', '/'],
    ['', '/'],
    [null, '/'],
    ['/unknown', '/'],
    ['/lich-hen\u0000', '/'],
  ])('maps %j to %j', (value, expected) => {
    expect(safeReturnPath(value)).toBe(expected);
  });
});

describe('booking draft', () => {
  it('round-trips branchId, serviceId and startsAt', () => {
    saveDraft({ branchId: BRANCH, serviceId: SERVICE, startsAt: STARTS_AT }, NOW);
    expect(loadDraft(NOW + 1000)).toEqual({
      branchId: BRANCH,
      serviceId: SERVICE,
      startsAt: STARTS_AT,
      savedAt: NOW,
    });
  });

  it('stores only v, branchId, serviceId, startsAt and savedAt', () => {
    saveDraft({ branchId: BRANCH, serviceId: SERVICE, startsAt: STARTS_AT }, NOW);
    const raw = sessionStorage.getItem(DRAFT_KEY);
    expect(raw).not.toBeNull();
    const stored = JSON.parse(raw!) as Record<string, unknown>;
    expect(stored).toEqual({
      v: 1,
      branchId: BRANCH,
      serviceId: SERVICE,
      startsAt: STARTS_AT,
      savedAt: NOW,
    });
    expect(new Set(Object.keys(stored))).toEqual(
      new Set(['v', 'branchId', 'serviceId', 'startsAt', 'savedAt']),
    );
  });

  it('drops PII and invalid ids on save and on load', () => {
    saveDraft(
      {
        branchId: BRANCH,
        serviceId: 'not-a-uuid',
        startsAt: 'not-a-date',
        fullName: 'Nguyễn An',
        phone: '0901234567',
        note: 'kín',
      } as unknown as Parameters<typeof saveDraft>[0],
      NOW,
    );
    const stored = JSON.parse(sessionStorage.getItem(DRAFT_KEY)!) as Record<string, unknown>;
    expect(stored).toEqual({ v: 1, branchId: BRANCH, savedAt: NOW });
    expect(JSON.stringify(stored)).not.toContain('Nguyễn An');
    expect(JSON.stringify(stored)).not.toContain('0901234567');

    sessionStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({
        v: 1,
        branchId: BRANCH,
        serviceId: 'not-a-uuid',
        fullName: 'Nguyễn An',
        phone: '0901234567',
        note: 'kín',
        savedAt: NOW,
      }),
    );
    expect(loadDraft(NOW)).toEqual({ branchId: BRANCH, savedAt: NOW });
  });

  it('keeps a draft until 24h minus 1ms and drops it at exactly 24h', () => {
    saveDraft({ branchId: BRANCH }, NOW);
    expect(loadDraft(NOW + DRAFT_TTL_MS - 1)).toEqual({ branchId: BRANCH, savedAt: NOW });
    saveDraft({ branchId: BRANCH }, NOW);
    expect(loadDraft(NOW + DRAFT_TTL_MS)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it('clears garbage JSON and wrong versions', () => {
    sessionStorage.setItem(DRAFT_KEY, '{not-json');
    expect(loadDraft(NOW)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();

    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ v: 2, branchId: BRANCH, savedAt: NOW }));
    expect(loadDraft(NOW)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it('does not throw when sessionStorage is blocked', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => saveDraft({ branchId: BRANCH }, NOW)).not.toThrow();
  });

  it('clearDraft removes the stored draft', () => {
    saveDraft({ branchId: BRANCH }, NOW);
    clearDraft();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
  });
});
