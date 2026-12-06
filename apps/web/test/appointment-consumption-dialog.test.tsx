// @vitest-environment jsdom
// S8-17b2: the consumption dialog. The API is a scripted fetch (no real service): reference-only
// recipe quantities, explicit lot/no-lot, linked errors with first-invalid focus, the exact POST
// body with its Idempotency-Key, safe retries, double submit, lineNo mapping, empty recipes,
// bounded extra search without recipe duplicates (issue 1495) and access loss.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConsumptionDialog } from '../components/appointments/consumption-dialog';
import type {
  ConsumptionAppointmentRef,
  ConsumptionViewer,
} from '../lib/appointments/consumption-model';
import { json, polyfillDialog, problem, renderScreen, uid } from './helpers/api-harness';

const USER = uid(1);
const BRANCH = uid(2);
const APPT = uid(10);
const WH = uid(20);
const WH2 = uid(21);
const P1 = uid(31);
const P2 = uid(32);
const P3 = uid(33);
const P4 = uid(34);

const scope = { all: false, branchIds: [], assigned: true, own: false };
const viewer: ConsumptionViewer = { userId: USER, permissions: { 'inventory.consume': scope } };
const broadViewer: ConsumptionViewer = {
  userId: USER,
  permissions: { 'inventory.consume': { ...scope, assigned: false, branchIds: [BRANCH] } },
};
const appointment: ConsumptionAppointmentRef = {
  id: APPT,
  branchId: BRANCH,
  status: 'in_progress',
  performerUserId: USER,
};

const normLine = (productId: string, name: string, quantity: string, status = 'active') => ({
  productId,
  productCode: name.slice(0, 3).toUpperCase(),
  productName: name,
  baseUnit: 'ml',
  productStatus: status,
  quantity,
  units: ['ml'],
});
const OPTIONS = {
  appointmentId: APPT,
  branchId: BRANCH,
  serviceId: uid(40),
  status: 'in_progress',
  restrictedToNorm: true,
  norm: [
    normLine(P1, 'Serum A', '2.5'),
    normLine(P2, 'Mặt nạ cũ', '1', 'archived'),
    normLine(P3, 'Kem B', '0.75'),
  ],
  warehouses: [
    { id: WH, name: 'Kho Q1', isDefault: true },
    { id: WH2, name: 'Kho phụ', isDefault: false },
  ],
  lots: [
    { warehouseId: WH, productId: P1, lotCode: 'L1', expiryDate: '2027-01-31' },
    { warehouseId: WH, productId: P1, lotCode: 'L2', expiryDate: null },
    { warehouseId: WH2, productId: P1, lotCode: 'L9', expiryDate: null },
  ],
};
const DOCUMENT = { id: uid(50) };

interface Call {
  method: string;
  path: string;
  search: string;
  key: string | null;
  body: unknown;
}

function stubApi(route: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const text = await request.text();
      const call: Call = {
        method: request.method,
        path: url.pathname.replace('/api', ''),
        search: url.search,
        key: request.headers.get('Idempotency-Key'),
        body: text ? JSON.parse(text) : null,
      };
      calls.push(call);
      return route(call);
    }),
  );
  return calls;
}

const OPTIONS_PATH = `/inventory/appointments/${APPT}/consumption-options`;
const POST_PATH = `/inventory/appointments/${APPT}/consumption`;
const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');

function routeWith(
  post: (call: Call) => Response | Promise<Response>,
  options: object = OPTIONS,
  extras: (call: Call) => Response = () =>
    json({ ...options, extraMaterials: { items: [], nextCursor: null } }),
) {
  return (call: Call) => {
    if (call.method === 'POST' && call.path === POST_PATH) return post(call);
    if (call.path === OPTIONS_PATH)
      return new URLSearchParams(call.search).get('includeExtra') === 'true'
        ? extras(call)
        : json(options);
    throw new Error(`unexpected ${call.method} ${call.path}`);
  };
}

function open(v: ConsumptionViewer = viewer) {
  const close = vi.fn();
  renderScreen(<ConsumptionDialog viewer={v} appointment={appointment} onClose={close} />);
  return close;
}

const quantities = () => screen.getAllByLabelText('Số lượng (ml)') as HTMLInputElement[];
const lots = () => screen.getAllByRole('combobox', { name: 'Lô' }) as HTMLSelectElement[];
const submit = () => screen.getByRole('button', { name: 'Ghi xuất vật tư' });

async function fillValid() {
  await screen.findByText('Định mức: 2.5 ml');
  fireEvent.change(quantities()[0]!, { target: { value: '1.25' } });
  fireEvent.change(lots()[0]!, { target: { value: 'L1' } });
  fireEvent.change(quantities()[1]!, { target: { value: '0.5' } });
  fireEvent.change(lots()[1]!, { target: { value: '__none__' } });
}

