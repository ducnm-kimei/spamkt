// S3-20b: table test of the independent customer and skin/health access model
// (support/customer-access.ts). No database, no server: the permission table comes from
// docs/plan/permissions.md §2 (parsePermissionsDoc reads the file only) and every expected cell
// below is written by hand from permissions.md §1, §2, §4.2, §5, §7.1 item 2h, erd.md decisions
// 29-30 and US-CUS-09, never from production code. If the model and this table disagree, the model
// is wrong (or the documents changed): fix the model, never the table to match it.
import { describe, expect, it } from 'vitest';
import type { ChatActor } from './chat-access.js';
import {
  type BuiltCustomer,
  CUSTOMER_COLUMNS,
  type ClinicalOutcome,
  clinicalAccess,
  clinicalWritable,
  consentReadable,
  type CustomerPermission,
  customerEditable,
  customerReach,
  customerSeenBy,
  customerVisible,
  holdsCustomerPermission,
  phoneFullVisible,
} from './customer-access.js';
import { CUSTOM_GRANTS, parsePermissionsDoc, SYSTEM_COLUMNS } from './permission-world.js';

const matrix = parsePermissionsDoc();

// The actors of chat-world.ts (S1-22 actors, saleQ1, saleNoQueue, viewOnly), as chat-access.test.
const ACTORS: readonly ChatActor[] = [
  { key: 'owner', assignments: [{ loc: 'chain', role: 'owner' }] },
  { key: 'manager', assignments: [{ loc: 'q1', role: 'manager' }] },
  { key: 'doctor', assignments: [{ loc: 'chain', role: 'doctor' }] },
  { key: 'sale', assignments: [{ loc: 'q3', role: 'sale' }] },
  { key: 'technician', assignments: [{ loc: 'q1', role: 'technician' }] },
  {
    key: 'multi',
    assignments: [
      { loc: 'q1', role: 'manager' },
      { loc: 'q3', role: 'sale' },
    ],
  },
  { key: 'custom', assignments: [{ loc: 'chain', role: 'custom' }], customGrants: CUSTOM_GRANTS },
  { key: 'saleQ1', assignments: [{ loc: 'q1', role: 'sale' }] },
  {
    key: 'saleNoQueue',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: { 'chat.view': 'assigned', 'chat.send': 'assigned' },
  },
  {
    key: 'viewOnly',
    assignments: [{ loc: 'q1', role: 'custom' }],
    customGrants: { 'chat.view': 'branch' },
  },
];
const actor = (key: string) => ACTORS.find((a) => a.key === key)!;

// The customers of customer-world.ts, as built. `c-q1-mine-<k>`: every actor holding `assigned` on
// some customer.* permission (§2 / its custom grants): sale, technician, multi, custom, saleQ1.
// `otherSale` is a Sale of Q.1 who is not an actor. c-b-q1 has a consent (and skin data) so that only
// the tenant keeps it out of reach.
const mine = (k: string, kind: 'sale' | 'technician'): BuiltCustomer => ({
  key: `c-q1-mine-${k}`,
  tenant: 'a',
  primary: 'q1',
  assignees: [{ label: k, kind }],
  consent: false,
  merged: false,
});
const BUILT: readonly BuiltCustomer[] = [
  mine('sale', 'sale'),
  mine('technician', 'technician'),
  mine('multi', 'sale'),
  mine('custom', 'sale'),
  mine('saleQ1', 'sale'),
  {
    key: 'c-q1-other',
    tenant: 'a',
    primary: 'q1',
    assignees: [{ label: 'otherSale', kind: 'sale' }],
    consent: false,
    merged: false,
  },
  { key: 'c-q1-none', tenant: 'a', primary: 'q1', assignees: [], consent: false, merged: false },
  { key: 'c-q3-none', tenant: 'a', primary: 'q3', assignees: [], consent: false, merged: false },
  {
    key: 'c-q3-mine-sale',
    tenant: 'a',
    primary: 'q3',
    assignees: [{ label: 'sale', kind: 'sale' }],
    consent: false,
    merged: false,
  },
  { key: 'c-q1-consent', tenant: 'a', primary: 'q1', assignees: [], consent: true, merged: false },
  {
    key: 'c-q1-tech-consent',
    tenant: 'a',
    primary: 'q1',
    assignees: [{ label: 'technician', kind: 'technician' }],
    consent: true,
    merged: false,
  },
  { key: 'c-merged', tenant: 'a', primary: 'q1', assignees: [], consent: false, merged: true },
  { key: 'c-b-q1', tenant: 'b', primary: 'q1', assignees: [], consent: true, merged: false },
];
const cust = (key: string) => BUILT.find((c) => c.key === key)!;

