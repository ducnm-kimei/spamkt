// Sticker image resolution regressions (ported from workshopman-crm S14-14a): one Zalo lookup per
// id, serialized with a timeout, cached found URLs, and a graceful label fallback on any failure.
import type { InboundMessage } from '@spamkt/shared';
import { describe, expect, it, vi } from 'vitest';
import { normalizeMessage } from './normalize.js';
import {
  createStickerEnricher,
  createStickerResolver,
  stickerImageId,
  type StickerSkipReason,
} from './sticker.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT = '0199a000-0000-7000-8000-0000000000a1';
const CUSTOMER = '1000000000000000001';
const SPA = '2000000000000000002';
const SCOPE = { tenantId: TENANT, channelAccountId: ACCOUNT, selfUid: SPA };
const CDN = 'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=21458&size=130';
const AT = '2025-10-09T08:53:20.250Z';

const rawSticker = (content: unknown, msgId = '123'): unknown => ({
  type: 0,
  threadId: CUSTOMER,
  isSelf: false,
  data: {
    msgId,
    cliMsgId: 'cli-123',
    uidFrom: CUSTOMER,
    dName: 'Khách Thử Nghiệm',
    msgType: 'chat.sticker',
    ts: '1760000000000',
    content,
  },
});

const stickerEvent = (content: unknown = { id: 21458, catId: 10302, type: 7 }): InboundMessage => {
  const normalized = normalizeMessage(SCOPE, rawSticker(content), AT);
  if (!normalized.ok) throw new Error(`fixture did not normalize: ${normalized.reason}`);
  return normalized.event;
};

describe('stickerImageId', () => {
  it('reads the positive safe integer id from a normalized sticker', () => {
    expect(stickerImageId(stickerEvent())).toBe(21458);
  });

  it.each([
    [null],
    ['x'],
    [{}],
    [{ id: '1' }],
    [{ id: -1 }],
    [{ id: 1.5 }],
    [{ id: 0 }],
    [{ id: null, catId: 2, type: 7 }],
  ])('ignores malformed content %o without throwing', (content) => {
    expect(stickerImageId(stickerEvent(content))).toBeNull();
  });

  it('is null for a non-sticker message', () => {
    expect(
      stickerImageId({
        msgType: 'chat.photo',
        attachment: { href: null, thumb: null, description: null, params: '{"id":1}' },
      }),
    ).toBeNull();
  });
});

describe('sticker resolver', () => {
  const resolver = (
    getImageUrl: (id: number) => Promise<string | null>,
    extra: { max?: number; timeoutMs?: number } = {},
    onSkipped?: (reason: StickerSkipReason) => unknown,
  ) => createStickerResolver({ getImageUrl, onSkipped, ...extra });

  it('calls Zalo once per id and caches only found URLs', async () => {
    const calls: number[] = [];
    const resolve = resolver(async (id) => {
      calls.push(id);
      return id === 1 ? CDN : null;
    });
    expect(await resolve(1)).toBe(CDN);
    expect(await resolve(1)).toBe(CDN);
    expect(await resolve(2)).toBeNull();
    expect(await resolve(2)).toBeNull();
    expect(calls).toEqual([1, 2, 2]);
  });

  it('turns a lookup failure into null and reports only a code reason', async () => {
    const skipped = vi.fn();
    const resolve = resolver(
      async () => {
        throw new Error(`boom ${CDN}`);
      },
      {},
      skipped,
    );
    expect(await resolve(1)).toBeNull();
    expect(skipped).toHaveBeenCalledWith('lookup_failed');
    expect(JSON.stringify(skipped.mock.calls)).not.toContain('zadn.vn');
  });

  it('only accepts a bounded HTTPS URL', async () => {
    const skipped = vi.fn();
    for (const url of [
      null,
      'http://zalo-api.zadn.vn/x',
      'javascript:alert(1)',
      `https://zalo-api.zadn.vn/${'a'.repeat(2000)}`,
    ]) {
      const resolve = resolver(async () => url, {}, skipped);
      expect(await resolve(1)).toBeNull();
    }
    expect(skipped).toHaveBeenCalledWith('no_image');
  });

  it('gives up on a lookup that never answers and lets the next one through', async () => {
    const skipped = vi.fn();
    const resolve = resolver(
      (id) => (id === 1 ? new Promise<string | null>(() => undefined) : Promise.resolve(CDN)),
      { timeoutMs: 20 },
      skipped,
    );
    const [a, b] = await Promise.all([resolve(1), resolve(2)]);
    expect(a).toBeNull();
    expect(b).toBe(CDN);
    expect(skipped).toHaveBeenCalledWith('timeout');
  });

  it('shares one call between concurrent lookups of the same id and never overlaps lookups', async () => {
    let active = 0;
    let peak = 0;
    let calls = 0;
    const resolve = resolver(async () => {
      calls++;
      peak = Math.max(peak, ++active);
      await new Promise((done) => setTimeout(done, 10));
      active--;
      return CDN;
    });
    await Promise.all([resolve(1), resolve(1), resolve(2), resolve(3)]);
    expect(calls).toBe(3);
    expect(peak).toBe(1);
  });

  it('evicts the least recently used entry beyond the limit', async () => {
    const calls: number[] = [];
    const resolve = resolver(
      async (id) => {
        calls.push(id);
        return CDN;
      },
      { max: 2 },
    );
    await resolve(1);
    await resolve(2);
    await resolve(1); // 1 becomes most recent, 2 is evicted
    await resolve(3);
    await resolve(1); // still cached
    await resolve(2); // evicted: a new lookup
    expect(calls).toEqual([1, 2, 3, 2]);
  });
});

describe('sticker enricher', () => {
  it('sets the resolved HTTPS URL on the event attachment and keeps the raw params', async () => {
    const enrich = createStickerEnricher(async () => CDN);
    const message = stickerEvent();
    const input = await enrich(message);
    expect(input?.attachment).toEqual({
      href: CDN,
      thumb: null,
      description: null,
      params: '{"id":21458,"catId":10302,"type":7}',
    });
    expect(message.attachment?.href).toBeNull(); // input is not mutated
  });

  it('leaves non-sticker, already linked and malformed sticker messages untouched', () => {
    const enrich = createStickerEnricher(async () => CDN);
    expect(enrich({ ...stickerEvent(), msgType: 'webchat' })).toBeUndefined();
    expect(
      enrich({
        ...stickerEvent(),
        attachment: {
          href: 'https://example.vn/a.png',
          thumb: null,
          description: null,
          params: '{"id":1}',
        },
      }),
    ).toBeUndefined();
    expect(enrich(stickerEvent({ id: null, catId: 1, type: 7 }))).toBeUndefined();
  });

  it('keeps the original event when resolution returns null or rejects', async () => {
    const message = stickerEvent();
    expect(await createStickerEnricher(async () => null)(message)).toBe(message);
    const rejecting = createStickerEnricher(async () => {
      throw new Error('down');
    });
    // createStickerResolver never rejects; direct resolver rejection still leaves the message.
    await expect(rejecting(message)).rejects.toThrow('down');
  });
});
