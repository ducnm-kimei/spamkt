// Deterministic in-memory MessagingChannel for tests and agents (CLAUDE.md invariant 10): no
// network, no timers, no randomness; ids come from a counter. Test-only: import it from
// `@spamkt/shared/testing`, never from production code (enforced in eslint.config.mjs).
import type { z } from 'zod';
import {
  NON_RETRYABLE_SEND_ERRORS,
  accountScopeSchema,
  externalIdSchema,
  inboundEventSchema,
  inboundMessageSchema,
  mediaDownloadOptionsSchema,
  lookupPhoneSchema,
  mediaRefSchema,
  phoneLookupResultSchema,
  sendCommandSchema,
  sendResultSchema,
  sessionStateSchema,
  sessionStatusSchema,
  type AccountScope,
  type ChannelKind,
  type InboundEvent,
  type InboundEventListener,
  type InboundMessage,
  type MediaDownload,
  type MediaDownloadOptions,
  type MediaRef,
  type MessagingChannel,
  type PhoneLookupResult,
  type SendCommand,
  type SendErrorCode,
  type SendResult,
  type SessionState,
  type SessionStatus,
} from './messaging.ts';

// Self echo of a successful send: the provider's RAW echo (`other_device`, no externalMessageId);
// only `emitCorrelatedEcho` gives the gateway's correlated output. `before_result`: before `send`
// resolves, as Zalo does (spike). `after_result` (default): built at `flushEchoes()` time (late echo).
export type FakeEchoOrder = 'before_result' | 'after_result' | 'none';

export interface FakeChannelOptions {
  kind?: ChannelKind;
  initialState?: SessionState;
  echo?: FakeEchoOrder;
  now?: () => Date;
  /** Called for each listener error outside `inject`; also kept in `listenerErrors`. */
  onListenerError?: (error: unknown, event: InboundEvent) => void;
}

const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');

type Delivered = { command: SendCommand; msgId: string; cliMsgId: string };
type Scope = { tenantId: string; channelAccountId: string };
const sameScope = (a: Scope, b: Scope) =>
  a.tenantId === b.tenantId && a.channelAccountId === b.channelAccountId;

/** What `findUser` answers for a phone: a found identity, or the status of a refusal. */
export type FakeLookup =
  { uid: string; globalId?: string | null } | 'not_found' | 'blocked' | 'rate_limited' | 'failed';

/** What a gateway hands the core before normalization (numeric ids, zca flags, offsets). */
export type FakeInboundInput = z.input<typeof inboundEventSchema>;

export class FakeChannel implements MessagingChannel {
  readonly kind: ChannelKind;
  /** Validated commands that reached `send` for the current account, including failed ones. */
  readonly sent: SendCommand[] = [];
  /** Errors of isolated listeners (current account); they never change the call's outcome. */
  readonly listenerErrors: unknown[] = [];
  /** Phones that reached `findUser` for the current account, in call order. */
  readonly lookups: string[] = [];

  private readonly listeners = new Set<InboundEventListener>();
  private readonly options: FakeChannelOptions;
  private readonly now: () => Date;
  // Per-account state, all cleared by stop().
  private readonly failures: SendErrorCode[] = [];
  private omitMsgIds = 0;
  private readonly media = new Map<string, MediaDownload>();
  private readonly lookupOutcomes = new Map<string, FakeLookup>();
  /** Successful sends, by their provider msgId and by their cliMsgId. */
  private readonly delivered = new Map<string, Delivered>();
  private heldEchoes: Delivered[] = [];
  private account: AccountScope | null = null;
  private current: SessionStatus | null = null;
  private seq = 0;

  constructor(options: FakeChannelOptions = {}) {
    this.options = options;
    this.kind = options.kind ?? 'zalo_personal';
    this.now = options.now ?? (() => FIXED_NOW);
  }

  /** Validates everything before binding the account, so a failed start leaves nothing behind. */
  async start(account: AccountScope): Promise<void> {
    const parsed = accountScopeSchema.parse(account);
    if (parsed.kind !== this.kind) {
      throw new Error(`FakeChannel(${this.kind}) cannot serve a ${parsed.kind} account`);
    }
    if (this.account && !sameScope(this.account, parsed)) {
      throw new Error('FakeChannel already serves another account');
    }
    const state = sessionStateSchema.parse(this.options.initialState ?? 'connected');
    const status = this.statusFor(parsed, state, null, null);
    this.account = parsed;
    await this.publish(status);
  }

