import type { QueryClient } from '@tanstack/react-query';
import { BookingSettingsPage } from '../../components/settings/booking/booking-settings-page';
import type { ServicePackageDto } from '../../lib/booking/package-catalog';
import { json, managerMe, mockApi, ownerMe, renderScreen, uid, type Call } from './api-harness';

const NONE = { all: false, branchIds: [], assigned: false, own: false };
export const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...NONE, all: true } },
};
export const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...NONE, branchIds: [uid(2)] } },
};
export const noAccess = { ...ownerMe, permissions: {} };

export const svc = (n: number, name: string, status = 'active') => ({
  id: uid(n),
  name,
  category: null,
  description: null,
  durationMinutes: 45,
  cleanupMinutes: 10,
  priceVnd: 350000,
  requiresDoctor: false,
  resourceKind: null,
  sortOrder: 0,
  status,
  version: 1,
  updatedAt: '2026-11-19T00:00:00.000Z',
});
export const services = [
  svc(40, 'Chăm sóc da'),
  svc(41, 'Điều trị'),
  svc(42, 'Massage'),
  svc(43, 'Gội đầu'),
  svc(44, 'Waxing'),
  svc(45, 'Nail'),
  svc(46, 'Peel cũ', 'archived'),
];
export const pkgOf = (n: number, over: Partial<ServicePackageDto> = {}): ServicePackageDto => ({
  id: uid(n),
  name: `Gói ${n}`,
  description: null,
  referencePriceVnd: 1500000,
  sortOrder: 0,
  status: 'active',
  kind: 'sessions',
  validDays: null,
  hasImage: false,
  imageUrl: null,
  version: 2,
  items: [
    {
      serviceId: uid(40),
      serviceName: 'Chăm sóc da',
      serviceStatus: 'active',
      sessionsIncluded: 6,
    },
    { serviceId: uid(41), serviceName: 'Điều trị', serviceStatus: 'active', sessionsIncluded: 4 },
  ],
  updatedAt: '2026-11-19T00:00:00.000Z',
  ...over,
});

export function setup({
  me = owner as unknown,
  items = [pkgOf(50), pkgOf(51, { name: 'Gói cũ', status: 'archived' })],
  loadError,
  writeError,
  serviceList = services,
  servicesError,
  client,
}: {
  me?: unknown;
  items?: ServicePackageDto[];
  loadError?: () => Response | Promise<Response> | undefined;
  writeError?: () => Response | undefined;
  serviceList?: unknown[];
  servicesError?: () => Response;
  client?: QueryClient;
} = {}) {
  let current = [...items];
  const calls = mockApi((call: Call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    if (call.path === '/services' && call.method === 'GET')
      return servicesError?.() ?? json({ items: serviceList });
    if (call.path === '/service-packages' && call.method === 'GET')
      return loadError?.() ?? json({ items: current });
    if (call.path === '/service-packages' && call.method === 'POST') {
      const failed = writeError?.();
      if (failed) return failed;
      const created = pkgOf(90, { name: String(call.body.name), version: 1 });
      current = [...current, created];
      return json(created, 201);
    }
    if (call.path.startsWith('/service-packages/') && call.method === 'PATCH') {
      const failed = writeError?.();
      if (failed) return failed;
      const item = current.find((p) => call.path === `/service-packages/${p.id}`)!;
      const updated = { ...item, ...call.body, version: item.version + 1 } as ServicePackageDto;
      current = current.map((p) => (p.id === item.id ? updated : p));
      return json(updated);
    }
    return undefined;
  });
  renderScreen(<BookingSettingsPage />, client);
  return calls;
}
export const pkgCalls = (calls: Call[]) =>
  calls.filter((c) => c.path.startsWith('/service-packages'));
export const pkgGets = (calls: Call[]) => pkgCalls(calls).filter((c) => c.method === 'GET');
export const pkgPatches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH');
export const pkgPosts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');
