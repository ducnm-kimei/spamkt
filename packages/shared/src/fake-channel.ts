// Deterministic in-memory MessagingChannel for tests and agents (CLAUDE.md invariant 10): no
// network, no timers, no randomness. Events are delivered synchronously; ids come from a counter.
import {
  accountScopeSchema,
  inboundEventSchema,
  mediaRefSchema,
  sendCommandSchema,
  type AccountScope,
  type ChannelKind,
  type InboundEvent,
  type InboundEventListener,
  type InboundMessage,
  type MediaDownload,
  type MediaRef,
  type MessagingChannel,
  type SendCommand,
  type SendErrorCode,
  type SendResult,
  type SessionState,
  type SessionStatus,
} from './messaging.js';

// Self echo of a successful send: before `send` resolves (seen in the spike), held until
// `flushEchoes()` (after the result), or never.
export type FakeEchoOrder = 'before_result' | 'after_result' | 'none';

export interface FakeChannelOptions {
  kind?: ChannelKind;
  initialState?: SessionState;
  echo?: FakeEchoOrder;
  now?: () => Date;
}

const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');
const RETRYABLE: readonly SendErrorCode[] = ['temporary', 'rate_limited', 'not_connected'];

export class FakeChannel implements MessagingChannel {
  readonly kind: ChannelKind;
  /** Every validated command that reached `send`, in call order (including failed ones). */
  readonly sent: SendCommand[] = [];

  private readonly listeners = new Set<InboundEventListener>();
  private readonly failures: SendErrorCode[] = [];
  private readonly media = new Map<string, MediaDownload>();
  private readonly heldEchoes: InboundMessage[] = [];
  private readonly initialState: SessionState;
  private readonly echo: FakeEchoOrder;
  private readonly now: () => Date;
  private account: AccountScope | null = null;
  private current: SessionStatus | null = null;
  private seq = 0;

  constructor(options: FakeChannelOptions = {}) {
    this.kind = options.kind ?? 'zalo_personal';
    this.initialState = options.initialState ?? 'connected';
    this.echo = options.echo ?? 'after_result';
    this.now = options.now ?? (() => FIXED_NOW);
  }

  async start(account: AccountScope): Promise<void> {
    const parsed = accountScopeSchema.parse(account);
    if (parsed.kind !== this.kind) {
      throw new Error(`FakeChannel(${this.kind}) cannot serve a ${parsed.kind} account`);
    }
    if (this.account && this.account.channelAccountId !== parsed.channelAccountId) {
      throw new Error('FakeChannel already serves another account');
    }
    this.account = parsed;
    this.setState(this.initialState);
  }

  async stop(): Promise<void> {
    if (this.account) this.setState('disconnected', 'stopped');
  }

  onEvent(listener: InboundEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  status(): SessionStatus | null {
    return this.current;
  }

  /** Moves the session to `state` and emits a status event. */
  setState(state: SessionState, reason?: string, closeCode?: number): void {
    const account = this.requireAccount();
    const at = this.now().toISOString();
    this.current = {
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      state,
      reason: reason ?? null,
      closeCode: closeCode ?? null,
      lastProbeAt: state === 'connected' ? at : (this.current?.lastProbeAt ?? null),
      at,
    };
    this.emit({ type: 'status', ...this.current });
  }

  /** Delivers an event as if the provider sent it. It must belong to the started account. */
  inject(event: InboundEvent): void {
    const parsed = inboundEventSchema.parse(event);
    this.assertScope(parsed);
    this.emit(parsed);
  }

  /** The next `send` calls fail with these codes, one per call, in order. */
  failNextSend(...codes: SendErrorCode[]): void {
    this.failures.push(...codes);
  }

  /** Registers bytes that `downloadMedia` returns for `href`. */
  addMedia(href: string, download: MediaDownload): void {
    this.media.set(href, download);
  }

  async send(command: SendCommand): Promise<SendResult> {
    const parsed = sendCommandSchema.parse(command);
    this.assertScope(parsed);
    this.sent.push(parsed);
    const base = {
      channelAccountId: parsed.channelAccountId,
      externalMessageId: parsed.externalMessageId,
    };
    const forced = this.failures.shift();
    const error = forced ?? (this.current?.state === 'connected' ? null : 'not_connected');
    if (error) {
      return { status: 'failed', ...base, error, retryable: RETRYABLE.includes(error) };
    }

    const echo = this.echoOf(parsed);
    if (this.echo === 'before_result') this.emit(echo);
    if (this.echo === 'after_result') this.heldEchoes.push(echo);
    return { status: 'sent', ...base, externalEventId: echo.externalEventId, sentAt: echo.ts };
  }

  /** Delivers echoes held by `echo: 'after_result'`, oldest first. */
  flushEchoes(): void {
    for (const echo of this.heldEchoes.splice(0)) this.emit(echo);
  }

  async downloadMedia(ref: MediaRef): Promise<MediaDownload> {
    const parsed = mediaRefSchema.parse(ref);
    this.assertScope(parsed);
    const found = this.media.get(parsed.href);
    if (!found) throw new Error('FakeChannel: no media registered for this href');
    return { contentType: found.contentType, bytes: found.bytes.slice() };
  }

  private echoOf(command: SendCommand): InboundMessage {
    const account = this.requireAccount();
    this.seq += 1;
    return {
      type: 'message',
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      externalEventId: `fake-msg-${this.seq}`,
      cliMsgId: `fake-cli-${this.seq}`,
      threadType: command.threadType,
      threadId: command.threadId,
      senderUid: `fake-self-${account.channelAccountId}`,
      senderName: null,
      direction: 'outbound',
      origin: command.origin,
      externalMessageId: command.externalMessageId,
      msgType: 'webchat',
      ts: this.now().toISOString(),
      quoteMsgId: command.quoteMsgId,
      text: command.content.text,
      attachment: null,
    };
  }

  private emit(event: InboundEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  private requireAccount(): AccountScope {
    if (!this.account) throw new Error('FakeChannel is not started');
    return this.account;
  }

  private assertScope(value: { channelAccountId: string; tenantId?: string }): void {
    const { channelAccountId, tenantId } = this.requireAccount();
    const sameTenant = value.tenantId === undefined || value.tenantId === tenantId;
    if (value.channelAccountId !== channelAccountId || !sameTenant) {
      throw new Error('FakeChannel: scope does not match the started account');
    }
  }
}
