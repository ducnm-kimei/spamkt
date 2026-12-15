// S2-14a; US-INB-06; permissions.md §5, §8; CLAUDE.md invariants 2, 6, 7. chat.send and its scope
// are read in the same transaction as the write (the guard's check is not the scope): none = 403,
// out of that scope = 404. S3-06a (§7.1 items 2b-2d): a send also reaches the queue of the
// sender's queue reach (queueReachOf), and the first sender there becomes the `sale` (audited in
// the same transaction, ids only). Sending writes no log line; the text never leaves except in the
// response to the caller. Outbound image uploads store one photo object (25 MiB cap) before the
// queued message + attachment row; a refused or replayed upload removes the unreferenced object.
import { Inject, Injectable } from '@nestjs/common';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  CHAT_IMAGE_ERROR_CODES,
  type EffectivePermissions,
  type InboxMessage,
  inboxMessageSchema,
  maskPhonesInText,
  scopeOf,
  sendMessageBodySchema,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { sqlStateOf, type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { MediaStorageError, type MediaStorage } from '../../../platform/storage/media-storage.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../../rbac/permission.guard.js';
import { loadEffectivePermissions } from '../../rbac/permissions.repository.js';
import { type ScopeAccess, verifiedScope } from '../../rbac/scope-sql.js';
import { queueReachOf } from '../conversation-scope.js';
import type { InboxActor } from '../inbox.service.js';
import { attachmentView } from '../media/attachment-view.js';
import { replyImageDimensions, replyImageType, validReplyImageBytes } from './image-upload.js';
import {
  attachmentObjectExists,
  type OutboundRow,
  preflightOutboundImage,
  queueOutboundImage,
  queueOutboundMessage,
  retryFailedMessage,
} from './outbound.repository.js';

const badRequest = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const NO_STORAGE = { createReadUrl: () => Promise.reject(new Error('NO_MEDIA_STORAGE')) };
const clientMessageId = (raw: string | undefined): string => {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw badRequest();
  return parsed.data.toLowerCase();
};

@Injectable()
export class OutboundService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    private readonly storage: Pick<
      MediaStorage,
      'mediaKey' | 'putObject' | 'deleteObject' | 'createReadUrl'
    > | null = null,
  ) {}

  private inTenant<T>(
    actor: InboxActor,
    fn: (tx: Tx, send: ScopeAccess, effective: EffectivePermissions) => Promise<T>,
  ) {
    return withTenant(actor.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, actor.userId);
      if (loaded === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
      const send = scopeOf(loaded.effective, 'chat.send');
      if (send === undefined) throw new AppException(403, PERMISSION_DENIED);
      return fn(tx, { userId: actor.userId, scope: verifiedScope(send) }, loaded.effective);
    });
  }

  /** The response message. A message written by someone else (a retry) shows phones masked, as
   * the message page does without customer.phone.full. Attachment links are signed after the
   * transaction, like the message page. */
  private async viewOf(actor: InboxActor, row: OutboundRow): Promise<InboxMessage> {
    const { message } = row;
    const own = row.sentByUserId === actor.userId;
    const text = own || message.text === null ? message.text : maskPhonesInText(message.text);
    const attachments = await Promise.all(
      row.attachmentRows.map(async (att) => ({
        ...(await attachmentView(this.storage ?? NO_STORAGE, actor.tenantId, att)),
        fileName: att.fileName,
      })),
    );
    return inboxMessageSchema.parse({ ...message, text, attachments });
  }

  async send(actor: InboxActor, conversationId: string, rawBody: unknown): Promise<InboxMessage> {
    const parsed = sendMessageBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const { tenantId, userId } = actor;
    const input = { tenantId, userId, conversationId, ...parsed.data };
    const attempt = () =>
      this.inTenant(actor, (tx, send, effective) => {
        const access = { userId, send: send.scope!, queueReach: queueReachOf(effective) };
        return queueOutboundMessage(tx, access, input, this.audit);
      });
    // A concurrent request with the same key lost the unique race (23505): run once more, it
    // then replays the stored message or answers the right 409. Never more than one retry.
    const result = await attempt().catch((error: unknown) => {
      if (sqlStateOf(error) !== '23505') throw error;
      return attempt();
    });
    return this.viewOf(actor, result.row);
  }

  async sendImage(
    actor: InboxActor,
    conversationId: string,
    rawClientId: string | undefined,
    bytes: Uint8Array,
  ): Promise<InboxMessage> {
    const key = clientMessageId(rawClientId);
    if (!validReplyImageBytes(bytes.byteLength))
      throw new AppException(400, CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID);
    const mimeType = replyImageType(bytes);
    if (mimeType === null) throw new AppException(415, CHAT_IMAGE_ERROR_CODES.IMAGE_UNSUPPORTED);
    const dimensions = await replyImageDimensions(bytes, mimeType);
    if (dimensions === null) throw new AppException(400, CHAT_IMAGE_ERROR_CODES.IMAGE_INVALID);
    const fingerprint = {
      mimeType,
      sizeBytes: bytes.byteLength,
      width: dimensions.width,
      height: dimensions.height,
    };
    const preflight = () =>
      this.inTenant(actor, (tx, send, effective) =>
        preflightOutboundImage(
          tx,
          { userId: actor.userId, send: send.scope!, queueReach: queueReachOf(effective) },
          { userId: actor.userId, conversationId, externalMessageId: key, fingerprint },
        ),
      );
    const before = await preflight().catch((error: unknown) => {
      if (sqlStateOf(error) !== '23505') throw error;
      return preflight();
    });
    if ('replay' in before) return this.viewOf(actor, before.replay);
    if (this.storage === null) throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE);
    const messageId = uuidv7();
    const attachmentId = uuidv7();
    const sentAt = new Date().toISOString();
    const storageKey = this.storage.mediaKey(actor.tenantId, sentAt, messageId, attachmentId);
    try {
      await this.storage.putObject(actor.tenantId, storageKey, bytes, mimeType);
    } catch (error) {
      if (!(error instanceof MediaStorageError) || error.code !== 'storage_failed') throw error;
      throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE);
    }
    let keep = false;
    try {
      const input = {
        tenantId: actor.tenantId,
        userId: actor.userId,
        conversationId,
        externalMessageId: key,
        messageId,
        sentAt,
        attachment: {
          id: attachmentId,
          storageKey,
          ...fingerprint,
        },
      };
      const attempt = () =>
        this.inTenant(actor, (tx, send, effective) =>
          queueOutboundImage(
            tx,
            { userId: actor.userId, send: send.scope!, queueReach: queueReachOf(effective) },
            input,
            this.audit,
          ),
        );
      const result = await attempt().catch((error: unknown) => {
        if (sqlStateOf(error) !== '23505') throw error;
        return attempt();
      });
      if (!result.replayed) keep = true;
      return await this.viewOf(actor, result.row);
    } catch (error) {
      // An unknown DB failure may have committed: an orphan object is cheaper than a broken image.
      if (!(error instanceof AppException)) keep = true;
      throw error;
    } finally {
      if (!keep) await this.cleanupImage(actor.tenantId, storageKey);
    }
  }

  private async cleanupImage(tenantId: string, storageKey: string): Promise<void> {
    if (this.storage === null) return;
    try {
      const kept = await withTenant(tenantId, (tx) =>
        attachmentObjectExists(tx, tenantId, storageKey),
      );
      if (!kept) await this.storage.deleteObject(tenantId, storageKey);
    } catch {
      // Best effort: an orphan object is cheaper than losing a queued image's bytes.
    }
  }

  async retry(actor: InboxActor, messageId: string): Promise<InboxMessage> {
    const row = await this.inTenant(actor, (tx, send) =>
      retryFailedMessage(tx, send, { tenantId: actor.tenantId, messageId }),
    );
    return this.viewOf(actor, row);
  }
}
