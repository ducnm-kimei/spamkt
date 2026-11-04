import { describe, expect, it, vi } from 'vitest';
import { MediaError, type MediaRequestInit } from '@spamkt/shared';
import {
  createSafeMediaFetch,
  isPublicAddress,
  vettedLookup,
  type Resolve,
} from '../../../src/modules/chat/media/safe-fetch.js';

const publicAnswers = [
  { address: '8.8.8.8', family: 4 },
  { address: '2606:4700::1111', family: 6 },
] as const;
const callLookup = (resolve: Resolve, all = false) =>
  new Promise<unknown>((done, reject) => {
    vettedLookup(resolve)('cdn.test', { all }, (error, address, family) => {
      if (error) reject(error);
      else done({ address, family });
    });
  });

describe('public address classification', () => {
  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.0.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '64:ff9b::808:808',
    '100::1',
    '2001::1',
    '2001:db8::1',
    'fd00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1',
    'invalid',
    '',
  ])('refuses %s', (ip) => expect(isPublicAddress(ip)).toBe(false));

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8'])('allows %s', (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );
});

describe('vetted lookup without sockets', () => {
  it('pins the first of all vetted addresses', async () => {
    const resolve = vi.fn(async () => publicAnswers);
    await expect(callLookup(resolve)).resolves.toEqual({ address: '8.8.8.8', family: 4 });
    expect(resolve).toHaveBeenCalledExactlyOnceWith('cdn.test');
  });
  it('honours the all option', async () => {
    await expect(callLookup(async () => publicAnswers, true)).resolves.toEqual({
      address: publicAnswers,
      family: undefined,
    });
  });
  it.each(
    (
      [
        [],
        [{ address: '10.0.0.5', family: 4 }],
        [...publicAnswers, { address: '10.0.0.5', family: 4 }],
      ] satisfies Awaited<ReturnType<Resolve>>[]
    ).map((answers) => ({ answers })),
  )('refuses unsafe answers %j', async ({ answers }) => {
    await expect(callLookup(async () => answers)).rejects.toMatchObject({
      code: 'address_not_allowed',
      message: 'address_not_allowed',
    });
  });
  it('sanitizes resolution errors', async () => {
    const error = await callLookup(async () => {
      throw new Error('sensitive URL');
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(MediaError);
    expect(error).toMatchObject({ code: 'fetch_failed', message: 'fetch_failed' });
    expect(error).not.toHaveProperty('cause');
  });
});

describe('safe fetch host gate', () => {
  it.each([
    'https://minio:9000/x',
    'https://example.com/x',
    'https://localhost/x',
    'http://f1.zdn.vn/x',
    'https://user:secret@f1.zdn.vn/x',
  ])('refuses %s before resolution', async (url) => {
    const resolve = vi.fn<Resolve>();
    const init: MediaRequestInit = {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      signal: new AbortController().signal,
    };
    await expect(createSafeMediaFetch({ resolve })(url, init)).rejects.toMatchObject({
      code: 'host_not_allowed',
    });
    expect(resolve).not.toHaveBeenCalled();
  });
});
