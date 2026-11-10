// S3-13a; brainstorm §3.10: the only list of timeline sources; S4 appends the appointment source
// and its DTO here. The core (timeline-source.ts, timeline.service.ts) and the controller never
// import a source file (test/customer/timeline-boundary.test.ts).
import { CustomerNoteTimelineItemDto, customerNotesSource } from './customer-notes.source.js';
import type { TimelineSource } from './timeline-source.js';

export const TIMELINE_SOURCES: readonly TimelineSource[] = [customerNotesSource];
/** The OpenAPI class of each item variant (the page's oneOf). */
export const TIMELINE_ITEM_DTOS = [CustomerNoteTimelineItemDto] as const;
