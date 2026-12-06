import { stockConsumptionBodySchema, type ConsumptionOptions } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  attemptOutcome,
  buildConsumptionRequest,
  canConsumeAppointment,
  canReadDeduction,
  initialConsumptionForm,
  IN_SERVICE_STATUSES,
  isInServiceStatus,
  lineKeyForServerLineNo,
  mergeExtraMaterials,
  prepareIntent,
  sameId,
  settleIntent,
  validateQuantity,
  type ConsumptionAppointmentRef,
  type ConsumptionDraftLine,
  type ConsumptionForm,
  type ConsumptionRequestBody,
  type ConsumptionViewer,
  type ExtraMaterial,
} from '../lib/appointments/consumption-model';

const USER = '0190a000-0000-7000-8000-000000000001';
const OTHER_USER = '0190a000-0000-7000-8000-000000000002';
const BRANCH = '0190a000-0000-7000-8000-0000000000b1';
const OTHER_BRANCH = '0190a000-0000-7000-8000-0000000000b2';
const APPT = '0190a000-0000-7000-8000-0000000000a1';
const SERVICE = '0190a000-0000-7000-8000-0000000000c1';
const WH = '0190a000-0000-7000-8000-0000000000d1';
const WH2 = '0190a000-0000-7000-8000-0000000000d2';
const P_SERUM = '0190a000-0000-7000-8000-0000000000e1';
const P_MASK = '0190a000-0000-7000-8000-0000000000e2';
const P_OLD = '0190a000-0000-7000-8000-0000000000e3';
const P_EXTRA = '0190a000-0000-7000-8000-0000000000e4';

type Scope = { all: boolean; branchIds: string[]; assigned: boolean; own: boolean };
const none: Scope = { all: false, branchIds: [], assigned: false, own: false };
const all: Scope = { ...none, all: true };
const branch = (...ids: string[]): Scope => ({ ...none, branchIds: ids });
const assigned: Scope = { ...none, assigned: true };
const own: Scope = { ...none, own: true };

const viewer = (
  permissions: Record<string, Scope>,
  userId: string | null = USER,
): ConsumptionViewer => ({ userId, permissions });
const appt = (over: Partial<ConsumptionAppointmentRef> = {}): ConsumptionAppointmentRef => ({
  id: APPT,
  branchId: BRANCH,
  status: 'in_progress',
  performerUserId: USER,
  ...over,
});

const options = (over: Partial<ConsumptionOptions> = {}): ConsumptionOptions => ({
  appointmentId: APPT,
  branchId: BRANCH,
  serviceId: SERVICE,
  status: 'in_progress',
  restrictedToNorm: true,
  norm: [
    {
      productId: P_SERUM,
      productCode: 'SR01',
      productName: 'Serum B5',
      baseUnit: 'ml',
      productStatus: 'active',
      quantity: '2.5',
      units: ['ml'],
    },
    {
      productId: P_MASK,
      productCode: 'MK01',
      productName: 'Mặt nạ',
      baseUnit: 'miếng',
      productStatus: 'active',
      quantity: '1',
      units: ['miếng'],
    },
    {
      productId: P_OLD,
      productCode: 'OLD1',
      productName: 'Kem cũ',
      baseUnit: 'g',
      productStatus: 'archived',
      quantity: '3',
      units: ['g'],
    },
  ],
  warehouses: [
    { id: WH, name: 'Kho chính', isDefault: true },
    { id: WH2, name: 'Kho phụ', isDefault: false },
  ],
  lots: [
    { warehouseId: WH, productId: P_SERUM, lotCode: 'L1', expiryDate: '2027-03-01' },
    { warehouseId: WH, productId: P_SERUM, lotCode: 'L2', expiryDate: null },
    { warehouseId: WH2, productId: P_MASK, lotCode: 'M9', expiryDate: '2027-01-01' },
  ],
  ...over,
});

const extra: ExtraMaterial = { productId: P_EXTRA, code: 'EX1', name: 'Bông', baseUnit: 'cái' };

const line = (over: Partial<ConsumptionDraftLine> = {}): ConsumptionDraftLine => ({
  key: 'k1',
  productId: P_SERUM,
  source: 'norm',
  quantity: '2',
  referenceQuantity: '2.5',
  lot: { kind: 'none' },
  ...over,
});
const form = (
  lines: ConsumptionDraftLine[],
  over: Partial<ConsumptionForm> = {},
): ConsumptionForm => ({
  warehouseId: WH,
  note: '',
  lines,
  ...over,
});
const codes = (r: ReturnType<typeof buildConsumptionRequest>) =>
  r.ok ? [] : r.errors.map((e) => `${e.lineKey ?? '-'}:${e.field}:${e.code}`);

