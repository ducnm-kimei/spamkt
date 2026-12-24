import { servicePackageCreateSchema } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  createBody,
  itemsLabel,
  packageDraft,
  packageErrorKey,
  updateBody,
  type ServicePackageDto,
} from '../lib/booking/package-catalog';
import { AssetStorageError } from '../lib/portal/settings';

const S1 = '0190b2c0-0000-7000-8000-000000000040';
const S2 = '0190b2c0-0000-7000-8000-000000000041';
const pkg: ServicePackageDto = {
  id: '0190b2c0-0000-7000-8000-000000000050',
  name: 'Gói da',
  description: 'Mô tả',
  referencePriceVnd: 1000000,
  sortOrder: 0,
  status: 'active',
  kind: 'sessions',
  validDays: null,
  hasImage: false,
  imageUrl: null,
  version: 4,
  items: [
    { serviceId: S1, serviceName: 'Chăm sóc da', serviceStatus: 'active', sessionsIncluded: 6 },
    { serviceId: S2, serviceName: 'Điều trị', serviceStatus: 'active', sessionsIncluded: 4 },
  ],
  updatedAt: '2026-11-19T00:00:00.000Z',
};

const err = (status: number, code?: string) => new ApiError(status, null, 'r', code as never);

describe('packageErrorKey', () => {
  it.each([
    ['VERSION_CONFLICT', 'conflict'],
    ['SERVICE_PACKAGE_NAME_TAKEN', 'nameTaken'],
    ['SERVICE_PACKAGE_LIMIT_REACHED', 'limit'],
    ['SERVICE_PACKAGE_ARCHIVED', 'archived'],
    ['SERVICE_PACKAGE_SERVICE_INVALID', 'serviceInvalid'],
    ['SERVICE_PACKAGE_IMAGE_INVALID', 'imageInvalid'],
    ['SERVICE_PACKAGE_IMAGE_NOT_UPLOADED', 'imageNotUploaded'],
  ])('maps %s to %s', (code, key) => {
    expect(packageErrorKey(err(409, code))).toBe(key);
  });
  it('maps statuses and non-API errors', () => {
    expect(packageErrorKey(new AssetStorageError())).toBe('upload');
    expect(packageErrorKey(new Error('x'))).toBe('generic');
    expect(packageErrorKey(err(403))).toBe('forbidden');
    expect(packageErrorKey(err(404))).toBe('gone');
    expect(packageErrorKey(err(400))).toBe('invalid');
    expect(packageErrorKey(err(422))).toBe('invalid');
    expect(packageErrorKey(err(409))).toBe('generic');
    expect(packageErrorKey(err(500))).toBe('generic');
  });
});

describe('package bodies', () => {
  it('starts a new draft with one row of one session', () => {
    expect(packageDraft().items).toEqual([{ serviceId: '', sessions: '1' }]);
  });
  it('trims and nulls empty optional fields, never sends sortOrder', () => {
    const body = createBody({
      name: '  Gói  ',
      description: '  ',
      price: '',
      items: [{ serviceId: S1, sessions: '3' }],
    });
    expect(body).toEqual({
      name: 'Gói',
      description: null,
      referencePriceVnd: null,
      items: [{ serviceId: S1, sessionsIncluded: 3 }],
    });
    expect('sortOrder' in body).toBe(false);
  });
  it('updateBody is null when nothing changed', () => {
    expect(updateBody(packageDraft(pkg), pkg)).toBeNull();
  });
  it('sends only the changed field with the version', () => {
    expect(updateBody({ ...packageDraft(pkg), name: 'Gói mới' }, pkg)).toEqual({
      version: 4,
      name: 'Gói mới',
    });
  });
  it('clears the description to null', () => {
    expect(updateBody({ ...packageDraft(pkg), description: '' }, pkg)).toEqual({
      version: 4,
      description: null,
    });
  });
  it('treats a reorder or a session change as an items change, sent whole', () => {
    const draft = packageDraft(pkg);
    const reordered = updateBody({ ...draft, items: [...draft.items].reverse() }, pkg);
    expect(reordered).toEqual({
      version: 4,
      items: [
        { serviceId: S2, sessionsIncluded: 4 },
        { serviceId: S1, sessionsIncluded: 6 },
      ],
    });
    const sessions = updateBody(
      { ...draft, items: [{ ...draft.items[0]!, sessions: '7' }, draft.items[1]!] },
      pkg,
    );
    expect(sessions?.items).toHaveLength(2);
  });
  it('joins items with a middle dot', () => {
    expect(
      itemsLabel(
        pkg.items,
        (i) => `${i.name} ×${i.count}`,
        (name) => `${name} ∞`,
      ),
    ).toBe('Chăm sóc da ×6 · Điều trị ×4');
  });
  it('labels an unlimited line without a count and leaves its draft field empty', () => {
    const items = [{ ...pkg.items[0]!, sessionsIncluded: null }, pkg.items[1]!];
    expect(
      itemsLabel(
        items,
        (i) => `${i.name} ×${i.count}`,
        (name) => `${name} không giới hạn`,
      ),
    ).toBe('Chăm sóc da không giới hạn · Điều trị ×4');
    expect(packageDraft({ ...pkg, items }).items.map((i) => i.sessions)).toEqual(['', '4']);
  });
});

