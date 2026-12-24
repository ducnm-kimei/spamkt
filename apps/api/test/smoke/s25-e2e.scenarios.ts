// DEV/TEST ONLY: the S25 retail API step of `make e2e-khach` through the real stack: stock in, sell,
// pay, revenue report, cancel, reverse the payment, and tenant isolation. No DB here: everything
// comes in through `io`. Errors carry a short code only, never a body, phone, token or password.

export type S25Party = {
  host: string;
  tenantId: string;
  owner: { login: string; password: string };
  branchId: string;
  warehouseId: string;
  customerId: string;
};
export type S25Handoff = { a: S25Party; b: S25Party };
type Reply = { status: number; body: unknown; cookies: string[] };

export interface S25ScenarioIo {
  call: (
    host: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    token?: string,
    headers?: Record<string, string>,
  ) => Promise<Reply>;
  say: (step: string, detail?: string) => void;
}

const UNIT_PRICE = 150_000;
const OPENING = 10;
const SOLD = 4;

const fail = (code: string): never => {
  throw new Error(code);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v: unknown, label: string): string => (typeof v === 'string' && v ? v : fail(label));
const party = (v: unknown, label: string): S25Party => {
  const o = (v && typeof v === 'object' ? v : fail(`${label} shape`)) as Record<string, unknown>;
  const owner = (
    o.owner && typeof o.owner === 'object' ? o.owner : fail(`${label} owner`)
  ) as Record<string, unknown>;
  const id = (k: string) => {
    const value = str(o[k], `${label} ${k}`);
    return UUID.test(value) ? value : fail(`${label} ${k}`);
  };
  return {
    host: str(o.host, `${label} host`),
    tenantId: id('tenantId'),
    owner: {
      login: str(owner.login, `${label} login`),
      password: str(owner.password, `${label} pw`),
    },
    branchId: id('branchId'),
    warehouseId: id('warehouseId'),
    customerId: id('customerId'),
  };
};
/** Validates the handoff JSON the setup wrote; the error names the field only. */
export function parseS25Handoff(raw: unknown): S25Handoff {
  const o = (raw && typeof raw === 'object' ? raw : fail('handoff shape')) as Record<
    string,
    unknown
  >;
  return { a: party(o.a, 'a'), b: party(o.b, 'b') };
}

