// Deterministic in-memory MessagingChannel for tests and agents (CLAUDE.md invariant 10): no
// network, no timers, no randomness; ids come from a counter. Test-only: import it from
// `@spamkt/shared/testing`, never from production code (enforced in eslint.config.mjs).
import {
  NON_RETRYABLE_SEND_ERRORS,
  accountScopeSchema,
  externalIdSchema,
  inboundEventSchema,
  inboundMessageSchema,
  mediaRefSchema,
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
  type SendCommand,
  type SendErrorCode,
  type SendResult,
  type SessionState,
  type SessionStatus,
} from './messaging.js';

// Self echo of a successful send. Both modes emit what the provider sends: the RAW echo, with
// provider ids only (`other_device`, `externalMessageId: null`). Correlating it is the gateway's
// job; `emitCorrelatedEcho` is the only way to get the gateway's correlated output.
// - `before_result`: emitted before `send` resolves, as Zalo does (spike).
// - `after_result` (default): held until `flushEchoes()`, so the result arrives first.
// - `none`: no echo.
export type FakeEchoOrder = 'before_result' | 'after_result' | 'none';

export interface FakeChannelOptions {
  kind?: ChannelKind;
  initialState?: SessionState;
  echo?: FakeEchoOrder;
  now?: () => Date;
  /** Called for each listener that throws or rejects; the error is also kept in `listenerErrors`. */
  onListenerError?: (error: unknown, event: InboundEvent) => void;
}

const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');

type Delivered = { command: SendCommand; cliMsgId: string };

export class FakeChannel implements MessagingChannel {
  readonly kind: ChannelKind;
  /** Validated commands that reached `send` for the current account, including failed ones. */
  readonly sent: SendCommand[] = [];
  /** Errors thrown by listeners; they never change the outcome of the call that emitted. */
  readonly listenerErrors: unknown[] = [];

  private readonly listeners = new Set<InboundEventListener>();
  private readonly options: FakeChannelOptions;
  private readonly now: () => Date;
  // Per-account state, all cleared by stop().
  private readonly failures: SendErrorCode[] = [];
  private readonly media = new Map<string, MediaDownload>();
  /** Successful sends, by the provider msgId their result returned. */
  private readonly delivered = new Map<string, Delivered>();
  private heldEchoes: InboundMessage[] = [];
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
    const bound = this.account;
    if (
      bound &&
      (bound.channelAccountId !== parsed.channelAccountId || bound.tenantId !== parsed.tenantId)
    ) {
      throw new Error('FakeChannel already serves another account');
    }
    const state = sessionStateSchema.parse(this.options.initialState ?? 'connected');
    const status = this.statusFor(parsed, state, null, null);
    this.account = parsed;
    await this.publish(status);
  }

  /** Emits `disconnected`, then forgets the account and all its state; `start` may serve another. */
  async stop(): Promise<void> {
    if (!this.account) return;
    await this.setState('disconnected', 'stopped');
    this.account = null;
    this.current = null;
    this.heldEchoes = [];
    this.sent.length = 0;
    this.failures.length = 0;
    this.media.clear();
    this.delivered.clear();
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

  /** Delivers an event as if the provider sent it. It must belong to the started account. */
  async inject(event: InboundEvent): Promise<void> {
    const parsed = inboundEventSchema.parse(event);
    this.assertScope(parsed);
    await this.emit(parsed);
  }

  /** The next `send` calls fail with these codes, one per call, in order. */
  failNextSend(...codes: SendErrorCode[]): void {
    this.failures.push(...codes);
  }

  /** Registers bytes that `downloadMedia` returns for `href` (https only, like `MediaRef`). */
  addMedia(href: string, download: MediaDownload): void {
    this.media.set(mediaRefSchema.shape.href.parse(href), download);
  }

  async send(command: SendCommand): Promise<SendResult> {
    const parsed = sendCommandSchema.parse(command);
    this.assertScope(parsed);
    this.sent.push(parsed);
    const base = {
      tenantId: parsed.tenantId,
      channelAccountId: parsed.channelAccountId,
      externalMessageId: parsed.externalMessageId,
    };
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
    this.delivered.set(externalEventId, { command: parsed, cliMsgId });
    if (this.options.echo === 'before_result') {
      await this.emit(this.rawEcho(parsed, externalEventId, cliMsgId));
    } else if (this.options.echo !== 'none') {
      this.heldEchoes.push(this.rawEcho(parsed, externalEventId, cliMsgId));
    }
    return sendResultSchema.parse({ status: 'sent', ...base, externalEventId, sentAt });
  }

  /** Delivers echoes held by `echo: 'after_result'`, oldest first. */
  async flushEchoes(): Promise<void> {
    this.requireAccount();
    const held = this.heldEchoes;
    this.heldEchoes = [];
    for (const echo of held) await this.emit(echo);
  }

  /**
   * Emits the echo of `command` as the gateway delivers it once matched with its result. Throws
   * unless `command` was sent successfully and `externalEventId` is the id its result returned.
   */
  async emitCorrelatedEcho(command: SendCommand, externalEventId: string): Promise<void> {
    const parsed = sendCommandSchema.parse(command);
    this.assertScope(parsed);
    const found = this.delivered.get(externalIdSchema.parse(externalEventId));
    if (!found || JSON.stringify(found.command) !== JSON.stringify(parsed)) {
      throw new Error('FakeChannel: no successful send of this command returned this id');
    }
    const account = this.requireAccount();
    await this.emit(
      inboundMessageSchema.parse({
        ...this.echoBase(account, parsed, externalEventId, found.cliMsgId),
        direction: 'outbound',
        origin: parsed.origin,
        externalMessageId: parsed.externalMessageId,
      }),
    );
  }

  async downloadMedia(ref: MediaRef, options: MediaDownloadOptions): Promise<MediaDownload> {
    const parsed = mediaRefSchema.parse(ref);
    this.assertScope(parsed);
    const { maxBytes } = options;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new Error('FakeChannel: maxBytes must be a positive integer');
    }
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
    // A probe answered for another account never counts for this one.
    const previous =
      this.current?.channelAccountId === account.channelAccountId ? this.current : null;
    return sessionStatusSchema.parse({
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      state,
      selfUid: this.selfUid(account),
      reason,
      closeCode,
      lastProbeAt: state === 'connected' ? at : (previous?.lastProbeAt ?? null),
      at,
    });
  }

  private async publish(status: SessionStatus): Promise<void> {
    this.current = status;
    await this.emit({ type: 'status', ...status });
  }

  private selfUid(account: AccountScope): string {
    return account.selfUid ?? `fake-self-${account.channelAccountId}`;
  }

  private echoBase(account: AccountScope, command: SendCommand, msgId: string, cliMsgId: string) {
    const now = this.now().toISOString();
    return {
      type: 'message',
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      externalEventId: msgId,
      cliMsgId,
      threadType: command.threadType,
      threadId: command.threadId,
      senderUid: this.selfUid(account),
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
  private rawEcho(command: SendCommand, msgId: string, cliMsgId: string): InboundMessage {
    const account = this.requireAccount();
    return inboundMessageSchema.parse({
      ...this.echoBase(account, command, msgId, cliMsgId),
      direction: 'outbound',
      origin: 'other_device',
      externalMessageId: null,
    });
  }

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

  private assertScope(value: { tenantId: string; channelAccountId: string }): void {
    const { channelAccountId, tenantId } = this.requireAccount();
    if (value.channelAccountId !== channelAccountId || value.tenantId !== tenantId) {
      throw new Error('FakeChannel: scope does not match the started account');
    }
  }
}