  /** Forgets the account's state, then emits `disconnected` (its listener errors stay visible). */
  async stop(): Promise<void> {
    if (!this.account) return;
    this.listenerErrors.length = 0;
    await this.setState('disconnected', 'stopped');
    this.account = null;
    this.current = null;
    this.heldEchoes = [];
    this.sent.length = 0;
    this.failures.length = 0;
    this.omitMsgIds = 0;
    this.media.clear();
    this.delivered.clear();
    this.lookups.length = 0;
    this.lookupOutcomes.clear();
  }

  onEvent(listener: InboundEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  status(): SessionStatus | null {
    return this.current;
  }

  /** Moves the session to `state` and emits a status event, validated like the real contract. */
  async setState(state: SessionState, reason?: string, closeCode?: number): Promise<void> {
    const account = this.requireAccount();
    await this.publish(this.statusFor(account, state, reason ?? null, closeCode ?? null));
  }

  // Delivers a normalized gateway event; a status event becomes the session state. A failing
  // listener rejects inject (not in listenerErrors), later ones skipped: no ack, re-delivery (inv. 4).
  async inject(event: FakeInboundInput): Promise<void> {
    const selfUid = this.requireAccount().selfUid ?? null;
    const parsed = inboundEventSchema.parse(
      event.type === 'recall' ? { selfUid, ...event } : event,
    );
    this.assertScope(parsed);
    if (parsed.type === 'status') this.current = sessionStatusSchema.parse(parsed);
    for (const listener of [...this.listeners]) await listener(parsed);
  }

  /** The next `send` calls fail with these codes, one per call, in order. */
  failNextSend(...codes: SendErrorCode[]): void {
    this.failures.push(...codes);
  }

  /** The next `count` sends return no msgId (as zca may): only cliMsgId correlates their echo. */
  omitNextMsgId(count = 1): void {
    this.omitMsgIds += count;
  }

  /** Registers bytes that `downloadMedia` returns for `href` (https only, like `MediaRef`). */
  addMedia(href: string, download: MediaDownload): void {
    this.media.set(mediaRefSchema.shape.href.parse(href), download);
  }

  /** Registers what `findUser` answers for `phone` (E.164 `+84…`); unscripted phones are not found. */
  setLookup(phone: string, outcome: FakeLookup): void {
    this.lookupOutcomes.set(lookupPhoneSchema.parse(phone), outcome);
  }

  async findUser(phone: string): Promise<PhoneLookupResult> {
    const account = this.requireAccount();
    const parsed = lookupPhoneSchema.parse(phone);
    this.lookups.push(parsed);
    const scope = { tenantId: account.tenantId, channelAccountId: account.channelAccountId };
    if (this.current?.state !== 'connected') {
      return phoneLookupResultSchema.parse({ status: 'not_connected', ...scope });
    }
    const outcome = this.lookupOutcomes.get(parsed) ?? 'not_found';
    return phoneLookupResultSchema.parse(
      typeof outcome === 'string'
        ? { status: outcome, ...scope }
        : { status: 'found', ...scope, uid: outcome.uid, globalId: outcome.globalId ?? null },
    );
  }

  async send(command: SendCommand): Promise<SendResult> {
    const parsed = sendCommandSchema.parse(command);
    const account = this.assertScope(parsed);
    this.sent.push(parsed);
    const { tenantId, channelAccountId, externalMessageId } = parsed;
    const base = { tenantId, channelAccountId, externalMessageId };
    const forced = this.failures.shift();
    const error = forced ?? (this.current?.state === 'connected' ? null : 'not_connected');
    if (error) {
      const retryable = !NON_RETRYABLE_SEND_ERRORS.includes(error);
      return sendResultSchema.parse({ status: 'failed', ...base, error, retryable });
    }

    this.seq += 1;
    const externalEventId = `fake-msg-${this.seq}`;
    const cliMsgId = `fake-cli-${this.seq}`;
    const sentAt = this.now().toISOString();
    const delivered = { command: parsed, msgId: externalEventId, cliMsgId };
    const omitted = this.omitMsgIds > 0;
    if (omitted) this.omitMsgIds -= 1;
    else this.delivered.set(externalEventId, delivered);
    this.delivered.set(cliMsgId, delivered);
    if (this.options.echo === 'before_result') {
      await this.emit(this.rawEcho(account, delivered));
    } else if (this.options.echo !== 'none') {
      this.heldEchoes.push(delivered);
    }
    const ids = { externalEventId: omitted ? null : externalEventId, cliMsgId };
    return sendResultSchema.parse({ status: 'sent', ...base, ...ids, sentAt });
  }

  /** Delivers echoes held by `echo: 'after_result'`, oldest first. */
  async flushEchoes(): Promise<void> {
    const account = this.requireAccount();
    const held = this.heldEchoes;
    this.heldEchoes = [];
    for (const echo of held) await this.emit(this.rawEcho(account, echo));
  }

  /**
   * Emits the echo of `command` as the gateway delivers it once matched with its result. Throws
   * unless `command` was sent successfully and `providerId` is the msgId or cliMsgId of that send.
   */
  async emitCorrelatedEcho(command: SendCommand, providerId: string): Promise<void> {
    const parsed = sendCommandSchema.parse(command);
    const account = this.assertScope(parsed);
    const found = this.delivered.get(externalIdSchema.parse(providerId));
    if (!found || JSON.stringify(found.command) !== JSON.stringify(parsed)) {
      throw new Error('FakeChannel: no successful send of this command returned this id');
    }
    await this.emit(
      inboundMessageSchema.parse({
        ...this.echoBase(account, found),
        direction: 'outbound',
        origin: parsed.origin,
        externalMessageId: parsed.externalMessageId,
      }),
    );
  }

  async downloadMedia(ref: MediaRef, options?: MediaDownloadOptions): Promise<MediaDownload> {
    const parsed = mediaRefSchema.parse(ref);
    this.assertScope(parsed);
    const { maxBytes } = mediaDownloadOptionsSchema.parse(options);
    const found = this.media.get(parsed.href);
    if (!found) throw new Error('FakeChannel: no media registered for this href');
    if (found.bytes.byteLength > maxBytes) {
      throw new Error(`FakeChannel: media exceeds maxBytes (${maxBytes})`);
    }
    return { contentType: found.contentType, bytes: found.bytes.slice() };
  }

  private statusFor(
    account: AccountScope,
    state: SessionState,
    reason: string | null,
    closeCode: number | null,
  ): SessionStatus {
    const at = this.now().toISOString();
    return sessionStatusSchema.parse({
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      state,
      selfUid: account.selfUid ?? null,
      reason,
      closeCode,
      lastProbeAt: state === 'connected' ? at : (this.current?.lastProbeAt ?? null),
      at,
    });
  }

  private async publish(status: SessionStatus): Promise<void> {
    this.current = status;
    await this.emit({ type: 'status', ...status });
  }

  private echoBase(account: AccountScope, { command, msgId, cliMsgId }: Delivered) {
    const now = this.now().toISOString();
    return {
      type: 'message',
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      externalEventId: msgId,
      cliMsgId,
      threadType: command.threadType,
      threadId: command.threadId,
      senderUid: account.selfUid ?? null,
      senderName: null,
      msgType: 'webchat',
      ts: now,
      receivedAt: now,
      quoteMsgId: command.quoteMsgId,
      text: command.content.text,
      attachment: null,
    } as const;
  }

  /** The provider's own echo: provider ids only, so uncorrelated (`other_device`). */
  private rawEcho(account: AccountScope, delivered: Delivered): InboundMessage {
    return inboundMessageSchema.parse({
      ...this.echoBase(account, delivered),
      direction: 'outbound',
      origin: 'other_device',
      externalMessageId: null,
    });
  }

  /** Isolated emit: listener errors are recorded, never thrown (status events, echoes). */
  private async emit(event: InboundEvent): Promise<void> {
    for (const listener of [...this.listeners]) {
      try {
        await listener(event);
      } catch (error) {
        this.listenerErrors.push(error);
        this.options.onListenerError?.(error, event);
      }
    }
  }

  private requireAccount(): AccountScope {
    if (!this.account) throw new Error('FakeChannel is not started');
    return this.account;
  }

  private assertScope(value: Scope): AccountScope {
    const account = this.requireAccount();
    if (!sameScope(value, account)) {
      throw new Error('FakeChannel: scope does not match the started account');
    }
    return account;
  }
}
