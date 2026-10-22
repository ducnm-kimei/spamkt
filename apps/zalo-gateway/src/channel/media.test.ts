// Bounded media downloads over an injected fetcher: no network, no real Zalo (invariant 10).
import { DEFAULT_MEDIA_MAX_BYTES, type AccountScope } from '@spamkt/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  allowedMediaUrl,
  DEFAULT_MEDIA_TIMEOUT_MS,
  downloadMedia,
  MediaError,
  safeContentType,
  type MediaDeps,
  type MediaFetch,
  type MediaResponse,
} from './media.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT = '0199a000-0000-7000-8000-0000000000a1';
const OTHER = '0199a000-0000-7000-8000-0000000000a2';
const OTHER_TENANT = '0199a000-0000-7000-8000-000000000002';
const HREF = 'https://f21-zpc.zdn.vn/jpg/123/secret-token.jpg?sig=abc';
const account: AccountScope = {
  tenantId: TENANT,
  channelAccountId: ACCOUNT,
  kind: 'zalo_personal',
};
const ref = (href = HREF, scope: Partial<AccountScope> = {}) => ({
  tenantId: TENANT,
  channelAccountId: ACCOUNT,
  externalEventId: '9001',
  href,
  ...scope,
});

function timers() {
  const due: { fn: () => void; ms: number }[] = [];
  const scheduler = {
    setTimeout: vi.fn((fn: () => void, ms: number) => {
      const d = { fn, ms };
      due.push(d);
      return d;
    }),
    clearTimeout: vi.fn((d: unknown) => void due.splice(due.indexOf(d as never), 1)),
  };
  const fire = () => due.splice(0).forEach((d) => d.fn());
  return { scheduler, due, fire };
}

const respond = (body: ConstructorParameters<typeof Response>[0], init: ResponseInit = {}) =>
  new Response(body, { status: 200, ...init }) as unknown as MediaResponse;

function setup(fetch: MediaFetch, extra: Partial<MediaDeps> = {}) {
  const t = timers();
  const spy = vi.fn(fetch);
  const deps: MediaDeps = { account, fetch: spy, scheduler: t.scheduler, ...extra };
  return { ...t, fetch: spy, deps };
}

const stream = (chunks: Uint8Array[], stall = false) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk);
      if (!stall) c.close();
    },
  });

/** Rejects with a MediaError whose code and message carry nothing but the code. */
async function expectCode(p: Promise<unknown>, code: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MediaError);
  expect((err as MediaError).code).toBe(code);
  expect(String((err as Error).message)).toBe(code);
  expect(JSON.stringify(err)).not.toMatch(/zdn|secret|token|sig=/);
}

describe('media host allowlist', () => {
  it.each([
    'https://f21-zpc.zdn.vn/jpg/1/a.jpg',
    'https://zdn.vn/a',
    'https://Video.DLMD.me/v.mp4?x=1',
    'https://a.b.dlmd.me/file.pdf#frag',
  ])('allows %s', (href) => {
    expect(allowedMediaUrl(href)).not.toBeNull();
    expect(allowedMediaUrl(href)).not.toContain('#');
  });

  it.each([
    'http://f21-zpc.zdn.vn/a.jpg', // not https
    'https://user:pw@f21-zpc.zdn.vn/a.jpg', // credentials
    'https://f21-zpc.zdn.vn:8443/a.jpg', // non-default port
    'https://evilzdn.vn/a.jpg', // suffix without a dot boundary
    'https://zdn.vn.evil.test/a.jpg',
    'https://cdn.example.test/m',
    'https://localhost/a',
    'https://127.0.0.1/a',
    'https://2130706433/a', // decimal IPv4
    'https://[::1]/a',
    'https://10.0.0.5/a',
    'file:///etc/passwd',
    'not a url',
  ])('refuses %s', (href) => {
    expect(allowedMediaUrl(href)).toBeNull();
  });

  it('never calls the fetcher for a refused host, IP or credentials', async () => {
    for (const href of [
      'https://cdn.example.test/m',
      'https://f21-zpc.zdn.vn:444/m',
      'https://169.254.169.254/latest',
      'https://u:p@f21-zpc.zdn.vn/m',
    ]) {
      const s = setup(async () => respond('x'));
      const code = /169|u:p/.test(href) ? 'invalid_ref' : 'host_not_allowed';
      await expectCode(downloadMedia(ref(href), undefined, s.deps), code);
      expect(s.fetch).not.toHaveBeenCalled();
    }
  });
});

describe('media scope', () => {
  it('refuses another account or tenant reference before fetching', async () => {
    for (const scope of [{ channelAccountId: OTHER }, { tenantId: OTHER_TENANT }]) {
      const s = setup(async () => respond('x'));
      await expectCode(downloadMedia(ref(HREF, scope), undefined, s.deps), 'scope_mismatch');
      expect(s.fetch).not.toHaveBeenCalled();
    }
  });

  it('refuses before start and malformed references or options', async () => {
    const s = setup(async () => respond('x'), { account: null });
    await expectCode(downloadMedia(ref(), undefined, s.deps), 'not_started');
    const t = setup(async () => respond('x'));
    await expectCode(downloadMedia({ ...ref(), extra: 1 }, undefined, t.deps), 'invalid_ref');
    await expectCode(downloadMedia(ref(), { maxBytes: 0 }, t.deps), 'invalid_ref');
    expect(s.fetch).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
  });
});

