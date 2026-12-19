import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import {
  effectiveBookingSettings,
  formatAppointmentTime,
  renderBookingTemplate,
  type BookingTemplateKey,
  type ReminderKind,
} from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { nameOf } from '../chat/content-mask.js';
import { queueSystemMessage } from '../chat/send/outbound.repository.js';
import { enqueueNoticeLookup } from './appointment-notice-lookup.job.js';
import { resolveNoticeTarget } from './notice-target.repository.js';

type NoticeInput = {
  readonly appointmentId: string;
  readonly kind: BookingTemplateKey;
  /** Public proposal URL; only for `proposed` (the bearer token exists only at creation). */
  readonly link?: string;
  /** Reason shown to the customer; only for `rejected`. */
  readonly reason?: string;
  /** Set by the lookup job itself: never defer again. */
  readonly noLookup?: boolean;
};
export type NoticeResult = 'queued' | 'replayed' | 'not_notified' | 'not_found' | 'pending_lookup';

const REJECT_REASON_TEXT = {
  customer_request: 'theo yêu cầu của quý khách',
  unavailable: 'khung giờ này đã kín lịch',
  other: 'spa chưa sắp xếp được lịch phù hợp',
} as const;
/**
 * The fixed customer-facing sentence of the reason code (S4-05/S4-10: `{ly_do}` is chosen by code
 * only). The approver's typed note is internal and never reaches the customer.
 */
export function rejectNoticeReason(code: string | undefined): string {
  return code !== undefined && Object.hasOwn(REJECT_REASON_TEXT, code)
    ? REJECT_REASON_TEXT[code as keyof typeof REJECT_REASON_TEXT]
    : REJECT_REASON_TEXT.other;
}

type Loaded = {
  tenantId: string;
  startsAt: string | Date;
  proposedStartsAt: string | Date | null;
  customerName: string | null;
  serviceName: string;
  branchName: string;
  settings: unknown;
};

/** Template fields; RLS scopes the lookup. The target conversation is resolveNoticeTarget's (M10). */
async function loadNotice(tx: Tx, appointmentId: string) {
  return (
    await tx.execute<Loaded>(sql`SELECT a.tenant_id::text AS "tenantId",
        a.starts_at AS "startsAt", a.proposed_starts_at AS "proposedStartsAt",
        COALESCE(kept.full_name, kept.display_name, c.full_name, c.display_name) AS "customerName",
        s.name AS "serviceName", b.name AS "branchName", t.settings
      FROM appointments a
      LEFT JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
      LEFT JOIN customers kept ON kept.tenant_id = c.tenant_id AND kept.id = c.merged_into_id
      JOIN services s ON s.tenant_id = a.tenant_id AND s.id = a.service_id
      JOIN branches b ON b.tenant_id = a.tenant_id AND b.id = a.branch_id
      JOIN tenants t ON t.id = a.tenant_id
      WHERE a.id = ${appointmentId}::uuid`)
  ).rows[0];
}

