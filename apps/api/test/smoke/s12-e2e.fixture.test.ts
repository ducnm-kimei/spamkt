import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { s12E2eFixture } from './s12-e2e.fixture.js';

type Call = { method: string; path: string; body?: unknown; status?: number };
const A = '00000000-0000-4000-8000-00000000000a';
const B1 = '00000000-0000-4000-8000-0000000000b1';
const B2 = '00000000-0000-4000-8000-0000000000b2';
const SERVICE = '00000000-0000-4000-8000-0000000000c1';
const ROLE = '00000000-0000-4000-8000-0000000000d1';
const settings = {
  enabled: false,
  displayName: 'Spa',
  intro: null,
  primaryColor: '#112233',
  showPrices: true,
  senderChannelAccountId: null,
  visitReminderText: null,
  consentTextVersion: null,
  termsVersion: 'old',
  clinicalDefaultPhotosVisible: false,
  clinicalDefaultNotesVisible: false,
  version: 7,
};

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function run() {
  dir = mkdtempSync(join(tmpdir(), 's12-fixture-'));
  const calls: Call[] = [];
  let settingsGets = 0;
  const request = async (method: string, path: string, body?: unknown, status?: number) => {
    calls.push({ method, path, body, status });
    if (method === 'GET' && path === '/branches') return { items: [{ id: B1, name: 'Branch 1' }] };
    if (method === 'POST' && path === '/branches') return { id: B2, name: 'Branch 2' };
    if (method === 'GET' && path === '/services')
      return { items: [{ id: SERVICE, name: 'S4 service' }] };
    if (method === 'GET' && path.endsWith('/booking-settings')) return { version: 3 };
    if (method === 'GET' && path === '/roles')
      return { items: [{ id: ROLE, systemKey: 'technician' }] };
    if (method === 'GET' && path === '/portal-settings') {
      settingsGets += 1;
      return {
        settings: { ...settings, version: 10 + settingsGets },
        branches: [],
        services: [],
      };
    }
    if (method === 'PUT' && path.startsWith('/portal-settings/')) {
      return { settings, branches: [], services: [] };
    }
    return {};
  };
  const staff = async () => ({
    userId: 'ktv2',
    name: 'KTV2',
    login: 'k@example.invalid',
    password: 'x',
  });
  const base = { tenantId: 't1', host: 'h', serviceName: 'S4 service', extra: 1 };
  const out = vi.spyOn(process.stdout, 'write');
  const log = vi.spyOn(console, 'log');
  const result = await s12E2eFixture(
    {
      tenantId: 't1',
      host: 'h',
      accountId: A,
      branchId: B1,
      controlDir: dir,
      other: { tenantId: 't2', host: 'o', owner: { login: 'o@example.invalid', password: 'p' } },
    },
    request as never,
    staff,
    base,
  );
  expect(out).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
  return { result, calls, base };
}

describe('s12E2eFixture', () => {
  it('publishes two branches and one service, then the final settings use the latest version', async () => {
    const { calls } = await run();
    const puts = calls.filter((c) => c.method === 'PUT' && c.path.startsWith('/portal-settings'));
    expect(puts.filter((c) => c.path.startsWith('/portal-settings/branches/'))).toHaveLength(2);
    expect(puts.filter((c) => c.path.startsWith('/portal-settings/services/'))).toHaveLength(1);
    const last = puts.at(-1)!;
    expect(last.path).toBe('/portal-settings');
    expect(last.body).toMatchObject({
      enabled: true,
      senderChannelAccountId: A,
      termsVersion: 'draft-1',
      version: 12, // the second GET, not the stale first one (11)
    });
  });

  it('puts the technician skill and the room only under branch 2', async () => {
    const { calls } = await run();
    const skills = calls.filter((c) => c.path.includes('/staff-skills/'));
    expect(skills.map((c) => c.path)).toEqual([`/branches/${B2}/staff-skills/ktv2`]);
    const rooms = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/resources'));
    expect(rooms.map((c) => c.path)).toEqual([`/branches/${B2}/resources`]);
  });

  it('writes two distinct customers into a private lookups.json', async () => {
    const { result } = await run();
    const file = join(dir, A, 'lookups.json');
    const lookups = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      { uid: string; globalId: string }
    >;
    const keys = Object.keys(lookups);
    expect(keys).toHaveLength(2);
    expect(keys.every((k) => k.startsWith('84900'))).toBe(true);
    const { a, b } = result.customers;
    expect(a.phone).not.toBe(b.phone);
    expect(a.uid).not.toBe(b.uid);
    expect(a.phone.startsWith('0900')).toBe(true);
    expect(lookups[`84${a.phone.slice(1)}`]?.uid).toBe(a.uid);
    expect(statSync(file).mode & 0o777).toBe(0o644);
  });

  it('keeps every base key and returns another tenant', async () => {
    const { result, base } = await run();
    for (const [key, value] of Object.entries(base)) expect(result).toHaveProperty(key, value);
    expect(result.other.tenantId).not.toBe(base.tenantId);
    expect(result.branch1.id).toBe(B1);
    expect(result.branch2.id).toBe(B2);
  });
});