describe('media download', () => {
  it('fetches the allowlisted URL without redirects or credentials and returns the bytes', async () => {
    const s = setup(async () =>
      respond(stream([new Uint8Array([1, 2]), new Uint8Array([3])]), {
        headers: { 'content-type': 'image/JPEG; charset=x', 'content-length': '3' },
      }),
    );
    const got = await downloadMedia(ref(), undefined, s.deps);
    expect(got).toEqual({ contentType: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]) });
    expect(s.fetch).toHaveBeenCalledWith(
      HREF,
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
      }),
    );
    expect(s.scheduler.setTimeout).toHaveBeenCalledWith(
      expect.any(Function),
      DEFAULT_MEDIA_TIMEOUT_MS,
    );
    expect(s.due).toEqual([]); // the timer is cleared
  });

  it.each([
    ['text/html', 'application/octet-stream'],
    ['image/svg+xml', 'application/octet-stream'],
    [null, 'application/octet-stream'],
    ['audio/aac', 'audio/aac'],
    ['video/mp4', 'video/mp4'],
    ['application/pdf', 'application/pdf'],
  ])('content type %s is stored as %s', (header, expected) => {
    expect(safeContentType(header)).toBe(expected);
  });

  it('refuses redirects instead of following them', async () => {
    for (const res of [
      respond(null, { status: 302, headers: { location: 'https://127.0.0.1/' } }),
      respond(null, { status: 307, headers: { location: 'https://a.zdn.vn/' } }),
      { ...respond('x'), status: 200, redirected: true, headers: new Headers() },
    ]) {
      const s = setup(async () => res);
      await expectCode(downloadMedia(ref(), undefined, s.deps), 'redirect_refused');
      expect(s.fetch).toHaveBeenCalledOnce();
    }
  });

  it('fails other non-200 answers with a stable code', async () => {
    for (const status of [204, 206, 404, 500]) {
      const s = setup(async () => respond(null, { status }));
      await expectCode(downloadMedia(ref(), undefined, s.deps), 'http_error');
    }
  });

  it('refuses a declared Content-Length over maxBytes before reading the body', async () => {
    const getReader = vi.fn();
    const headers = new Headers({ 'content-length': '11' });
    const s = setup(async () => ({ status: 200, headers, body: { getReader } as never }));
    await expectCode(downloadMedia(ref(), { maxBytes: 10 }, s.deps), 'too_large');
    expect(getReader).not.toHaveBeenCalled();
    for (const length of ['abc', '-1', String(DEFAULT_MEDIA_MAX_BYTES + 1)]) {
      const t = setup(async () => respond('x', { headers: { 'content-length': length } }));
      await expectCode(downloadMedia(ref(), { maxBytes: 1e12 }, t.deps), 'too_large');
    }
  });

  it('aborts a stream that outgrows maxBytes despite a small or missing Content-Length', async () => {
    const chunks = [new Uint8Array(6), new Uint8Array(6), new Uint8Array(6)];
    let signal: AbortSignal | undefined;
    const s = setup(async (_url, init) => {
      signal = init.signal;
      return respond(stream(chunks, true), { headers: { 'content-length': '4' } });
    });
    await expectCode(downloadMedia(ref(), { maxBytes: 10 }, s.deps), 'too_large');
    expect(signal?.aborted).toBe(true);
    const t = setup(async () => respond(stream(chunks)));
    await expectCode(downloadMedia(ref(), { maxBytes: 10 }, t.deps), 'too_large');
    const exact = setup(async () => respond(stream(chunks.slice(0, 2))));
    const got = await downloadMedia(ref(), { maxBytes: 12 }, exact.deps);
    expect(got.bytes.byteLength).toBe(12);
  });

  it('times out a fetch that never answers and aborts its signal', async () => {
    let signal: AbortSignal | undefined;
    const s = setup(
      (_url, init) => {
        signal = init.signal;
        return new Promise(() => undefined); // ignores the signal
      },
      { timeoutMs: 5_000 },
    );
    const p = downloadMedia(ref(), undefined, s.deps);
    expect(s.scheduler.setTimeout).toHaveBeenCalledWith(expect.any(Function), 5_000);
    s.fire();
    await expectCode(p, 'timeout');
    expect(signal?.aborted).toBe(true);
  });

  it('times out a body that stalls', async () => {
    const s = setup(async () => respond(stream([new Uint8Array(1)], true)));
    const p = downloadMedia(ref(), undefined, s.deps);
    await new Promise((r) => setImmediate(r));
    s.fire();
    await expectCode(p, 'timeout');
  });

  it('maps a fetcher failure to fetch_failed without its message', async () => {
    const s = setup(async () => {
      throw new TypeError(`fetch failed: ${HREF}`);
    });
    await expectCode(downloadMedia(ref(), undefined, s.deps), 'fetch_failed');
    expect(s.due).toEqual([]);
  });
});
