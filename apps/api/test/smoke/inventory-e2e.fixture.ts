// DEV/TEST ONLY: prerequisites, never inventory balances, receipts or completion outcomes.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { withTenant } from '../../src/platform/db/index.js';

type Person = { userId: string; name: string; login: string; password: string };
type Request = (
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
  status?: number,
) => Promise<Record<string, unknown>>;

export async function inventoryE2eFixture(
  ctx: { tenantId: string; host: string; owner: { login: string; password: string } },
  request: Request,
  staff: (assignment: { branchId: string; roleId: string }, name: string) => Promise<Person>,
) {
  const list = (body: Record<string, unknown>) => body.items as Record<string, unknown>[];
  const required = (value: unknown): string => {
    if (typeof value !== 'string' || !value) throw new Error('missing fixture prerequisite');
    return value;
  };
  const branchId = required(list(await request('GET', '/branches'))[0]?.id);
  const roles = list(await request('GET', '/roles'));
  const roleId = (key: string) => required(roles.find((r) => r.systemKey === key)?.id);
  const me = await request('GET', '/me');
  const user = me.user as Record<string, unknown>;
  const owner = { ...ctx.owner, userId: required(user.id), name: required(user.fullName) };
  const ktv = await staff({ branchId, roleId: roleId('technician') }, 'S8 assigned KTV');
  const otherKtv = await staff({ branchId, roleId: roleId('technician') }, 'S8 other KTV');
  const sale = await staff({ branchId, roleId: roleId('sale') }, 'S8 Sale');
  const serviceName = 'S8 inventory service';
  const serviceId = required(
    (
      await request(
        'POST',
        '/services',
        {
          name: serviceName,
          durationMinutes: 5,
          cleanupMinutes: 0,
        },
        201,
      )
    ).id,
  );
  await request('PUT', `/branches/${branchId}/services/${serviceId}`, { enabled: true });
  for (const person of [ktv, otherKtv])
    await request('PUT', `/branches/${branchId}/staff-skills/${person.userId}`, {
      isDoctor: false,
      status: 'active',
      serviceIds: [serviceId],
    });
  // A new branch has no opening hours, and the walk-in step serves the customer at any time of day.
  const booking = await request('GET', `/branches/${branchId}/booking-settings`);
  await request('PUT', `/branches/${branchId}/booking-settings`, {
    version: booking.version,
    minLeadMinutes: 0,
    maxAdvanceDays: 14,
    slotStepMinutes: 15,
    openingHours: Array.from({ length: 7 }, (_, index) => ({
      weekday: index + 1,
      opensAt: '00:00',
      closesAt: '23:59',
    })),
    closures: [],
  });
  const customerName = 'S8 inventory customer';
  const customerId = required(
    (
      await request(
        'POST',
        '/customers',
        {
          fullName: customerName,
        },
        201,
      )
    ).id,
  );
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' }).format(
    new Date(),
  );
  const appointmentId = uuidv7();
  // Same tenant-scoped prerequisite insertion as consumption.fixture.ts. Completion remains UI-only.
  await withTenant(ctx.tenantId, (tx) =>
    tx.execute(sql`
    INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by,
      contact_name, contact_phone_e164)
    VALUES (${appointmentId}::uuid, ${ctx.tenantId}::uuid, ${customerId}::uuid,
      ${branchId}::uuid, ${serviceId}::uuid, ${ktv.userId}::uuid,
      ${`${date}T10:00:00+07:00`}::timestamptz, ${`${date}T10:30:00+07:00`}::timestamptz,
      ${`${date}T10:30:00+07:00`}::timestamptz, 'in_progress', 'staff', ${owner.userId}::uuid,
      ${customerName}, '+84901234567')`),
  );
  return {
    ...ctx,
    owner,
    branchId,
    ktv,
    otherKtv,
    sale,
    serviceId,
    serviceName,
    customerId,
    customerName,
    appointmentId,
    date,
  };
}
