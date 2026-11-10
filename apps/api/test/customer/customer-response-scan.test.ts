// S3-10b (US-CUS-04; CLAUDE.md invariant 7): every route of the customer module (ROUTE_SPECS
// entries under /customers, so a later phase's route joins the scan by itself), called by every
// actor whose customer.phone.full does not cover the customer, never answers with a fixture phone
// in E.164, national or nine-digit form: not in a list, a full-phone search, a profile or a reveal.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase } from '../../src/platform/db/index.js';
import { ROUTE_SPECS } from '../support/permission-specs.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_B,
  PHONE_FORMS,
  PHONE_SALE,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
const ROUTES = Object.entries(ROUTE_SPECS)
  .map(([route, spec]) => ({ verb: route.split(' ')[0]!, path: route.split(' ')[1]!, spec }))
  .filter((r) => r.path === '/customers' || r.path.startsWith('/customers/'));

beforeAll(async () => {
  w = await buildProfileWorld('customer-scan');
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('customer module response scan', () => {
  it('covers the profile and the reveal routes', () => {
    expect(ROUTES.map((r) => `${r.verb} ${r.path}`)).toEqual(
      expect.arrayContaining([
        'GET /customers',
        'GET /customers/:id',
        'POST /customers/:id/phone/reveal',
        'PUT /customers/:id/tags/:tagId', // S3-10c: 204/404, no body
        'DELETE /customers/:id/tags/:tagId',
      ]),
    );
  });

  it.each(['saleB', 'ktvB', 'doctor', 'viewAll'] as const)(
    'no full phone reaches %s on any route',
    async (key: Key) => {
      const ids = Object.values(w.k);
      const texts: string[] = [];
      let ok = 0;
      for (const { verb, path, spec } of ROUTES) {
        const targets = path.includes(':id') ? ids : [undefined];
        const queries =
          path === '/customers'
            ? [
                '',
                ...[PHONE_B, PHONE_SALE].flatMap((p) => [
                  `?q=${encodeURIComponent(p)}`,
                  `?q=0${p.slice(3)}`,
                ]),
              ]
            : [''];
        for (const id of targets)
          for (const query of queries) {
            const body = spec.body?.({} as never);
            const reply = await request(
              w,
              key,
              verb,
              `${id === undefined ? path : path.replace(':id', id)}${query}`,
              body,
            );
            if (reply.status === 200) ok += 1;
            texts.push(reply.text);
          }
      }
      expect(ok).toBeGreaterThan(1);
      const all = texts.join('\n');
      for (const form of PHONE_FORMS) expect(all).not.toContain(form);
    },
  );
});