/** Queue a status notice in the caller's transaction; no 1-1 target sets customer_not_notified. */
export async function queueAppointmentNotice(tx: Tx, input: NoticeInput): Promise<NoticeResult> {
  const { appointmentId, kind } = input;
  const preferred =
    kind === 'proposed'
      ? sql`(SELECT l.conversation_id FROM booking_links l WHERE l.appointment_id = a.id
        AND l.purpose = 'proposal' ORDER BY l.created_at DESC, l.id DESC LIMIT 1)`
      : sql`(SELECT l.conversation_id FROM booking_links l WHERE l.id = a.booking_link_id)`;
  const loaded = await loadNotice(tx, appointmentId);
  if (loaded === undefined) return 'not_found';
  const setFlag = async (flag: boolean) => {
    await tx.execute(sql`UPDATE appointments
      SET customer_not_notified = ${flag}, updated_at = clock_timestamp()
      WHERE id = ${appointmentId}::uuid`);
  };
  // A proposal without its link would be unanswerable: it counts as not notified (checked before
  // resolving, so no conversation is opened for a message that is never sent).
  if (kind === 'proposed' && !input.link) {
    await setFlag(true);
    return 'not_notified';
  }
  const target = await resolveNoticeTarget(tx, appointmentId, preferred, {
    deferLookup: kind !== 'proposed' && !input.noLookup,
  });
  if (target === undefined) return 'not_found';
  if (target.conversationId === null && target.reason === 'needs_lookup') {
    const code = (Object.keys(REJECT_REASON_TEXT) as (keyof typeof REJECT_REASON_TEXT)[]).find(
      (k) => REJECT_REASON_TEXT[k] === input.reason,
    );
    await enqueueNoticeLookup(tx, {
      appointmentId,
      kind: kind as 'received' | 'confirmed' | 'rejected',
      ...(kind === 'rejected' ? { reasonCode: code ?? 'other' } : {}),
    });
    return 'pending_lookup';
  }
  if (target.conversationId === null) {
    await setFlag(true);
    return 'not_notified';
  }
  const at = kind === 'proposed' ? (loaded.proposedStartsAt ?? loaded.startsAt) : loaded.startsAt;
  const template = effectiveBookingSettings(loaded.settings).messageTemplates[kind].text;
  const text = renderBookingTemplate(kind, template, {
    ten_khach: nameOf(loaded.customerName, false) ?? 'Quý khách',
    dich_vu: loaded.serviceName,
    gio_hen: formatAppointmentTime(new Date(at).toISOString()),
    co_so: loaded.branchName,
    ...(kind === 'proposed' && input.link ? { link: input.link } : {}),
    ...(kind === 'rejected' && input.reason ? { ly_do: input.reason } : {}),
  });
  const result = await queueSystemMessage(tx, {
    tenantId: loaded.tenantId,
    conversationId: target.conversationId,
    externalMessageId: uuidv5(`${appointmentId.toLowerCase()}/${kind}/notice`, uuidv5.URL),
    text,
  });
  if (result.queued) {
    await setFlag(false);
    return 'queued';
  }
  if (result.reason === 'replayed') return 'replayed';
  await setFlag(true);
  return 'not_notified';
}

/** Reminder delivery never changes the status-notice customer_not_notified flag. */
export async function queueReminderNotice(
  tx: Tx,
  input: { appointmentId: string; kind: ReminderKind; reminderId: string },
): Promise<
  | { queued: true; messageId: string }
  | {
      queued: false;
      reason: 'no_conversation' | 'channel_removed' | 'replayed' | 'not_found' | 'pending_lookup';
    }
> {
  const { appointmentId, kind, reminderId } = input;
  const loaded = await loadNotice(tx, appointmentId);
  if (!loaded) return { queued: false, reason: 'not_found' };
  const target = await resolveNoticeTarget(
    tx,
    appointmentId,
    sql`(SELECT l.conversation_id FROM booking_links l WHERE l.id = a.booking_link_id)`,
    { deferLookup: true },
  );
  if (target === undefined) return { queued: false, reason: 'not_found' };
  if (target.conversationId === null) {
    if (target.reason === 'needs_lookup') {
      await enqueueNoticeLookup(tx, { appointmentId, kind, reminderId });
      return { queued: false, reason: 'pending_lookup' };
    }
    return { queued: false, reason: target.reason };
  }
  const text = renderBookingTemplate(
    kind,
    effectiveBookingSettings(loaded.settings).messageTemplates[kind].text,
    {
      ten_khach: nameOf(loaded.customerName, false) ?? 'Quý khách',
      dich_vu: loaded.serviceName,
      gio_hen: formatAppointmentTime(new Date(loaded.startsAt).toISOString()),
      co_so: loaded.branchName,
    },
  );
  const result = await queueSystemMessage(tx, {
    tenantId: loaded.tenantId,
    conversationId: target.conversationId,
    externalMessageId: uuidv5(`${reminderId.toLowerCase()}/reminder`, uuidv5.URL),
    text,
    priority: 'reminder',
  });
  if (result.queued) return { queued: true, messageId: result.row.message.id };
  return {
    queued: false,
    reason: result.reason === 'not_one_to_one' ? 'no_conversation' : result.reason,
  };
}