describe('consumption model: ids and statuses', () => {
  it('compares UUIDs case-insensitively and never matches missing ids', () => {
    expect(sameId(USER.toUpperCase(), USER)).toBe(true);
    expect(sameId(USER, OTHER_USER)).toBe(false);
    expect(sameId(null, null)).toBe(false);
    expect(sameId(undefined, USER)).toBe(false);
    expect(sameId('', '')).toBe(false);
  });
  it('accepts only checked_in, in_progress and completed', () => {
    expect([...IN_SERVICE_STATUSES]).toEqual(['checked_in', 'in_progress', 'completed']);
    for (const s of IN_SERVICE_STATUSES) expect(isInServiceStatus(s)).toBe(true);
    for (const s of ['pending', 'confirmed', 'proposed', 'rejected', 'cancelled', 'no_show', ''])
      expect(isInServiceStatus(s)).toBe(false);
  });
});

describe('consumption model: consume access', () => {
  it('lets an assigned performer consume only their own in-service appointment', () => {
    const v = viewer({ 'inventory.consume': assigned });
    expect(canConsumeAppointment(v, appt())).toBe(true);
    expect(canConsumeAppointment(v, appt({ performerUserId: USER.toUpperCase() }))).toBe(true);
    expect(canConsumeAppointment(v, appt({ performerUserId: OTHER_USER }))).toBe(false);
    expect(canConsumeAppointment(v, appt({ performerUserId: null }))).toBe(false);
    expect(canConsumeAppointment(viewer({ 'inventory.consume': own }), appt())).toBe(true);
  });
  it.each(['checked_in', 'in_progress', 'completed'])('allows status %s', (status) => {
    expect(canConsumeAppointment(viewer({ 'inventory.consume': assigned }), appt({ status }))).toBe(
      true,
    );
  });
  it.each(['pending', 'confirmed', 'cancelled', 'no_show'])('denies status %s', (status) => {
    expect(canConsumeAppointment(viewer({ 'inventory.consume': all }), appt({ status }))).toBe(
      false,
    );
  });
  it('respects branch and all scopes', () => {
    const other = appt({ performerUserId: OTHER_USER });
    expect(canConsumeAppointment(viewer({ 'inventory.consume': all }), other)).toBe(true);
    expect(canConsumeAppointment(viewer({ 'inventory.consume': branch(BRANCH) }), other)).toBe(
      true,
    );
    expect(
      canConsumeAppointment(viewer({ 'inventory.consume': branch(BRANCH.toUpperCase()) }), other),
    ).toBe(true);
    expect(
      canConsumeAppointment(viewer({ 'inventory.consume': branch(OTHER_BRANCH) }), other),
    ).toBe(false);
  });
  it('never lets reader or unrelated grants broaden consume access', () => {
    const other = appt({ performerUserId: OTHER_USER });
    expect(canConsumeAppointment(viewer({ 'inventory.view': all }), appt())).toBe(false);
    expect(canConsumeAppointment(viewer({ 'inventory.manage': all }), appt())).toBe(false);
    expect(
      canConsumeAppointment(
        viewer({
          'inventory.consume': assigned,
          'inventory.manage': all,
          'appointment.view': all,
          'appointment.update': branch(BRANCH),
        }),
        other,
      ),
    ).toBe(false);
    expect(
      canConsumeAppointment(
        viewer({ 'inventory.consume': branch(OTHER_BRANCH), 'inventory.view': branch(BRANCH) }),
        other,
      ),
    ).toBe(false);
    expect(canConsumeAppointment(viewer({ 'inventory.consume': none }), appt())).toBe(false);
  });
  it('denies without a valid user or appointment id', () => {
    const p = { 'inventory.consume': all };
    expect(canConsumeAppointment(viewer(p, null), appt())).toBe(false);
    expect(canConsumeAppointment(viewer(p, 'not-a-uuid'), appt())).toBe(false);
    expect(canConsumeAppointment(viewer(p), appt({ id: 'x' }))).toBe(false);
    expect(canConsumeAppointment(viewer(p), appt({ branchId: '' }))).toBe(false);
    expect(
      canConsumeAppointment(
        viewer({ 'inventory.consume': assigned }, 'not-a-uuid'),
        appt({ performerUserId: 'not-a-uuid' }),
      ),
    ).toBe(false);
  });
});

