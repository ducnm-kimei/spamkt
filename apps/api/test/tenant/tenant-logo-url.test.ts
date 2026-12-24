// Signing the logo URL must never make the tenant profile fail (S1-12f).
import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { TenantService } from '../../src/modules/tenant/tenant.service.js';
import type { BrandingStorage } from '../../src/platform/storage/branding-storage.js';

const row = {
  id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d',
  name: 'Spa',
  slug: 'spa',
  settings: {
    logoKey:
      'tenants/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d/branding/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e',
    logoContentType: 'image/png',
  },
};
const profileWith = async (createReadUrl: () => Promise<string>) => {
  const service = new TenantService(
    { tenantRootDomain: 'spa.localhost' } as never,
    {} as never,
    {} as never,
    {
      available: true,
      createReadUrl: vi.fn(createReadUrl),
    } as unknown as BrandingStorage,
    {} as never,
  );
  return (
    service as unknown as {
      project(
        r: typeof row,
        warnings: [],
        brand: string | null,
      ): Promise<{ logoUrl: string | null }>;
    }
  ).project(row, [], null);
};

describe('logoUrl signing', () => {
  it('is null when the storage throws', async () => {
    expect((await profileWith(() => Promise.reject(new Error('down')))).logoUrl).toBeNull();
  });
  it('is null when the storage returns a non-URL string', async () => {
    expect((await profileWith(() => Promise.resolve('not a url'))).logoUrl).toBeNull();
  });
  it('passes a real URL through', async () => {
    expect(
      (await profileWith(() => Promise.resolve('http://s3.local/b/k?X-Amz-Signature=1'))).logoUrl,
    ).toContain('X-Amz-Signature');
  });
});
