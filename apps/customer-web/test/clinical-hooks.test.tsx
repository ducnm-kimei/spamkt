// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { existsSync, readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CONSENTS_KEY,
  clinicalViewKey,
  purgeClinicalCache,
  useRecordConsent,
} from '../lib/portal/clinical';
import { consentReturnPath } from '../lib/portal/consent-return';
import { createPortalQueryClient } from '../lib/portal/public';

const ID = '00000000-0000-7000-8000-000000000001';
const reply = (status: 'granted' | 'withdrawn', textVersion = 'v2') => ({
  portalClinicalView: { status, textVersion, recordedAt: '2026-12-18T03:00:00Z' },
  clinicalDataGranted: true,
  clinicalViewAllowed: status === 'granted',
  currentTextVersion: textVersion,
});

function setup(response: unknown) {
  const bodies: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request) => {
      bodies.push(await input.clone().json());
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  const qc = createPortalQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { qc, wrapper, bodies };
}

afterEach(() => vi.unstubAllGlobals());

it('stores the granted state returned by the server', async () => {
  const res = reply('granted');
  const { qc, wrapper, bodies } = setup(res);
  const { result } = renderHook(() => useRecordConsent(), { wrapper });
  await act(async () => {
    result.current.mutate({ kind: 'portal_clinical_view', status: 'granted', textVersion: 'v2' });
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(bodies).toEqual([{ kind: 'portal_clinical_view', status: 'granted', textVersion: 'v2' }]);
  expect(qc.getQueryData(CONSENTS_KEY)).toEqual(res);
});

it('withdrawing drops the cached clinical views', async () => {
  const res = reply('withdrawn');
  const { qc, wrapper } = setup(res);
  qc.setQueryData(clinicalViewKey(ID), { secret: 1 });
  const { result } = renderHook(() => useRecordConsent(), { wrapper });
  await act(async () => {
    result.current.mutate({ kind: 'portal_clinical_view', status: 'withdrawn' });
  });
  await waitFor(() => expect(qc.getQueryData(clinicalViewKey(ID))).toBeUndefined());
  expect(qc.getQueryData(CONSENTS_KEY)).toEqual(res);
});

it('purgeClinicalCache removes consents and views', async () => {
  const qc = createPortalQueryClient();
  qc.setQueryData(CONSENTS_KEY, reply('granted'));
  qc.setQueryData(clinicalViewKey(ID), { secret: 1 });
  await purgeClinicalCache(qc);
  expect(qc.getQueryData(CONSENTS_KEY)).toBeUndefined();
  expect(qc.getQueryData(clinicalViewKey(ID))).toBeUndefined();
});

it('consentReturnPath accepts only a uuid', () => {
  expect(consentReturnPath(ID.toUpperCase())).toBe(`/lieu-trinh/${ID}`);
  for (const bad of [undefined, ['a'], '../x', '//evil']) {
    expect(consentReturnPath(bad)).toBe('/lieu-trinh');
  }
});

it('the /dong-y server page imports nothing from a use-client module', () => {
  const dir = new URL('../', import.meta.url);
  const page = readFileSync(new URL('app/dong-y/page.tsx', dir), 'utf8');
  expect(page).not.toMatch(/^'use client'/m);
  for (const m of page.matchAll(/from '(\.[^']+)'/g)) {
    const rel = m[1] ?? '';
    const base = new URL(rel, new URL('app/dong-y/', dir));
    const file = ['.ts', '.tsx'].map((e) => new URL(base.href + e)).find((u) => existsSync(u));
    if (!file) continue;
    expect(readFileSync(file, 'utf8'), rel).not.toMatch(/^\s*['"]use client['"]/);
  }
});

it('clinical.ts uses no browser storage and no console', () => {
  const src = readFileSync(new URL('../lib/portal/clinical.ts', import.meta.url), 'utf8');
  expect(src).not.toMatch(/localStorage|sessionStorage|console\./);
});