describe('consumption model: deduction read access', () => {
  it('lets branch/all readers read any covered appointment regardless of status', () => {
    const other = appt({ performerUserId: OTHER_USER, status: 'confirmed' });
    expect(canReadDeduction(viewer({ 'inventory.view': branch(BRANCH) }), other)).toBe(true);
    expect(canReadDeduction(viewer({ 'inventory.manage': all }), other)).toBe(true);
    expect(canReadDeduction(viewer({ 'inventory.view': branch(OTHER_BRANCH) }), other)).toBe(false);
  });
  it('ignores assigned/own reader scopes and falls back to consume eligibility', () => {
    expect(canReadDeduction(viewer({ 'inventory.view': assigned }), appt())).toBe(false);
    expect(canReadDeduction(viewer({ 'inventory.consume': assigned }), appt())).toBe(true);
    expect(
      canReadDeduction(viewer({ 'inventory.consume': assigned }), appt({ status: 'confirmed' })),
    ).toBe(false);
    expect(
      canReadDeduction(
        viewer({ 'inventory.consume': assigned, 'appointment.view': all }),
        appt({ performerUserId: OTHER_USER }),
      ),
    ).toBe(false);
  });
  it('denies without a valid user id', () => {
    expect(canReadDeduction(viewer({ 'inventory.manage': all }, null), appt())).toBe(false);
  });
});

describe('consumption model: quantities', () => {
  it.each([
    ['1', '1'],
    ['0.001', '0.001'],
    ['2.5', '2.5'],
    [' 3 ', '3'],
    ['99999999999.999', '99999999999.999'],
  ])('accepts %j', (raw, quantity) => {
    expect(validateQuantity(raw)).toEqual({ ok: true, quantity });
    expect(
      stockConsumptionBodySchema.safeParse({
        warehouseId: WH,
        lines: [{ productId: P_SERUM, enteredUnit: 'ml', enteredQuantity: quantity }],
      }).success,
    ).toBe(true);
  });
  it.each([
    ['', 'required'],
    ['   ', 'required'],
    ['0', 'zero'],
    ['0.000', 'zero'],
    ['-1', 'invalid'],
    ['1e3', 'invalid'],
    ['1,5', 'invalid'],
    ['abc', 'invalid'],
    ['NaN', 'invalid'],
    ['Infinity', 'invalid'],
    ['1.2345', 'precision'],
    ['0.0001', 'precision'],
    ['100000000000', 'range'],
    ['99999999999.9999', 'precision'],
  ])('rejects %j as %s', (raw, error) => {
    expect(validateQuantity(raw)).toEqual({ ok: false, error });
  });
});

describe('consumption model: initial form and extras', () => {
  it('starts with the default warehouse and empty quantities for active recipe lines', () => {
    const f = initialConsumptionForm(options());
    expect(f.warehouseId).toBe(WH);
    expect(f.note).toBe('');
    expect(
      f.lines.map((l) => [l.productId, l.source, l.quantity, l.referenceQuantity, l.lot]),
    ).toEqual([
      [P_SERUM, 'norm', '', '2.5', { kind: 'unset' }],
      [P_MASK, 'norm', '', '1', { kind: 'unset' }],
    ]);
    expect(new Set(f.lines.map((l) => l.key)).size).toBe(2);
  });
  it('leaves the warehouse unchosen when there is no default among several', () => {
    const f = initialConsumptionForm(
      options({
        warehouses: [
          { id: WH, name: 'A', isDefault: false },
          { id: WH2, name: 'B', isDefault: false },
        ],
      }),
    );
    expect(f.warehouseId).toBeNull();
  });
  it('never submits recipe quantities automatically', () => {
    const r = buildConsumptionRequest(options(), initialConsumptionForm(options()), []);
    expect(r.ok).toBe(false);
    expect(codes(r).every((c) => c.includes(':quantity:required') || c.includes(':lot:'))).toBe(
      true,
    );
    expect(codes(r).some((c) => c.includes(':quantity:required'))).toBe(true);
  });
  it('merges extra pages without duplicates or recipe materials', () => {
    const dupOfNorm: ExtraMaterial = {
      productId: P_SERUM.toUpperCase(),
      code: 'SR01',
      name: 'S',
      baseUnit: 'ml',
    };
    const first = mergeExtraMaterials([], [extra, dupOfNorm], options());
    expect(first).toEqual([extra]);
    const second = mergeExtraMaterials(
      first,
      [
        { ...extra, productId: P_EXTRA.toUpperCase() },
        { productId: OTHER_USER, code: 'X', name: 'X', baseUnit: 'g' },
      ],
      options(),
    );
    expect(second.map((m) => m.productId.toLowerCase())).toEqual([P_EXTRA, OTHER_USER]);
  });
});

