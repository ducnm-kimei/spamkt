// S2-13: HTTP inbox API (conversations, messages, read marker, done); media links signed by the
// optional MediaStorage (absent config.storage: null, links null). S2-14a: send and retry.
// S3-06b: the assignees of a conversation's customer. S3-07a: internal notes. S3-07c: the bell.
// S3-08b: quick reply management. S3-08c: the list and the composer's replies of a conversation.
// S3-09b: the original content of a recalled message (chat.recalled.view, audited).
// S34-01: a customer's Zalo accounts and opening the 1-1 conversation from the profile.
// S34-02b: staff look a phone up on Zalo (the channel module's lookup client and Redis).
import { Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { API_CONFIG, type ApiConfig } from '../../platform/config/config.module.js';
import { CryptoModule } from '../../platform/crypto/crypto.module.js';
import { CryptoService } from '../../platform/crypto/crypto.service.js';
import { MediaStorage } from '../../platform/storage/media-storage.js';
import { AuditModule } from '../audit/audit.module.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { CHANNEL_REDIS, ChannelModule } from '../channel/channel.module.js';
import { PhoneLookupClient } from '../channel/phone-lookup.client.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { AssigneesController } from './assignees/assignees.controller.js';
import { AssigneesService } from './assignees/assignees.service.js';
import { InboxController } from './inbox.controller.js';
import { InboxService } from './inbox.service.js';
import { NotesController } from './notes/notes.controller.js';
import { NotesService } from './notes/notes.service.js';
import { NotificationsController } from './notifications/notifications.controller.js';
import { NotificationsService } from './notifications/notifications.service.js';
import { OutreachController } from './outreach/outreach.controller.js';
import { OutreachService } from './outreach/outreach.service.js';
import { PhoneLookupController } from './outreach/phone-lookup.controller.js';
import { PhoneLookupService } from './outreach/phone-lookup.service.js';
import { ConversationQuickRepliesController } from './quick-replies/conversation-quick-replies.controller.js';
import { QuickRepliesController } from './quick-replies/quick-replies.controller.js';
import { QuickRepliesService } from './quick-replies/quick-replies.service.js';
import { RecalledController } from './recalled/recalled.controller.js';
import { RecalledService } from './recalled/recalled.service.js';
import { OutboundController } from './send/outbound.controller.js';
import { OutboundService } from './send/outbound.service.js';

export const INBOX_MEDIA_STORAGE = Symbol('INBOX_MEDIA_STORAGE');

@Module({
  imports: [AuditModule, RbacModule, CryptoModule, ChannelModule],
  controllers: [
    InboxController,
    OutboundController,
    AssigneesController,
    NotesController,
    NotificationsController,
    QuickRepliesController,
    ConversationQuickRepliesController,
    RecalledController,
    OutreachController,
    PhoneLookupController,
  ],
  providers: [
    AssigneesService,
    NotesService,
    NotificationsService,
    QuickRepliesService,
    OutreachService,
    {
      provide: INBOX_MEDIA_STORAGE,
      inject: [API_CONFIG],
      useFactory: (config: ApiConfig) =>
        config.storage === undefined ? null : new MediaStorage(config.storage, config.nodeEnv),
    },
    {
      provide: OutboundService,
      inject: [AuditWriter, INBOX_MEDIA_STORAGE],
      useFactory: (audit: AuditWriter, storage: MediaStorage | null) =>
        new OutboundService(audit, storage),
    },
    {
      provide: InboxService,
      inject: [AuditWriter, INBOX_MEDIA_STORAGE],
      useFactory: (audit: AuditWriter, storage: MediaStorage | null) =>
        new InboxService(audit, storage),
    },
    {
      provide: RecalledService,
      inject: [AuditWriter, INBOX_MEDIA_STORAGE],
      useFactory: (audit: AuditWriter, storage: MediaStorage | null) =>
        new RecalledService(audit, storage),
    },
    {
      provide: PhoneLookupService,
      inject: [AuditWriter, CryptoService, PhoneLookupClient, CHANNEL_REDIS, INBOX_MEDIA_STORAGE],
      useFactory: (
        audit: AuditWriter,
        crypto: CryptoService,
        client: PhoneLookupClient,
        redis: Redis,
        storage: MediaStorage | null,
      ) => new PhoneLookupService(audit, crypto, client, redis, storage),
    },
  ],
})
export class ChatModule {}