const EXPECTED_BODY = {
  warehouseId: WH,
  lines: [
    {
      productId: P1,
      enteredUnit: 'ml',
      enteredQuantity: '1.25',
      lotCode: 'L1',
      expiryDate: '2027-01-31',
    },
    { productId: P3, enteredUnit: 'ml', enteredQuantity: '0.5' },
  ],
};

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('consumption dialog form', () => {
  it('shows recipe quantities for reference only, empty manual quantities and explicit lots', async () => {
    stubApi(routeWith(() => json(DOCUMENT, 201)));
    open();
    await screen.findByText('Định mức: 2.5 ml');
    expect(screen.getByText('Định mức: 0.75 ml')).toBeTruthy();
    // Archived recipe materials are not offered as lines.
    expect(screen.queryByText('Mặt nạ cũ')).toBeNull();
    expect(quantities().map((input) => input.value)).toEqual(['', '']);
    expect(lots().map((select) => select.value)).toEqual(['', '']);
    const options = within(lots()[0]!)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['Chọn lô', 'Không theo lô', 'L1 (HSD 31/01/2027)', 'L2']);
    expect((screen.getByRole('combobox', { name: 'Kho xuất' }) as HTMLSelectElement).value).toBe(
      WH,
    );
    // Restricted to the recipe: no extra-material search.
    expect(screen.queryByRole('button', { name: 'Thêm vật tư' })).toBeNull();
  });

  it('links errors to the fields, focuses the first invalid control and sends nothing', async () => {
    const calls = stubApi(routeWith(() => json(DOCUMENT, 201)));
    open();
    await screen.findByText('Định mức: 2.5 ml');
    fireEvent.change(quantities()[1]!, { target: { value: '1.2345' } });
    fireEvent.click(submit());
    const first = quantities()[0]!;
    await waitFor(() => expect(document.activeElement).toBe(first));
    expect(first.getAttribute('aria-invalid')).toBe('true');
    const describedBy = first.getAttribute('aria-describedby')!.split(' ');
    expect(document.getElementById(describedBy[0]!)?.textContent).toBe('Nhập số lượng.');
    expect(quantities()[1]!.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Tối đa 3 chữ số thập phân.')).toBeTruthy();
    expect(screen.getAllByText('Chọn lô hoặc "Không theo lô".')).toHaveLength(2);
    expect(posts(calls)).toHaveLength(0);
  });

  it('asks for the lot again after changing the warehouse', async () => {
    stubApi(routeWith(() => json(DOCUMENT, 201)));
    open();
    await screen.findByText('Định mức: 2.5 ml');
    fireEvent.change(lots()[0]!, { target: { value: 'L1' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Kho xuất' }), {
      target: { value: WH2 },
    });
    expect(lots()[0]!.value).toBe('');
    expect(
      within(lots()[0]!)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Chọn lô', 'Không theo lô', 'L9']);
  });

  it('posts the exact body with an Idempotency-Key and closes on success', async () => {
    const calls = stubApi(routeWith(() => json(DOCUMENT, 201)));
    const close = open();
    await fillValid();
    fireEvent.click(submit());
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    const [post] = posts(calls);
    expect(post?.body).toEqual(EXPECTED_BODY);
    expect(post?.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByText('Đã ghi xuất vật tư.')).toBeTruthy();
  });

  it('blocks a double submit before React re-renders', async () => {
    let release: (response: Response) => void = () => {};
    const calls = stubApi(routeWith(() => new Promise<Response>((resolve) => (release = resolve))));
    const close = open();
    await fillValid();
    const submitButton = submit();
    fireEvent.click(submitButton);
    fireEvent.click(submitButton);
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Đang ghi…' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    release(json(DOCUMENT, 201));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(posts(calls)).toHaveLength(1);
  });

  it('retries an uncertain attempt with the same key even when the form changes', async () => {
    let attempt = 0;
    const calls = stubApi(
      routeWith(() => (++attempt < 3 ? problem(503, 'SERVICE_UNAVAILABLE') : json(DOCUMENT, 201))),
    );
    const close = open();
    await fillValid();
    fireEvent.click(submit());
    await screen.findByText(/Chưa rõ đã ghi được hay chưa/);
    // The form is kept as typed.
    expect(quantities()[0]!.value).toBe('1.25');
    fireEvent.click(screen.getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    const [first, second] = posts(calls);
    expect(second?.key).toBe(first?.key);
    expect(second?.body).toEqual(first?.body);
    await screen.findByRole('button', { name: 'Gửi lại' });
    fireEvent.change(quantities()[0]!, { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi lại' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    const third = posts(calls)[2];
    expect(third?.key).toBe(first?.key);
    expect((third?.body as typeof EXPECTED_BODY).lines[0]?.enteredQuantity).toBe('1.5');
  });

  it('requires acknowledgement after an edited uncertain retry returns IDEMPOTENCY_KEY_REUSED', async () => {
    let attempt = 0;
    const calls = stubApi(
      routeWith(() => {
        attempt += 1;
        if (attempt === 1) return problem(503, 'SERVICE_UNAVAILABLE');
        if (attempt === 2) return problem(409, 'IDEMPOTENCY_KEY_REUSED');
        return json(DOCUMENT, 201);
      }),
    );
    const close = open();
    await fillValid();
    fireEvent.click(submit());
    await screen.findByText(/Chưa rõ đã ghi được hay chưa/);
    fireEvent.change(quantities()[0]!, { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi lại' }));
    await screen.findByText(/Yêu cầu trước đã được ghi với nội dung khác/);
    const [first, changed] = posts(calls);
    expect(changed?.key).toBe(first?.key);
    expect((changed?.body as typeof EXPECTED_BODY).lines[0]?.enteredQuantity).toBe('1.5');
    fireEvent.click(submit());
    await screen.findByText(/Yêu cầu trước đã được ghi với nội dung khác/);
    expect(posts(calls)).toHaveLength(2);
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Gửi như yêu cầu mới' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(posts(calls)[2]?.key).not.toBe(first?.key);
    expect(posts(calls)[2]?.body).toEqual(changed?.body);
  });

  it('never rotates the key silently after IDEMPOTENCY_KEY_REUSED', async () => {
    let attempt = 0;
    const calls = stubApi(
      routeWith(() =>
        ++attempt === 1 ? problem(409, 'IDEMPOTENCY_KEY_REUSED') : json(DOCUMENT, 201),
      ),
    );
    const close = open();
    await fillValid();
    fireEvent.click(submit());
    await screen.findByText(/Yêu cầu trước đã được ghi với nội dung khác/);
    fireEvent.click(submit());
    await screen.findByText(/Yêu cầu trước đã được ghi với nội dung khác/);
    expect(posts(calls)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Gửi như yêu cầu mới' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    const [first, second] = posts(calls);
    expect(second?.key).not.toBe(first?.key);
    expect(second?.body).toEqual(first?.body);
  });

  it('maps the server lineNo to the submitted row and keeps the form', async () => {
    stubApi(
      routeWith(() =>
        json(
          {
            type: 'about:blank',
            title: 'x',
            status: 409,
            code: 'INSUFFICIENT_STOCK',
            instance: '/',
            requestId: 'r',
            lineNo: 2,
          },
          409,
        ),
      ),
    );
    open();
    await fillValid();
    fireEvent.click(submit());
    await screen.findByText('Không đủ tồn kho cho dòng này.');
    const [first, second] = quantities();
    expect(second!.getAttribute('aria-invalid')).toBe('true');
    expect(first!.getAttribute('aria-invalid')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(second));
    expect(first!.value).toBe('1.25');
    expect(lots()[0]!.value).toBe('L1');
    // No stock amount is ever shown.
    expect(document.body.textContent).not.toMatch(/tồn kho:? *\d/i);
  });

  it.each([403, 404])('hides the form after a %s on submit', async (status) => {
    stubApi(routeWith(() => problem(status, status === 403 ? 'FORBIDDEN' : 'NOT_FOUND')));
    open();
    await fillValid();
    fireEvent.click(submit());
    await screen.findByText('Bạn không còn quyền ghi vật tư cho lịch hẹn này.');
    await waitFor(() => expect(screen.queryAllByLabelText('Số lượng (ml)')).toHaveLength(0));
  });

  it('shows nothing but a denial when the options are refused', async () => {
    const calls = stubApi(() => problem(404, 'NOT_FOUND'));
    open();
    await screen.findByText('Bạn không còn quyền ghi vật tư cho lịch hẹn này.');
    expect(screen.queryByRole('button', { name: 'Ghi xuất vật tư' })).toBeNull();
    expect(calls.map((c) => c.path)).toEqual([OPTIONS_PATH]);
  });
});

describe('consumption dialog recipes and extra materials', () => {
  it('submits the lot and expiry returned only with an extra material', async () => {
    const options = { ...OPTIONS, restrictedToNorm: false, norm: [], lots: [] };
    const calls = stubApi(
      routeWith(
        () => json(DOCUMENT, 201),
        options,
        () =>
          json({
            ...options,
            lots: [{ warehouseId: WH, productId: P4, lotCode: 'LO-01', expiryDate: '2027-01-31' }],
            extraMaterials: {
              items: [{ productId: P4, code: 'D01', name: 'Dầu D', baseUnit: 'ml' }],
              nextCursor: null,
            },
          }),
      ),
    );
    const close = open(broadViewer);
    fireEvent.click(await screen.findByRole('button', { name: 'Thêm vật tư' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Dầu D/ }));
    fireEvent.change(await screen.findByLabelText('Số lượng (ml)'), { target: { value: '3' } });
    expect(within(lots()[0]!).getByRole('option', { name: 'LO-01 (HSD 31/01/2027)' })).toBeTruthy();
    fireEvent.change(lots()[0]!, { target: { value: 'LO-01' } });
    fireEvent.click(submit());
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(posts(calls)[0]?.body).toEqual({
      warehouseId: WH,
      lines: [
        {
          productId: P4,
          enteredUnit: 'ml',
          enteredQuantity: '3',
          lotCode: 'LO-01',
          expiryDate: '2027-01-31',
        },
      ],
    });
  });

  it('blocks assigned additions on an empty recipe', async () => {
    const calls = stubApi(routeWith(() => json(DOCUMENT, 201), { ...OPTIONS, norm: [] }));
    open();
    await screen.findByText(
      'Dịch vụ này chưa có định mức vật tư. Liên hệ quản lý kho để ghi vật tư.',
    );
    expect(screen.queryByRole('button', { name: 'Thêm vật tư' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ghi xuất vật tư' })).toBeNull();
    expect(calls.filter((c) => c.search.includes('includeExtra'))).toHaveLength(0);
  });

  it('lets broad scopes add extra materials on an empty recipe', async () => {
    const calls = stubApi(
      routeWith(
        () => json(DOCUMENT, 201),
        { ...OPTIONS, restrictedToNorm: false, norm: [] },
        () =>
          json({
            ...OPTIONS,
            restrictedToNorm: false,
            norm: [],
            extraMaterials: {
              items: [{ productId: P4, code: 'D01', name: 'Dầu D', baseUnit: 'ml' }],
              nextCursor: null,
            },
          }),
      ),
    );
    const close = open(broadViewer);
    await screen.findByText('Dịch vụ này chưa có định mức vật tư.');
    fireEvent.click(screen.getByRole('button', { name: 'Thêm vật tư' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Dầu D/ }));
    const quantity = await screen.findByLabelText('Số lượng (ml)');
    await waitFor(() => expect(document.activeElement).toBe(quantity));
    fireEvent.change(quantity, { target: { value: '3' } });
    fireEvent.change(lots()[0]!, { target: { value: '__none__' } });
    fireEvent.click(submit());
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(posts(calls)[0]?.body).toEqual({
      warehouseId: WH,
      lines: [{ productId: P4, enteredUnit: 'ml', enteredQuantity: '3' }],
    });
    const search = new URLSearchParams(
      calls.find((c) => c.search.includes('includeExtra'))?.search,
    );
    expect(search.get('includeExtra')).toBe('true');
    expect(search.get('limit')).toBe('20');
  });

  it('lists extras already in the recipe or repeated across pages only once (issue 1495)', async () => {
    const calls = stubApi(
      routeWith(
        () => json(DOCUMENT, 201),
        { ...OPTIONS, restrictedToNorm: false },
        (call) => {
          const cursor = new URLSearchParams(call.search).get('cursor');
          const item = (productId: string, name: string) => ({
            productId,
            code: name.slice(0, 3),
            name,
            baseUnit: 'ml',
          });
          return json({
            ...OPTIONS,
            restrictedToNorm: false,
            extraMaterials:
              cursor === null
                ? {
                    items: [item(P1, 'Serum A'), item(P4, 'Dầu D'), item(P4, 'Dầu D')],
                    nextCursor: 'c2',
                  }
                : { items: [item(P3, 'Kem B'), item(P4, 'Dầu D')], nextCursor: null },
          });
        },
      ),
    );
    open(broadViewer);
    await screen.findByText('Định mức: 2.5 ml');
    fireEvent.click(screen.getByRole('button', { name: 'Thêm vật tư' }));
    const list = await screen.findByRole('list', { name: 'Tìm vật tư' });
    fireEvent.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.search.includes('cursor=c2'))).toHaveLength(1),
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Xem thêm' })).toBeNull());
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Dầu D · Dầu · ml']);
  });

  it('searches with the typed text after a short pause', async () => {
    const calls = stubApi(
      routeWith(() => json(DOCUMENT, 201), { ...OPTIONS, restrictedToNorm: false }),
    );
    open(broadViewer);
    await screen.findByText('Định mức: 2.5 ml');
    fireEvent.click(screen.getByRole('button', { name: 'Thêm vật tư' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm vật tư' }), {
      target: { value: 'dau' },
    });
    await waitFor(() =>
      expect(calls.some((c) => new URLSearchParams(c.search).get('q') === 'dau')).toBe(true),
    );
    await screen.findByText('Không tìm thấy vật tư phù hợp.');
  });
});