describe('consumption model: building the request', () => {
  it('builds the exact shared body with explicit lot or no-lot', () => {
    const r = buildConsumptionRequest(
      options(),
      form(
        [
          line({ key: 'a', quantity: '2', lot: { kind: 'lot', lotCode: 'L1' } }),
          line({ key: 'b', quantity: '1.25', lot: { kind: 'lot', lotCode: 'L2' } }),
          line({ key: 'c', productId: P_MASK, quantity: '1', referenceQuantity: '1' }),
        ],
        { note: '  ca chiều  ' },
      ),
      [],
    );
    expect(r).toEqual({
      ok: true,
      lineKeys: ['a', 'b', 'c'],
      body: {
        warehouseId: WH,
        note: 'ca chiều',
        lines: [
          {
            productId: P_SERUM,
            enteredUnit: 'ml',
            enteredQuantity: '2',
            lotCode: 'L1',
            expiryDate: '2027-03-01',
          },
          { productId: P_SERUM, enteredUnit: 'ml', enteredQuantity: '1.25', lotCode: 'L2' },
          { productId: P_MASK, enteredUnit: 'miếng', enteredQuantity: '1' },
        ],
      },
    });
    if (r.ok) expect(stockConsumptionBodySchema.safeParse(r.body).success).toBe(true);
  });
  it('carries no balances, costs or customer details', () => {
    const r = buildConsumptionRequest(options(), form([line()]), []);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.body).sort()).toEqual(['lines', 'warehouseId']);
    for (const l of r.body.lines)
      for (const k of Object.keys(l))
        expect(['productId', 'enteredUnit', 'enteredQuantity', 'lotCode', 'expiryDate']).toContain(
          k,
        );
  });
  it('requires a known warehouse', () => {
    expect(
      codes(buildConsumptionRequest(options(), form([line()], { warehouseId: null }), [])),
    ).toContain('-:warehouse:warehouse');
    expect(
      codes(buildConsumptionRequest(options(), form([line()], { warehouseId: OTHER_BRANCH }), [])),
    ).toContain('-:warehouse:warehouse');
    expect(
      buildConsumptionRequest(options(), form([line()], { warehouseId: WH.toUpperCase() }), []).ok,
    ).toBe(true);
  });
  it('requires at least one line and bounds notes', () => {
    expect(codes(buildConsumptionRequest(options(), form([]), []))).toContain('-:lines:noLines');
    expect(
      codes(buildConsumptionRequest(options(), form([line()], { note: 'x'.repeat(501) }), [])),
    ).toContain('-:note:noteTooLong');
  });
  it('rejects archived, unknown and non-recipe materials when restricted', () => {
    expect(
      codes(buildConsumptionRequest(options(), form([line({ productId: P_OLD })]), [])),
    ).toEqual(['k1:material:inactiveMaterial']);
    expect(
      codes(
        buildConsumptionRequest(
          options(),
          form([line({ productId: P_EXTRA, source: 'extra', referenceQuantity: null })]),
          [extra],
        ),
      ),
    ).toEqual(['k1:material:notInRecipe']);
    expect(
      codes(
        buildConsumptionRequest(
          options({ restrictedToNorm: false }),
          form([line({ productId: OTHER_USER, source: 'extra', referenceQuantity: null })]),
          [extra],
        ),
      ),
    ).toEqual(['k1:material:unknownMaterial']);
  });
  it('allows broad extra materials, including on an empty recipe', () => {
    const r = buildConsumptionRequest(
      options({ restrictedToNorm: false, norm: [] }),
      form([
        line({
          productId: P_EXTRA.toUpperCase(),
          source: 'extra',
          referenceQuantity: null,
          quantity: '4',
        }),
      ]),
      [extra],
    );
    expect(r).toEqual({
      ok: true,
      lineKeys: ['k1'],
      body: {
        warehouseId: WH,
        lines: [{ productId: P_EXTRA, enteredUnit: 'cái', enteredQuantity: '4' }],
      },
    });
  });
  it('prevents assigned additions on an empty recipe', () => {
    const restricted = options({ restrictedToNorm: true, norm: [] });
    expect(initialConsumptionForm(restricted).lines).toEqual([]);
    expect(
      codes(
        buildConsumptionRequest(
          restricted,
          form([line({ productId: P_EXTRA, source: 'extra', referenceQuantity: null })]),
          [extra],
        ),
      ),
    ).toEqual(['k1:material:notInRecipe']);
  });
  it('requires an explicit known lot choice for the chosen warehouse', () => {
    expect(
      codes(buildConsumptionRequest(options(), form([line({ lot: { kind: 'unset' } })]), [])),
    ).toEqual(['k1:lot:lotRequired']);
    expect(
      codes(
        buildConsumptionRequest(
          options(),
          form([line({ lot: { kind: 'lot', lotCode: 'NOPE' } })]),
          [],
        ),
      ),
    ).toEqual(['k1:lot:unknownLot']);
    // M9 exists only in WH2 and for the mask.
    expect(
      codes(
        buildConsumptionRequest(
          options(),
          form([line({ productId: P_MASK, lot: { kind: 'lot', lotCode: 'M9' } })]),
          [],
        ),
      ),
    ).toEqual(['k1:lot:unknownLot']);
    const ok = buildConsumptionRequest(
      options(),
      form([line({ productId: P_MASK, lot: { kind: 'lot', lotCode: 'M9' } })], {
        warehouseId: WH2,
      }),
      [],
    );
    expect(ok.ok && ok.body.lines[0]).toEqual({
      productId: P_MASK,
      enteredUnit: 'miếng',
      enteredQuantity: '2',
      lotCode: 'M9',
      expiryDate: '2027-01-01',
    });
  });
  it('rejects duplicate product+lot but accepts different lots', () => {
    expect(
      codes(
        buildConsumptionRequest(
          options(),
          form([line({ key: 'a' }), line({ key: 'b', productId: P_SERUM.toUpperCase() })]),
          [],
        ),
      ),
    ).toEqual(['b:material:duplicate']);
    expect(
      codes(
        buildConsumptionRequest(
          options(),
          form([
            line({ key: 'a', lot: { kind: 'lot', lotCode: 'L1' } }),
            line({ key: 'b', lot: { kind: 'lot', lotCode: 'L1' } }),
          ]),
          [],
        ),
      ),
    ).toEqual(['b:material:duplicate']);
    expect(
      buildConsumptionRequest(
        options(),
        form([
          line({ key: 'a', lot: { kind: 'lot', lotCode: 'L1' } }),
          line({ key: 'b', lot: { kind: 'lot', lotCode: 'L2' } }),
          line({ key: 'c', lot: { kind: 'none' } }),
        ]),
        [],
      ).ok,
    ).toBe(true);
  });
  it('reports every invalid quantity against its own line', () => {
    expect(
      codes(
        buildConsumptionRequest(
          options(),
          form([
            line({ key: 'a', quantity: '0' }),
            line({ key: 'b', productId: P_MASK, quantity: '1e2' }),
          ]),
          [],
        ),
      ),
    ).toEqual(['a:quantity:zero', 'b:quantity:invalid']);
  });
  it('maps server lineNo to the submitted row', () => {
    expect(lineKeyForServerLineNo(['a', 'b', 'c'], 2)).toBe('b');
    expect(lineKeyForServerLineNo(['a', 'b', 'c'], 1)).toBe('a');
    for (const bad of [0, 4, 1.5, '2', null, undefined, -1])
      expect(lineKeyForServerLineNo(['a', 'b', 'c'], bad)).toBeNull();
  });
});