const sorted = (keys: readonly string[]) => [...keys].sort();
const keysWhere = (pred: (c: BuiltCustomer) => boolean) =>
  BUILT.filter(pred)
    .map((c) => c.key)
    .sort();

const A_LIVE = keysWhere((c) => c.tenant === 'a' && !c.merged);
const Q1_LIVE = keysWhere((c) => c.tenant === 'a' && !c.merged && c.primary === 'q1');

const visible = (k: string) =>
  keysWhere((c) => customerVisible(matrix, 'a', actor(k), customerSeenBy(c, k)));
const editable = (k: string) =>
  keysWhere((c) => customerEditable(matrix, 'a', actor(k), customerSeenBy(c, k)));
const phoneFull = (k: string) =>
  keysWhere((c) => phoneFullVisible(matrix, 'a', actor(k), customerSeenBy(c, k)));
const consents = (k: string) =>
  keysWhere((c) => consentReadable(matrix, 'a', actor(k), customerSeenBy(c, k)));
const clinical = (k: string, need: 'view' | 'note') =>
  Object.fromEntries(
    BUILT.map((c) => [c.key, clinicalAccess(matrix, 'a', actor(k), customerSeenBy(c, k), need)]),
  ) as Record<string, ClinicalOutcome>;

/** Expected clinical outcomes: `reach` in scope (ok with a consent, else consent_required), every
 * other customer not_found; or `denied` everywhere (403 comes first, §5). */
const clinicalExpect = (reach: readonly string[] | 'denied'): Record<string, ClinicalOutcome> =>
  Object.fromEntries(
    BUILT.map((c) => [
      c.key,
      reach === 'denied'
        ? 'denied'
        : reach.includes(c.key)
          ? c.consent
            ? 'ok'
            : 'consent_required'
          : 'not_found',
    ]),
  ) as Record<string, ClinicalOutcome>;

