// Sticker image resolution (ported from workshopman-crm S14-14a): a Zalo sticker message carries
// only catalogue ids, so the gateway looks the image URL up once per sticker id. Lookups are
// serialized per account with a timeout; a failure, timeout or sticker without an image resolves
// to null so the message still goes in without its picture (the web falls back to a label).
import type { InboundMessage } from '@spamkt/shared';

export type StickerSkipReason = 'no_image' | 'lookup_failed' | 'timeout';
export type StickerResolver = (stickerId: number) => Promise<string | null>;

/** The positive safe integer `content.id` stored in attachment.params, or null when malformed. */
export function stickerImageId(
  message: Pick<InboundMessage, 'msgType' | 'attachment'>,
): number | null {
  if (message.msgType !== 'chat.sticker') return null;
  const params = message.attachment?.params;
  if (!params) return null;
  try {
    const parsed: unknown = JSON.parse(params);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const id = (parsed as { id?: unknown }).id;
    return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * Resolves one sticker id at a time, sharing concurrent lookups of the same id and caching only
 * found URLs in a small LRU (max entries). `timeoutMs` bounds each provider call so a stuck Zalo
 * call never holds back the next sticker. Codes only are reported: never a URL.
 */
export function createStickerResolver({
  getImageUrl,
  onSkipped,
  max = 500,
  timeoutMs = 10_000,
}: {
  getImageUrl: (stickerId: number) => Promise<string | null>;
  onSkipped?: (reason: StickerSkipReason) => unknown;
  max?: number;
  timeoutMs?: number;
}): StickerResolver {
  const cache = new Map<number, string>();
  const inflight = new Map<number, Promise<string | null>>();
  let queue: Promise<unknown> = Promise.resolve();
  const skipped = (reason: StickerSkipReason) => {
    try {
      void Promise.resolve(onSkipped?.(reason)).catch(() => undefined);
    } catch {
      // Diagnostics never break message ingestion.
    }
  };
  async function lookup(stickerId: number): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const url = await Promise.race([
        getImageUrl(stickerId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('sticker timeout'));
          }, timeoutMs);
        }),
      ]);
      if (url === null || url.length > 2000 || !url.startsWith('https://')) {
        skipped('no_image');
        return null;
      }
      cache.set(stickerId, url);
      if (cache.size > max) cache.delete(cache.keys().next().value!);
      return url;
    } catch {
      skipped(timedOut ? 'timeout' : 'lookup_failed');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return (stickerId: number) => {
    const known = cache.get(stickerId);
    if (known !== undefined) {
      cache.delete(stickerId);
      cache.set(stickerId, known);
      return Promise.resolve(known);
    }
    let pending = inflight.get(stickerId);
    if (!pending) {
      pending = queue.then(() => lookup(stickerId));
      queue = pending;
      inflight.set(stickerId, pending);
      void pending.finally(() => inflight.delete(stickerId));
    }
    return pending;
  };
}

/**
 * Async Ingress enrichment: for a sticker without href, resolves its image URL and sets
 * `attachment.href`; anything else (already linked, no valid id, lookup failed) returns undefined
 * or the unchanged message. The raw payload already stored is never modified.
 */
export function createStickerEnricher(resolve: StickerResolver) {
  return (message: InboundMessage): Promise<InboundMessage> | undefined => {
    if (message.attachment?.href) return undefined;
    const stickerId = stickerImageId(message);
    if (stickerId === null) return undefined;
    return resolve(stickerId).then((href) =>
      href && message.attachment
        ? { ...message, attachment: { ...message.attachment, href } }
        : message,
    );
  };
}
