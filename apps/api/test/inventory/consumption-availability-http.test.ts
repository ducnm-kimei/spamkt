// S8-17a: consumption availability is a private capability read with its own consume gate.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, json } from '../support/session-http.js';
import { consumptionWorld } from './consumption.fixture.js';

let world: Awaited<ReturnType<typeof consumptionWorld>>;
const path = '/inventory/appointments/availability';

beforeAll(async () => {
  world = await consumptionWorld();
}, 60_000);
afterAll(async () => {
  await world?.close();
});

describe('appointment consumption availability', () => {
  it('returns only the enabled capability and does not change tenant state', async () => {
    const before = await world.snapshot(world.apptA1);
    const reply = await world.get('owner', path);

    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(json(reply.text)).toEqual({ enabled: true });
    expect(Object.keys(json(reply.text))).toEqual(['enabled']);
    expect(reply.text).not.toContain(world.customerCanary);
    expect(reply.text).not.toContain(world.c1);
    expect(await world.snapshot(world.apptA1)).toEqual(before);
  });

  it.each(['assigned', 'branch', 'all'] as const)(
    'allows consume-only %s access without an appointment context',
    async (scope) => {
      await world.setPermissions(
        'tech2',
        [{ permission: 'inventory.consume', scope }],
        [world.branchB],
      );
      const before = await world.snapshot(world.apptA1);
      const reply = await world.get('tech2', path);
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(json(reply.text)).toEqual({ enabled: true });
      expect(await world.snapshot(world.apptA1)).toEqual(before);
    },
  );

  it('reloads consume permission after a warmed read even with a stale permission cache', async () => {
    const role = await world.setPermissions(
      'tech',
      [{ permission: 'inventory.consume', scope: 'assigned' }],
      [world.branchA],
    );
    const warm = await world.get('tech', path);
    expect(warm.status, warm.text).toBe(200);
    await role.revoke('inventory.consume', { invalidateCache: false });
    const reply = await world.get('tech', path);
    expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
  });

  it.each([
    ['doctor', '403 PERMISSION_DENIED'],
    ['sale', '403 PERMISSION_DENIED'],
    ['ownerC', '403 INVENTORY_DISABLED'],
  ] as const)('checks the consume permission and plan for %s', async (actor, expected) => {
    const reply = await world.get(actor, path);
    expect(codeOf(reply), reply.text).toBe(expected);
  });

  it('does not treat inventory.manage as inventory.consume', async () => {
    await world.setPermissions(
      'mgrA',
      [{ permission: 'inventory.manage', scope: 'branch' }],
      [world.branchA],
    );

    const reply = await world.get('mgrA', path);
    expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
  });
});
