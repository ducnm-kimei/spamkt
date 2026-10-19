// Deterministic in-memory MessagingChannel for tests and agents (CLAUDE.md invariant 10): no
// network, no timers, no randomness; ids come from a counter. Test-only: import it from
// `@spamkt/shared/testing`, never from production code.
import {
  accountScopeSchema,
  inboundEventSchema,
  inboundMessageSchema,
  mediaRefSchema,
  sendCommandSchema,
  sessionStatusSchema,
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

// Self echo of a successful send:
// - `before_result`: delivered before `send` resolves, as Zalo does (spike). Like the provider
//   echo it carries only the provider ids, so it is uncorrelated (`other_device`, no
//   `externalMessageId`); correlation is the gateway's job. `emitCorrelatedEcho` models the
//   gateway's correlated output explicitly.
// - `after_result` (default): the correlated echo, held until `flushEchoes()`.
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
const RETRYABLE: readonly SendErrorCode[] = ['temporary', 'rate_limited', 'not_connected'];

export class FakeChannel implements MessagingChannel {
  readonly kind: ChannelKind;
  /** Every validated command that reached `send`, in call order (including failed ones). */
  readonly sent: SendCommand[] = [];
  /** Errors thrown by listeners; they never change the outcome of the call that emitted. */
  readonly listenerErrors: unknown[] = [];

  private readonly listeners = new Set<InboundEventListener>();
  private readonly failures: SendErrorCode[] = [];
  private readonly media = new Map<string, MediaDownload>();
  private readonly options: FakeChannelOptions;
  private readonly now: () => Date;
  private heldEchoes: InboundMessage[] = [];
  private account: AccountScope | null = null;
  private current: SessionStatus | null = null;
  private seq = 0;

  constructor(options: FakeChannelOptions = {}) {
    this.options = options;
    this.kind = options.kind ?? 'zalo_personal';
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
    await this.setState(this.options.initialState ?? 'connected');
  }

  /** Emits `disconnected`, then forgets the account and held echoes; `start` may serve another. */
  async stop(): Promise<void> {
    if (!this.account) return;
    await this.setState('disconnected', 'stopped');
    this.account = null;
    this.heldEchoes = [];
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
    const at = this.now().toISOString();
    this.current = sessionStatusSchema.parse({
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      state,
      selfUid: this.selfUid(account),
      reason: reason ?? null,
      closeCode: closeCode ?? null,
      lastProbeAt: state === 'connected' ? at : (this.current?.lastProbeAt ?? null),
      at,
    });
    await this.emit({ type: 'status', ...this.current });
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

    this.seq += 1;
    const externalEventId = `fake-msg-${this.seq}`;
    const sentAt = this.now().toISOString();
    if (this.options.echo === 'before_result') {
      await this.emit(this.echoOf(parsed, externalEventId, false));
    } else if (this.options.echo !== 'none') {
      this.heldEchoes.push(this.echoOf(parsed, externalEventId, true));
    }
    return { status: 'sent', ...base, externalEventId, sentAt };
  }

  /** Delivers echoes held by `echo: 'after_result'`, oldest first. */
  async flushEchoes(): Promise<void> {
    this.requireAccount();
    const held = this.heldEchoes;
    this.heldEchoes = [];
    for (const echo of held) await this.emit(echo);
  }

  /** Emits the echo of `command` as the gateway delivers it once matched with its result. */
  async emitCorrelatedEcho(command: SendCommand, externalEventId: string): Promise<void> {
    const parsed = sendCommandSchema.parse(command);
    this.assertScope(parsed);
    await this.emit(this.echoOf(parsed, externalEventId, true));
  }

  async downloadMedia(ref: MediaRef): Promise<MediaDownload> {
    const parsed = mediaRefSchema.parse(ref);
    this.assertScope(parsed);
    const found = this.media.get(parsed.href);
    if (!found) throw new Error('FakeChannel: no media registered for this href');
    return { contentType: found.contentType, bytes: found.bytes.slice() };
  }

  private selfUid(account: AccountScope): string {
    return account.selfUid ?? `fake-self-${account.channelAccountId}`;
  }

  private echoOf(command: SendCommand, externalEventId: string, correlated: boolean) {
    const account = this.requireAccount();
    return inboundMessageSchema.parse({
      type: 'message',
      tenantId: account.tenantId,
      channelAccountId: account.channelAccountId,
      externalEventId,
      cliMsgId: externalEventId.replace('msg', 'cli'),
      threadType: command.threadType,
      threadId: command.threadId,
      senderUid: this.selfUid(account),
      senderName: null,
      direction: 'outbound',
      origin: correlated ? command.origin : 'other_device',
      externalMessageId: correlated ? command.externalMessageId : null,
      msgType: 'webchat',
      ts: this.now().toISOString(),
      quoteMsgId: command.quoteMsgId,
      text: command.content.text,
      attachment: null,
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