describe('create schema limits', () => {
  const ids = Array.from({ length: 6 }, (_, i) => `0190b2c0-0000-7000-8000-0000000000${60 + i}`);
  const row = (serviceId: string, sessionsIncluded = 1) => ({ serviceId, sessionsIncluded });
  const parse = (items: unknown[], name = 'Gói') =>
    servicePackageCreateSchema.safeParse({ name, items }).success;
  it('accepts 5 rows and rejects 6', () => {
    expect(parse(ids.slice(0, 5).map((id) => row(id)))).toBe(true);
    expect(parse(ids.map((id) => row(id)))).toBe(false);
  });
  it('rejects bad sessions, duplicates and a long name', () => {
    expect(parse([row(ids[0]!, 0)])).toBe(false);
    expect(parse([row(ids[0]!, 101)])).toBe(false);
    expect(parse([row(ids[0]!, Number.NaN)])).toBe(false);
    expect(parse([row(ids[0]!), row(ids[0]!)])).toBe(false);
    expect(parse([row(ids[0]!)], 'a'.repeat(121))).toBe(false);
  });
});

describe('time packages (S31-05b)', () => {
  const time: ServicePackageDto = {
    ...pkg,
    kind: 'time',
    validDays: 90,
    items: pkg.items.map((item) => ({ ...item, sessionsIncluded: null })),
  };

  it('updateBody is null for an unchanged time package', () => {
    expect(updateBody(packageDraft(time), time)).toBeNull();
  });

  it('sends only the changed name or validity', () => {
    const draft = packageDraft(time);
    expect(updateBody({ ...draft, name: 'Tên mới' }, time)).toEqual({
      version: 4,
      name: 'Tên mới',
    });
    expect(updateBody({ ...draft, validDays: '30' }, time)).toEqual({ version: 4, validDays: 30 });
  });

  const draft = {
    name: 'Gói',
    description: '',
    price: '',
    items: [{ serviceId: S1, sessions: '3' }],
  };

  it('creates a time package with unlimited lines', () => {
    expect(createBody({ ...draft, kind: 'time', validDays: '30' })).toEqual({
      name: 'Gói',
      description: null,
      referencePriceVnd: null,
      kind: 'time',
      validDays: 30,
      items: [{ serviceId: S1, sessionsIncluded: null }],
    });
    expect(createBody({ ...draft, kind: 'time', validDays: '' }).validDays).toBeNull();
  });

  it('creates a sessions package without kind or an empty validity', () => {
    const body = createBody({ ...draft, kind: 'sessions', validDays: '' });
    expect(body).not.toHaveProperty('kind');
    expect(body).not.toHaveProperty('validDays');
  });
});
