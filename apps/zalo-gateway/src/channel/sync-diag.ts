// What a phone sync was doing when it ended: stage, counters, frame sizes and fixed codes only.
// Never SDK text, payloads or ids (invariant 7).
import { z } from 'zod';

export const SYNC_STAGES = ['requesting', 'waiting_phone', 'conversations', 'messages'] as const;
export const SYNC_CAUSES = [
  'none',
  'connection_closed',
  'request_timeout',
  'not_listening',
  'not_confirmed',
  'phone_offline',
  'phone_stalled',
  'no_keys',
  'refused',
  'incompatible',
  'network',
  'other',
] as const;
export type SyncCause = (typeof SYNC_CAUSES)[number];

const int = z.int().nonnegative();
export const syncDiagSchema = z.strictObject({
  stage: z.enum(SYNC_STAGES),
  cause: z.enum(SYNC_CAUSES),
  durationMs: int,
  conversations: int,
  batches: int,
  /** The last transfer status the phone reported (a small number), if any. */
  deviceStatus: int.max(1_000).optional(),
  /** The last frame sent during the sync (pings excluded): its command number and size. */
  cmd: int.max(65_535).optional(),
  outBytes: int.optional(),
  inBytes: int.optional(),
  closeCode: z.int().min(1000).max(4999).optional(),
  /** The socket's error code (`ECONNRESET`, `WS_ERR_*`): 1006 carries no close reason. */
  socketError: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{1,48}$/)
    .optional(),
  /** The close reason as a constant (`CLOSE_GOING_AWAY`), only when it was short plain words. */
  closeReason: z
    .string()
    .regex(/^CLOSE_[A-Z_]{1,40}$/)
    .optional(),
});
export type SyncDiag = z.infer<typeof syncDiagSchema>;

// Matched only to choose a constant; the text is never kept.
const CAUSE_TEXT: readonly (readonly [string, SyncCause])[] = [
  ['Connection closed before', 'connection_closed'],
  ['fetch failed', 'network'], // the batch download or the id lookup over HTTP
  ['Failed to download sync data', 'network'],
  ['Request failed with status code', 'network'], // decryptGlobalID, once per request
  ['Failed to parse response data', 'network'],
  ['terminated', 'network'], // the download's connection dropped midway
  ['Request timed out', 'request_timeout'],
  ['Listener is not connected', 'not_listening'],
  ['not confirmed on the phone', 'not_confirmed'],
  ['did not answer the sync', 'phone_offline'],
  ['did not come back online', 'phone_offline'],
  ['stopped sending sync data', 'phone_stalled'],
  ['did not send the keys', 'no_keys'],
  ['Zalo refused the sync', 'refused'],
  ['libzproto) is not compatible', 'incompatible'],
];
export const syncCause = (err: unknown): SyncCause =>
  CAUSE_TEXT.find(([text]) => err instanceof Error && err.message.includes(text))?.[1] ?? 'other';

const size = (data: unknown): number | undefined => {
  if (Array.isArray(data)) return data.reduce((n: number, part) => n + (size(part) ?? 0), 0);
  const n = (data as { byteLength?: unknown } | null)?.byteLength;
  return typeof n === 'number' ? n : undefined;
};

/** One per port: `begin` at a sync, the listener and socket feed it, `end` reads it out. */
export class SyncRecorder {
  #diag: Omit<SyncDiag, 'cause' | 'durationMs'> | null = null;
  #since = 0;

  begin(now: number): void {
    this.#since = now;
    this.#diag = { stage: 'requesting', conversations: 0, batches: 0 };
  }

  end(now: number, cause: SyncCause): SyncDiag | undefined {
    const diag = this.#diag;
    this.#diag = null;
    if (!diag) return undefined;
    const durationMs = Math.max(0, Math.round(now - this.#since));
    const checked = syncDiagSchema.safeParse({ ...diag, cause, durationMs });
    return checked.success ? checked.data : undefined;
  }

  progress(event: unknown): void {
    const d = this.#diag;
    const e = event as { type?: unknown; total?: unknown } | null;
    if (!d || !e) return;
    if (e.type === 'conversations') {
      d.stage = 'messages';
      if (typeof e.total === 'number') d.conversations = e.total;
    }
  }

  syncEvent(event: unknown): void {
    const d = this.#diag;
    const e = event as { act?: unknown; data?: { status?: unknown } } | null;
    if (!d || !e) return;
    if (e.act === 'upload_batch') d.batches += 1;
    if (e.act === 'transfer_status') {
      const status = Number(e.data?.status);
      if (Number.isSafeInteger(status) && status >= 0) d.deviceStatus = status;
    }
    if (d.stage === 'requesting' || d.stage === 'waiting_phone') {
      d.stage = e.act === 'upload_batch' ? 'conversations' : 'waiting_phone';
    }
  }

  sent(payload: unknown): void {
    const d = this.#diag;
    const p = payload as { cmd?: unknown; data?: unknown } | null;
    if (!d || !p || typeof p.cmd !== 'number' || p.cmd === 2) return; // 2: ping
    d.cmd = p.cmd;
    d.outBytes = 4 + Buffer.byteLength(JSON.stringify(p.data ?? null));
  }

  received(data: unknown): void {
    const bytes = size(data);
    if (this.#diag && bytes !== undefined) this.#diag.inBytes = bytes;
  }

  socketError(code: unknown): void {
    if (this.#diag && typeof code === 'string') this.#diag.socketError = code;
  }

  closed(closeCode: number | null, reason: unknown): void {
    const d = this.#diag;
    if (!d) return;
    if (closeCode !== null) d.closeCode = closeCode;
    const text = typeof reason === 'string' ? reason : '';
    // Letters only, so never a phone or an id.
    if (/^[A-Za-z_ .-]{1,40}$/.test(text)) {
      d.closeReason = `CLOSE_${text.toUpperCase().replace(/[^A-Z]+/g, '_')}`;
    }
  }
}

// A diag with a bad field is dropped whole, so text is checked before it is kept.
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,48}$/;

/** Observes the SDK listener's private socket; does nothing where it has none (fakes). */
export function tapSocket(listener: object, recorder: SyncRecorder): void {
  const l = listener as {
    sendWs?: (payload: unknown, requireId?: boolean) => unknown;
    ws?: { addEventListener?: (type: string, handler: (event: never) => void) => void };
  };
  const send = l.sendWs;
  if (typeof send === 'function') {
    l.sendWs = function (this: unknown, payload, requireId) {
      const result = send.call(this, payload, requireId);
      recorder.sent(payload); // after: the SDK adds req_id to the payload
      return result;
    };
  }
  l.ws?.addEventListener?.('message', (event: { data?: unknown }) => recorder.received(event.data));
  l.ws?.addEventListener?.('error', (event: { error?: { code?: unknown } }) => {
    const code = event.error?.code;
    if (typeof code === 'string' && ERROR_CODE.test(code)) recorder.socketError(code);
  });
}