describe('consumption model: retries and idempotency', () => {
  const body: ConsumptionRequestBody = {
    warehouseId: WH,
    lines: [{ productId: P_SERUM, enteredUnit: 'ml', enteredQuantity: '2' }],
  };
  const keys = () => {
    let n = 0;
    return () => `key-${++n}`;
  };

  it('classifies attempt outcomes', () => {
    expect(attemptOutcome(null)).toBe('completed');
    expect(attemptOutcome(new TypeError('Failed to fetch'))).toBe('uncertain');
    expect(attemptOutcome(new DOMException('aborted', 'AbortError'))).toBe('uncertain');
    for (const s of [500, 502, 503, 504])
      expect(attemptOutcome(new ApiError(s, null, ''))).toBe('uncertain');
    expect(
      attemptOutcome(new ApiError(409, null, '', 'INSUFFICIENT_STOCK' as ApiError['code'])),
    ).toBe('rejected');
    expect(attemptOutcome(new ApiError(403, null, ''))).toBe('rejected');
    expect(attemptOutcome(new ApiError(404, null, ''))).toBe('rejected');
    expect(
      attemptOutcome(new ApiError(409, null, '', 'IDEMPOTENCY_KEY_REUSED' as ApiError['code'])),
    ).toBe('keyReused');
  });

  it('freezes the exact body and key for a new intent', () => {
    const r = prepareIntent(null, body, keys());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.intent.key).toBe('key-1');
    expect(r.intent.outcome).toBe('pending');
    expect(r.intent.body).toEqual(body);
    expect(r.intent.body).not.toBe(body);
    expect(Object.isFrozen(r.intent.body)).toBe(true);
    expect(Object.isFrozen(r.intent.body.lines)).toBe(true);
    expect(Object.isFrozen(r.intent.body.lines[0])).toBe(true);
  });

  it('reuses body and key for an unchanged retry after an uncertain attempt', () => {
    const make = keys();
    const first = prepareIntent(null, body, make);
    if (!first.ok) throw new Error('expected intent');
    const uncertain = settleIntent(first.intent, new TypeError('Failed to fetch'));
    expect(uncertain.outcome).toBe('uncertain');
    const retry = prepareIntent(uncertain, structuredClone(body), make);
    expect(retry.ok && retry.intent.key).toBe('key-1');
    expect(retry.ok && retry.intent.body).toBe(uncertain.body);
  });

  it.each(['pending', 'uncertain'] as const)(
    'keeps the key for a changed body while %s',
    (outcome) => {
      const make = keys();
      const first = prepareIntent(null, body, make);
      if (!first.ok) throw new Error('expected intent');
      const changed = prepareIntent(
        { ...first.intent, outcome },
        { ...body, lines: [{ ...body.lines[0]!, enteredQuantity: '3' }] },
        make,
      );
      expect(changed.ok && changed.intent.key).toBe('key-1');
      expect(changed.ok && changed.intent.body.lines[0]?.enteredQuantity).toBe('3');
      expect(changed.ok && Object.isFrozen(changed.intent.body)).toBe(true);
    },
  );

  it('gives a fresh key after completion', () => {
    const make = keys();
    const first = prepareIntent(null, body, make);
    if (!first.ok) throw new Error('expected intent');
    const done = settleIntent(first.intent, null);
    expect(done.outcome).toBe('completed');
    const again = prepareIntent(done, body, make);
    expect(again.ok && again.intent.key).toBe('key-2');
  });

  it('never rotates the key silently after IDEMPOTENCY_KEY_REUSED', () => {
    const make = keys();
    const first = prepareIntent(null, body, make);
    if (!first.ok) throw new Error('expected intent');
    const reused = settleIntent(
      first.intent,
      new ApiError(409, null, '', 'IDEMPOTENCY_KEY_REUSED' as ApiError['code']),
    );
    expect(reused.outcome).toBe('keyReused');
    expect(prepareIntent(reused, body, make)).toEqual({ ok: false, reason: 'keyReused' });
    expect(prepareIntent(reused, { ...body, note: 'khác' }, make)).toEqual({
      ok: false,
      reason: 'keyReused',
    });
    const acknowledged = prepareIntent(reused, body, make, { acknowledgeKeyReuse: true });
    expect(acknowledged.ok && acknowledged.intent.key).toBe('key-2');
  });

  it('fingerprints bodies independent of key order', () => {
    const make = keys();
    const first = prepareIntent(null, body, make);
    if (!first.ok) throw new Error('expected intent');
    const uncertain = settleIntent(first.intent, new TypeError('x'));
    const reordered = {
      lines: [{ enteredQuantity: '2', enteredUnit: 'ml', productId: P_SERUM }],
      warehouseId: WH,
    } as ConsumptionRequestBody;
    const retry = prepareIntent(uncertain, reordered, make);
    expect(retry.ok && retry.intent.key).toBe('key-1');
    expect(uncertain.fingerprint).not.toBe('');
  });
});