describe('customer scope model (permissions.md §1, §2, §4.2, §5, §7.1 item 2h)', () => {
  it('reads the role columns and the customer rows from the document', () => {
    expect([...CUSTOMER_COLUMNS]).toEqual([...SYSTEM_COLUMNS]);
    expect(matrix['customer.view']).toEqual(['all', 'branch', 'all', 'assigned', 'assigned']);
    expect(matrix['customer.edit']).toEqual(['all', 'branch', undefined, 'assigned', undefined]);
    expect(matrix['customer.clinical.view']).toEqual([
      'all',
      'branch',
      'all',
      undefined,
      'assigned',
    ]);
    expect(matrix['customer.clinical.note']).toEqual([
      'all',
      'branch',
      'all',
      undefined,
      'assigned',
    ]);
    expect(matrix['customer.phone.full']).toEqual([
      'all',
      'branch',
      undefined,
      undefined,
      undefined,
    ]);
  });

  // [actor, view, edit, phone.full, clinical reach (view = note for every template)]
  it.each([
    ['owner', A_LIVE, A_LIVE, A_LIVE, A_LIVE],
    ['manager', Q1_LIVE, Q1_LIVE, Q1_LIVE, Q1_LIVE],
    // Doctor: customer.view/clinical.* `all`, no customer.edit, no customer.phone.full.
    ['doctor', A_LIVE, [], [], A_LIVE],
    // Sale Q.3: its own customers in Q.1 and Q.3 (`assigned` is not limited by branch), no
    // clinical permission at all.
    [
      'sale',
      ['c-q1-mine-sale', 'c-q3-mine-sale'],
      ['c-q1-mine-sale', 'c-q3-mine-sale'],
      [],
      'denied',
    ],
    // Technician Q.1: own customers (technician kind), no customer.edit, clinical `assigned`.
    [
      'technician',
      ['c-q1-mine-technician', 'c-q1-tech-consent'],
      [],
      [],
      ['c-q1-mine-technician', 'c-q1-tech-consent'],
    ],
    // Manager Q.1 + Sale Q.3: union (§4.2); the Sale part adds no Q.3 customer of its own.
    ['multi', Q1_LIVE, Q1_LIVE, Q1_LIVE, Q1_LIVE],
    // S1-22 custom role: customer.view `assigned` only.
    ['custom', ['c-q1-mine-custom'], [], [], 'denied'],
    ['saleQ1', ['c-q1-mine-saleQ1'], ['c-q1-mine-saleQ1'], [], 'denied'],
    // chat.* only: no customer permission.
    ['saleNoQueue', [], [], [], 'denied'],
    ['viewOnly', [], [], [], 'denied'],
  ] as const)('%s: view %j, edit %j, full phone %j, skin/health %j', (k, v, e, p, c) => {
    expect(visible(k)).toEqual(sorted(v));
    expect(editable(k)).toEqual(sorted(e));
    expect(phoneFull(k)).toEqual(sorted(p));
    // §7.1 item 2h: consent status is read with customer.view.
    expect(consents(k)).toEqual(sorted(v));
    expect(clinical(k, 'view')).toEqual(clinicalExpect(c));
    expect(clinical(k, 'note')).toEqual(clinicalExpect(c));
    for (const x of BUILT) {
      const seen = customerSeenBy(x, k);
      expect(clinicalWritable(matrix, 'a', actor(k), seen)).toBe(
        clinicalAccess(matrix, 'a', actor(k), seen, 'note') === 'ok',
      );
      // Never wider than the profile: an `ok`/`consent_required` customer is a visible one.
      for (const n of ['view', 'note'] as const) {
        const got = clinicalAccess(matrix, 'a', actor(k), seen, n);
        if (got === 'ok' || got === 'consent_required') expect(visible(k)).toContain(x.key);
      }
    }
  });

  const PERMS: readonly CustomerPermission[] = [
    'customer.view',
    'customer.edit',
    'customer.phone.full',
    'customer.clinical.view',
    'customer.clinical.note',
  ];

  it.each([
    ['owner', PERMS],
    ['manager', PERMS],
    ['multi', PERMS],
    ['doctor', ['customer.view', 'customer.clinical.view', 'customer.clinical.note']],
    ['sale', ['customer.view', 'customer.edit']],
    ['saleQ1', ['customer.view', 'customer.edit']],
    ['technician', ['customer.view', 'customer.clinical.view', 'customer.clinical.note']],
    ['custom', ['customer.view']],
    ['saleNoQueue', []],
    ['viewOnly', []],
  ] as const)('%s holds exactly %j among the customer permissions (else 403)', (k, held) => {
    expect(PERMS.filter((p) => holdsCustomerPermission(matrix, actor(k), p))).toEqual([...held]);
  });

  it('a merged customer and a customer of another tenant are never reached, whatever the scope', () => {
    for (const a of ACTORS) {
      for (const key of ['c-merged', 'c-b-q1']) {
        const seen = customerSeenBy(cust(key), a.key);
        for (const p of PERMS) expect(customerReach(matrix, 'a', a, seen, p)).toBe(false);
      }
    }
    // Even when the actor is its assignee (the fixture never builds this; the rule still holds).
    const assignedMerged: BuiltCustomer = {
      ...cust('c-merged'),
      assignees: [{ label: 'saleQ1', kind: 'sale' }],
    };
    expect(
      customerVisible(matrix, 'a', actor('saleQ1'), customerSeenBy(assignedMerged, 'saleQ1')),
    ).toBe(false);
    // Seen from tenant B, the same `all` scope reaches c-b-q1: the tenant decides, not the record.
    expect(
      customerVisible(matrix, 'b', actor('owner'), customerSeenBy(cust('c-b-q1'), 'owner')),
    ).toBe(true);
  });

  it('skin/health order: 403 before 404 before 409 (§7.1 item 2h, §5)', () => {
    // Sale lacks clinical permissions: 403 even on another tenant's or a merged customer.
    expect(
      clinicalAccess(matrix, 'a', actor('sale'), customerSeenBy(cust('c-b-q1'), 'sale'), 'view'),
    ).toBe('denied');
    expect(
      clinicalAccess(matrix, 'a', actor('sale'), customerSeenBy(cust('c-merged'), 'sale'), 'view'),
    ).toBe('denied');
    // Owner: 404 for merged and another tenant even when consented (c-b-q1), 409 without consent.
    const owner = actor('owner');
    expect(
      clinicalAccess(matrix, 'a', owner, customerSeenBy(cust('c-b-q1'), 'owner'), 'view'),
    ).toBe('not_found');
    expect(
      clinicalAccess(matrix, 'a', owner, customerSeenBy(cust('c-merged'), 'owner'), 'view'),
    ).toBe('not_found');
    expect(
      clinicalAccess(matrix, 'a', owner, customerSeenBy(cust('c-q1-none'), 'owner'), 'view'),
    ).toBe('consent_required');
    // Technician: out of its `assigned` scope is 404 even with a consent (c-q1-consent).
    const tech = actor('technician');
    expect(
      clinicalAccess(matrix, 'a', tech, customerSeenBy(cust('c-q1-consent'), 'technician'), 'view'),
    ).toBe('not_found');
    expect(
      clinicalAccess(
        matrix,
        'a',
        tech,
        customerSeenBy(cust('c-q1-tech-consent'), 'technician'),
        'note',
      ),
    ).toBe('ok');
  });

  it('skin/health scope is customer.view ∩ customer.clinical.* (§7.1 item 2h)', () => {
    // clinical.view `all` but customer.view `assigned`: only the assigned customers.
    const narrowView: ChatActor = {
      key: 'narrowView',
      assignments: [{ loc: 'chain', role: 'custom' }],
      customGrants: { 'customer.view': 'assigned', 'customer.clinical.view': 'all' },
    };
    const own: BuiltCustomer = {
      key: 'own',
      tenant: 'a',
      primary: 'q3',
      assignees: [{ label: 'narrowView', kind: 'sale' }],
      consent: true,
      merged: false,
    };
    expect(clinicalAccess(matrix, 'a', narrowView, customerSeenBy(own, 'narrowView'), 'view')).toBe(
      'ok',
    );
    expect(
      clinicalAccess(
        matrix,
        'a',
        narrowView,
        customerSeenBy(cust('c-q1-consent'), 'narrowView'),
        'view',
      ),
    ).toBe('not_found');
    // No clinical.note: writing is 403 even where reading is ok.
    expect(clinicalAccess(matrix, 'a', narrowView, customerSeenBy(own, 'narrowView'), 'note')).toBe(
      'denied',
    );
    // clinical.view without customer.view at any scope: 403 (permission missing).
    const noView: ChatActor = {
      key: 'noView',
      assignments: [{ loc: 'chain', role: 'custom' }],
      customGrants: { 'customer.clinical.view': 'all' },
    };
    expect(
      clinicalAccess(matrix, 'a', noView, customerSeenBy(cust('c-q1-consent'), 'noView'), 'view'),
    ).toBe('denied');
    // customer.view `branch` at Q.1 with clinical.view `all`: Q.1 only.
    const q1View: ChatActor = {
      key: 'q1View',
      assignments: [{ loc: 'q1', role: 'custom' }],
      customGrants: { 'customer.view': 'branch', 'customer.clinical.view': 'all' },
    };
    const q3Consent: BuiltCustomer = {
      ...cust('c-q1-consent'),
      key: 'c-q3-consent',
      primary: 'q3',
    };
    expect(
      clinicalAccess(matrix, 'a', q1View, customerSeenBy(cust('c-q1-consent'), 'q1View'), 'view'),
    ).toBe('ok');
    expect(clinicalAccess(matrix, 'a', q1View, customerSeenBy(q3Consent, 'q1View'), 'view')).toBe(
      'not_found',
    );
  });

  it('`branch` follows the primary branch; a chain-wide `branch` grant covers every branch; `own` covers nothing', () => {
    const chainBranch: ChatActor = {
      key: 'chainBranch',
      assignments: [{ loc: 'chain', role: 'custom' }],
      customGrants: { 'customer.view': 'branch' },
    };
    expect(
      ['c-q1-none', 'c-q3-none'].filter((k) =>
        customerVisible(matrix, 'a', chainBranch, customerSeenBy(cust(k), 'chainBranch')),
      ),
    ).toEqual(['c-q1-none', 'c-q3-none']);
    const ownOnly: ChatActor = {
      key: 'ownOnly',
      assignments: [{ loc: 'chain', role: 'custom' }],
      customGrants: { 'customer.view': 'own' },
    };
    const its: BuiltCustomer = {
      ...cust('c-q1-none'),
      assignees: [{ label: 'ownOnly', kind: 'sale' }],
    };
    expect(holdsCustomerPermission(matrix, ownOnly, 'customer.view')).toBe(true);
    expect(customerVisible(matrix, 'a', ownOnly, customerSeenBy(its, 'ownOnly'))).toBe(false);
  });

  it('the effective consent is the newest record of the merge lineage (erd.md decision 30, §9 "Gộp")', () => {
    const owner = actor('owner');
    // Kept customer without its own consent, a merged profile granted later: ok.
    const kept: BuiltCustomer = {
      ...cust('c-q1-other'),
      key: 'c-kept',
      consent: false,
      mergedFromConsent: true,
    };
    expect(customerSeenBy(kept, 'owner').consent).toBe(true);
    expect(clinicalAccess(matrix, 'a', owner, customerSeenBy(kept, 'owner'), 'view')).toBe('ok');
    expect(clinicalWritable(matrix, 'a', owner, customerSeenBy(kept, 'owner'))).toBe(true);
    // No grant on the lineage: 409.
    const none: BuiltCustomer = { ...kept, mergedFromConsent: false };
    expect(clinicalAccess(matrix, 'a', owner, customerSeenBy(none, 'owner'), 'view')).toBe(
      'consent_required',
    );
    // The merged profile itself stays 404 whatever its consent.
    const mergedGranted: BuiltCustomer = { ...cust('c-merged'), consent: true };
    expect(clinicalAccess(matrix, 'a', owner, customerSeenBy(mergedGranted, 'owner'), 'view')).toBe(
      'not_found',
    );
  });

  it('customerSeenBy: the actor is an assignee of any kind', () => {
    expect(customerSeenBy(cust('c-q1-tech-consent'), 'technician').assigned).toBe(true);
    expect(customerSeenBy(cust('c-q1-tech-consent'), 'saleQ1').assigned).toBe(false);
    expect(customerSeenBy(cust('c-q1-other'), 'saleQ1').assigned).toBe(false);
    expect(customerSeenBy(cust('c-q1-mine-saleQ1'), 'saleQ1')).toMatchObject({
      key: 'c-q1-mine-saleQ1',
      tenant: 'a',
      primary: 'q1',
      assigned: true,
      consent: false,
      merged: false,
    });
  });

  it('a custom assignment without its grants is a fixture error, never "no access"', () => {
    const broken: ChatActor = { key: 'broken', assignments: [{ loc: 'q1', role: 'custom' }] };
    expect(() => holdsCustomerPermission(matrix, broken, 'customer.view')).toThrow(/customGrants/);
  });
});
