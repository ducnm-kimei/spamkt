import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { allowedMediaUrl, MediaError, type MediaFetch, type MediaResponse } from '@spamkt/shared';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blocked.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  // BlockList applies IPv4 subnets to IPv4-mapped IPv6, including hex spellings.
  return !blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

export type Resolve = (host: string) => Promise<readonly { address: string; family: 4 | 6 }[]>;
const defaultResolve: Resolve = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));

export function vettedLookup(resolve: Resolve): LookupFunction {
  return (host, options, callback) => {
    void (async () => {
      let addresses: Awaited<ReturnType<Resolve>>;
      try {
        addresses = await resolve(host);
      } catch {
        callback(new MediaError('fetch_failed'), '', 0);
        return;
      }
      const first = addresses[0];
      if (!first || addresses.some(({ address }) => !isPublicAddress(address))) {
        callback(new MediaError('address_not_allowed'), '', 0);
        return;
      }
      if (options.all) callback(null, [...addresses]);
      else callback(null, first.address, first.family);
    })();
  };
}

const agent = new https.Agent({ keepAlive: false });

export function createSafeMediaFetch(opts: { resolve?: Resolve } = {}): MediaFetch {
  return async (url, init) => {
    const allowed = allowedMediaUrl(url);
    // allowedMediaUrl assumes mediaRefSchema validation; this independent entry also checks it.
    const parsed = allowed === null ? null : URL.parse(allowed);
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new MediaError('host_not_allowed');
    }
    return new Promise<MediaResponse>((resolve, reject) => {
      const fail = (error: unknown) =>
        reject(error instanceof MediaError ? error : new MediaError('fetch_failed'));
      try {
        const req = https.request(
          parsed,
          {
            method: 'GET',
            agent,
            lookup: vettedLookup(opts.resolve ?? defaultResolve),
            headers: { accept: '*/*' },
            signal: init.signal,
          },
          (res) =>
            resolve({
              status: res.statusCode ?? 0,
              redirected: false,
              headers: {
                get: (name) => {
                  const value = res.headers[name.toLowerCase()];
                  return typeof value === 'string' ? value : null;
                },
              },
              body: Readable.toWeb(res) as ReadableStream<Uint8Array>,
            }),
        );
        req.on('error', fail);
        req.end();
      } catch (error) {
        fail(error);
      }
    });
  };
}
