import { v7 as uuidv7 } from 'uuid';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appointmentCompletedSubscription } from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { campaignBookingProgressSubscriptions } from '../../src/modules/campaign/campaign-report-progress.consumer.js';
import { customerPackageAutoUseSubscription } from '../../src/modules/customer/packages/customer-package-auto-use.js';
import { inventoryAutoDeductSubscription } from '../../src/modules/inventory/auto-deduct.consumer.js';
import { WORKER_SUBSCRIPTIONS } from '../../src/platform/queue/worker.module.js';

vi.mock('../../src/modules/campaign/campaign-trigger.consumer.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/modules/campaign/campaign-trigger.consumer.js')
    >();
  return {
    ...actual,
    appointmentCompletedSubscription: {
      ...actual.appointmentCompletedSubscription,
      handle: vi.fn(),
    },
  };
});
vi.mock(
  '../../src/modules/campaign/campaign-report-progress.consumer.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../src/modules/campaign/campaign-report-progress.consumer.js')
      >();
    return {
      ...actual,
      campaignBookingProgressSubscriptions: actual.campaignBookingProgressSubscriptions.map(
        (s) => ({
          ...s,
          handle: vi.fn(),
        }),
      ),
    };
  },
);
vi.mock('../../src/modules/inventory/auto-deduct.consumer.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/modules/inventory/auto-deduct.consumer.js')>();
  return {
    ...actual,
    inventoryAutoDeductSubscription: { ...actual.inventoryAutoDeductSubscription, handle: vi.fn() },
  };
});

vi.mock(
  '../../src/modules/customer/packages/customer-package-auto-use.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../src/modules/customer/packages/customer-package-auto-use.js')
      >();
    return {
      ...actual,
      customerPackageAutoUseSubscription: {
        ...actual.customerPackageAutoUseSubscription,
        handle: vi.fn(),
      },
    };
  },
);

const subscription = WORKER_SUBSCRIPTIONS.find(({ type }) => type === 'appointment.completed')!;
const progress = campaignBookingProgressSubscriptions.find(
  ({ type }) => type === subscription.type,
)!;
const handles = [
  progress.handle,
  appointmentCompletedSubscription.handle,
  inventoryAutoDeductSubscription.handle,
  customerPackageAutoUseSubscription.handle,
];
const event = () => ({
  eventId: uuidv7(),
  tenantId: uuidv7(),
  data: { appointmentId: uuidv7(), customerId: uuidv7(), serviceId: uuidv7(), branchId: uuidv7() },
});

beforeEach(() => {
  for (const handle of handles) vi.mocked(handle).mockReset().mockResolvedValue(undefined);
});

describe('appointment.completed worker failure isolation', () => {
  it.each([0, 1, 2, 3])(
    'runs every handler and propagates rejection from handler %s',
    async (index) => {
      const error = new Error(`HANDLER_${index}_FAILED`);
      vi.mocked(handles[index]!).mockRejectedValueOnce(error);
      const input = event();
      await expect(subscription.handle(input)).rejects.toBe(error);
      for (const handle of handles) expect(handle).toHaveBeenCalledExactlyOnceWith(input);
    },
  );

  it('isolates an inventory handler that throws synchronously', async () => {
    const error = new Error('INVENTORY_THROW');
    vi.mocked(inventoryAutoDeductSubscription.handle).mockImplementationOnce(() => {
      throw error;
    });
    await expect(subscription.handle(event())).rejects.toBe(error);
    for (const handle of handles) expect(handle).toHaveBeenCalledOnce();
  });
});