/** Today in Asia/Ho_Chi_Minh as YYYY-MM-DD (the report window). */
export const vietnamToday = (now: Date = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

type Report = {
  totalVnd: number;
  unallocatedVnd: number;
  byKind: { kind: string; netVnd: number }[];
  bestSellers: { productId: string; soldQuantity: number; collectedVnd: number }[];
};

export async function runS25Scenarios(h: S25Handoff, io: S25ScenarioIo): Promise<void> {
  const idemKey = (label: string) =>
    `s25-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const expectStatus = async (label: string, r: Promise<Reply>, status: number) => {
    const reply = await r;
    if (reply.status !== status) fail(`${label} status ${reply.status}`);
    return reply;
  };
  const idOf = (label: string, r: Reply) => {
    const id = (r.body as { id?: unknown } | null)?.id;
    return typeof id === 'string' && UUID.test(id) ? id : fail(`${label} id`);
  };
  const login = async (label: string, p: S25Party) => {
    const r = await expectStatus(
      `${label} login`,
      io.call(p.host, 'POST', '/auth/login', {
        identifier: p.owner.login,
        password: p.owner.password,
      }),
      200,
    );
    const token = (r.body as { accessToken?: unknown } | null)?.accessToken;
    return typeof token === 'string' && token ? token : fail(`${label} token`);
  };
  const report = async (label: string, p: S25Party, token: string): Promise<Report> => {
    const day = vietnamToday();
    const r = await expectStatus(
      label,
      io.call(p.host, 'GET', `/reports/revenue?from=${day}&to=${day}`, undefined, token),
      200,
    );
    const body = r.body as Report | null;
    if (!body || !Array.isArray(body.byKind) || !Array.isArray(body.bestSellers))
      return fail(`${label} shape`);
    const sum = body.byKind.reduce((total, k) => total + k.netVnd, 0) + body.unallocatedVnd;
    if (sum !== body.totalVnd) return fail(`${label} kinds unbalanced`);
    return body;
  };
  const productNet = (label: string, r: Report) => {
    const row = r.byKind.find((k) => k.kind === 'product');
    return row ? row.netVnd : fail(`${label} no product kind`);
  };

  const tokenA = await login('A', h.a);
  const tokenB = await login('B', h.b);
  const empty = await report('A empty report', h.a, tokenA);
  if (empty.totalVnd !== 0 || empty.bestSellers.length !== 0) fail('A report not empty');

  // Stock in: a retail product and an opening receipt of OPENING units.
  const code = `S25-${Date.now().toString(36).toUpperCase()}`;
  const product = idOf(
    'product',
    await expectStatus(
      'product create',
      io.call(
        h.a.host,
        'POST',
        '/inventory/products',
        { code, name: `Retail ${code}`, kind: 'retail', baseUnit: 'cái', salePriceVnd: UNIT_PRICE },
        tokenA,
      ),
      201,
    ),
  );
  await expectStatus(
    'opening receipt',
    io.call(
      h.a.host,
      'POST',
      '/inventory/documents',
      {
        kind: 'receipt',
        warehouseId: h.a.warehouseId,
        lines: [
          {
            productId: product,
            enteredUnit: 'cái',
            enteredQuantity: String(OPENING),
            lotCode: 'LOT-S25',
          },
        ],
      },
      tokenA,
      { 'Idempotency-Key': idemKey('receipt') },
    ),
    201,
  );
  io.say('s25 stock');

  // Sell, pay, report.
  const order = idOf(
    'order',
    await expectStatus(
      'sell',
      io.call(
        h.a.host,
        'POST',
        `/customers/${h.a.customerId}/orders`,
        {
          branchId: h.a.branchId,
          warehouseId: h.a.warehouseId,
          items: [
            { kind: 'product', productId: product, quantity: SOLD, unitPriceVnd: UNIT_PRICE },
          ],
        },
        tokenA,
      ),
      201,
    ),
  );
  const amount = SOLD * UNIT_PRICE;
  const payment = idOf(
    'payment',
    await expectStatus(
      'pay',
      io.call(
        h.a.host,
        'POST',
        `/customers/${h.a.customerId}/payments`,
        { branchId: h.a.branchId, amountVnd: amount, method: 'cash', orderId: order },
        tokenA,
      ),
      201,
    ),
  );
  const paid = await report('A paid report', h.a, tokenA);
  if (paid.totalVnd !== amount || productNet('A paid', paid) !== amount) fail('A paid totals');
  const best = paid.bestSellers[0];
  if (!best || best.productId !== product || best.soldQuantity !== SOLD) fail('A best seller');
  io.say('s25 sale');

  // Isolation: tenant B's owner against tenant A's ids and numbers.
  for (const [label, path] of [
    ['product', `/inventory/products/${product}`],
    ['order', `/customers/${h.a.customerId}/orders/${order}`],
    ['warehouse', `/inventory/warehouses/${h.a.warehouseId}`],
  ] as const) {
    await expectStatus(`B ${label}`, io.call(h.b.host, 'GET', path, undefined, tokenB), 404);
  }
  const foreign = await report('B report', h.b, tokenB);
  if (foreign.totalVnd !== 0 || foreign.unallocatedVnd !== 0 || foreign.bestSellers.length !== 0)
    fail('B report holds A numbers');
  io.say('s25 isolation');

  // Cancel: stock back, cash stays, sold quantity 0.
  await expectStatus(
    'cancel',
    io.call(
      h.a.host,
      'POST',
      `/customers/${h.a.customerId}/orders/${order}/cancel`,
      { reason: 'S25 e2e' },
      tokenA,
    ),
    200,
  );
  const cancelled = await report('A cancelled report', h.a, tokenA);
  if (cancelled.totalVnd !== amount || productNet('A cancelled', cancelled) !== amount)
    fail('A cancelled cash');
  const after = cancelled.bestSellers.find((b) => b.productId === product);
  if (after && after.soldQuantity !== 0) fail('A cancelled quantity');

  // Reverse the payment: everything back to zero.
  await expectStatus(
    'reverse',
    io.call(
      h.a.host,
      'POST',
      `/customers/${h.a.customerId}/payments/${payment}/reverse`,
      { reason: 'S25 e2e' },
      tokenA,
    ),
    201,
  );
  const zero = await report('A reversed report', h.a, tokenA);
  if (zero.totalVnd !== 0 || zero.byKind.some((k) => k.netVnd !== 0)) fail('A reversed zero');
  io.say('s25 reverse');
}
