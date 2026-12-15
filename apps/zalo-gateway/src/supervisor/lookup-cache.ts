// Successful phone lookups (S11-01b), RAM only: keyed by tenant, account, authenticated-session
// generation and E.164 phone. Keys and values hold full phones: never logged or persisted.
import {
  phoneLookupResultSchema,
  type PhoneLookupRequest,
  type PhoneLookupResult,
} from '@spamkt/shared';

export const LOOKUP_CACHE_MS = 10 * 60_000;
export const LOOKUP_CACHE_MAX = 5_000;

/** The provider's answer, accepted only for the very request that asked for it. */
function checked(request: PhoneLookupRequest, raw: unknown): PhoneLookupResult {
  const parsed = phoneLookupResultSchema.safeParse(raw);
  return parsed.success &&
    parsed.data.tenantId === request.tenantId &&
    parsed.data.channelAccountId === request.channelAccountId &&
    parsed.data.phone === request.phone
    ? parsed.data
    : { ...request, status: 'failed', reason: 'malformed_result' };
}

export class LookupCache {
  /** Oldest completion first. */
  readonly #found = new Map<string, { result: PhoneLookupResult; at: number }>();
  readonly #pending = new Map<string, Promise<PhoneLookupResult>>();
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /**
   * The cached result, the identical lookup already running, or `load()`. Only `found` is kept,
   * for LOOKUP_CACHE_MS from its completion; `request` is already validated and normalized.
   */
  get(
    request: PhoneLookupRequest,
    generation: number,
    load: () => Promise<PhoneLookupResult>,
  ): Promise<PhoneLookupResult> {
    const { tenantId, channelAccountId, phone } = request;
    const key = `${channelAccountId.toLowerCase()}|${tenantId.toLowerCase()}|${generation}|${phone}`;
    const hit = this.#found.get(key);
    if (hit && this.#now() - hit.at < LOOKUP_CACHE_MS) return Promise.resolve(hit.result);
    this.#found.delete(key);
    const running = this.#pending.get(key);
    if (running) return running;
    const work: Promise<PhoneLookupResult> = Promise.try(load)
      .then(
        (raw) => checked(request, raw),
        (): PhoneLookupResult => ({ ...request, status: 'failed', reason: 'provider_error' }),
      )
      .then((result) => {
        // Invalidated meanwhile: never repopulate, never remove a newer pending lookup.
        if (this.#pending.get(key) !== work) return result;
        this.#pending.delete(key);
        if (result.status === 'found') {
          this.#found.set(key, { result, at: this.#now() });
          const oldest = this.#found.keys().next();
          if (this.#found.size > LOOKUP_CACHE_MAX && !oldest.done) this.#found.delete(oldest.value);
        }
        return result;
      });
    this.#pending.set(key, work);
    return work;
  }

  /** Forgets one account's results and running lookups; other accounts keep theirs. */
  invalidate(channelAccountId: string): void {
    const prefix = `${channelAccountId.toLowerCase()}|`;
    for (const map of [this.#found, this.#pending]) {
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
    }
  }

  clear(): void {
    this.#found.clear();
    this.#pending.clear();
  }

  get size(): number {
    return this.#found.size;
  }
}
