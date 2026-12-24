// S3-13a; brainstorm §3.10: the only list of timeline sources; S4 appends the appointment source
// and its DTO here. The core (timeline-source.ts, timeline.service.ts) and the controller never
// import a source file (test/customer/timeline-boundary.test.ts). S3-13b: assignee, merge,
// consent and profile_change. S3-13c: conversation_day and internal_note. S3-13d: clinical (title
// only); every TIMELINE_KINDS entry has its source now (test/customer/timeline-source.test.ts).
import {
  ConversationDayTimelineItemDto,
  conversationDaySource,
  InternalNoteTimelineItemDto,
  internalNoteSource,
} from './chat-sources.js';
import { ClinicalTimelineItemDto, clinicalSource } from './clinical.source.js';
import { CustomerNoteTimelineItemDto, customerNotesSource } from './customer-notes.source.js';
import { ProfileChangeTimelineItemDto, profileChangesSource } from './profile-changes.source.js';
import {
  AssigneeTimelineItemDto,
  assigneeSource,
  ConsentTimelineItemDto,
  consentSource,
  MergeTimelineItemDto,
  mergeSource,
} from './profile-sources.js';
import {
  OrderReturnTimelineItemDto,
  orderReturnSource,
  PackageConversionTimelineItemDto,
  packageConversionSource,
} from './exchange.source.js';
import type { TimelineSource } from './timeline-source.js';
import { AppointmentTimelineItemDto, appointmentSource } from './appointment.source.js';
import { CampaignTimelineItemDto, campaignSource } from './campaign.source.js';
// S7-13: campaign (sent/failed recipients; the name only with campaign.create/approve).

export const TIMELINE_SOURCES: readonly TimelineSource[] = [
  appointmentSource,
  customerNotesSource,
  assigneeSource,
  mergeSource,
  campaignSource,
  consentSource,
  profileChangesSource,
  conversationDaySource,
  internalNoteSource,
  clinicalSource,
  orderReturnSource,
  packageConversionSource,
];
/** The OpenAPI class of each item variant (the page's oneOf). */
export const TIMELINE_ITEM_DTOS = [
  AppointmentTimelineItemDto,
  CustomerNoteTimelineItemDto,
  AssigneeTimelineItemDto,
  MergeTimelineItemDto,
  CampaignTimelineItemDto,
  ConsentTimelineItemDto,
  ProfileChangeTimelineItemDto,
  ConversationDayTimelineItemDto,
  InternalNoteTimelineItemDto,
  ClinicalTimelineItemDto,
  OrderReturnTimelineItemDto,
  PackageConversionTimelineItemDto,
] as const;
