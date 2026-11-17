import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import {
  effectiveBookingSettings,
  formatAppointmentTime,
  renderBookingTemplate,
  type BookingTemplateKey,
} from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { nameOf } from '../chat/content-mask.js';
import { queueSystemMessage } from '../chat/send/outbound.repository.js';

type NoticeInput = {
  readonly appointmentId: string;
  readonly kind: BookingTemplateKey;
  /** Public proposal URL; only for `proposed` (the bearer token exists only at creation). */
  readonly link?: string;
  /** Reason shown to the customer; only for `rejected`. */
  readonly reason?: string;
};
export type NoticeResult = 'queued' | 'replayed' | 'not_notified' | 'not_found';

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
  conversationId: string | null;
};

/**
 * Queues one automatic Zalo notice (origin `system`) for an appointment status change, inside
 * the caller's transaction (the one writing the `appointment.*` event). Never staff send path,
 * SLA or assignment. No 1-1 conversation on the branch's account → `customer_not_notified`.
 * Content is never logged.
 */
export async function queueAppointmentNotice(tx: Tx, input: NoticeInput): Promise<NoticeResult> {
  const { appointmentId, kind } = input;
  // RLS (app.tenant_id) scopes every row below; the preferred conversation is the one the
  // customer booked from (or, for a proposal, the one its newest link was issued for).
  const preferred =
    kind === 'proposed'
      ? sql`(SELECT l.conversation_id FROM booking_links l
          WHERE l.appointment_id = a.id AND l.purpose = 'proposal'
          ORDER BY l.created_at DESC, l.id DESC LIMIT 1)`
      : sql`(SELECT l.conversation_id FROM booking_links l WHERE l.id = a.booking_link_id)`;
  const loaded = (
    await tx.execute<Loaded>(sql`SELECT a.tenant_id::text AS "tenantId",
        a.starts_at AS "startsAt", a.proposed_starts_at AS "proposedStartsAt",
        COALESCE(kept.full_name, c.full_name) AS "customerName",
        s.name AS "serviceName", b.name AS "branchName", t.settings,
        (SELECT conv.id::text FROM conversations conv
          JOIN channel_accounts ca ON ca.tenant_id = conv.tenant_id
            AND ca.id = conv.channel_account_id
          WHERE conv.tenant_id = a.tenant_id AND conv.thread_type = 'user'
            AND conv.customer_id = COALESCE(c.merged_into_id, c.id)
            AND ca.branch_id = a.branch_id AND ca.lifecycle <> 'removed'
          ORDER BY (conv.id = ${preferred}) IS TRUE DESC, conv.last_message_at DESC NULLS LAST,
            conv.id
          LIMIT 1) AS "conversationId"
      FROM appointments a
      LEFT JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
      LEFT JOIN customers kept ON kept.tenant_id = c.tenant_id AND kept.id = c.merged_into_id
      JOIN services s ON s.tenant_id = a.tenant_id AND s.id = a.service_id
      JOIN branches b ON b.tenant_id = a.tenant_id AND b.id = a.branch_id
      JOIN tenants t ON t.id = a.tenant_id
      WHERE a.id = ${appointmentId}::uuid`)
  ).rows[0];
  if (loaded === undefined) return 'not_found';
  const setFlag = async (flag: boolean) => {
    await tx.execute(sql`UPDATE appointments
      SET customer_not_notified = ${flag}, updated_at = clock_timestamp()
      WHERE id = ${appointmentId}::uuid`);
  };
  // A proposal without its link would be unanswerable: it counts as not notified.
  if (loaded.conversationId === null || (kind === 'proposed' && !input.link)) {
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
    conversationId: loaded.conversationId,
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
