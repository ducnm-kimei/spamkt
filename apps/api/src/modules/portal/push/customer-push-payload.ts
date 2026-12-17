// S12-03c (CLAUDE.md invariant 7): the customer's appointment push payload. Ids and the kind only:
// never a time, service, staff or customer name. Privacy on shows one generic body.
import { CUSTOMER_PUSH_KINDS, type CustomerPushKind } from '@spamkt/shared';
import { safeText } from '../../push/push-payload.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPA_TITLE_MAX = 80;
const GENERIC_BODY = 'Bạn có thông báo mới';

const BODY: Readonly<Record<CustomerPushKind, string>> = {
  appointment_confirmed: 'Lịch hẹn của bạn đã được xác nhận',
  appointment_rescheduled: 'Lịch hẹn của bạn đã được đổi giờ',
  appointment_proposed: 'Spa đề xuất giờ khác cho lịch hẹn của bạn',
  appointment_rejected: 'Lịch hẹn của bạn không được nhận',
  appointment_cancelled: 'Lịch hẹn của bạn đã bị hủy',
  appointment_reminder: 'Nhắc lịch: bạn có lịch hẹn sắp tới',
};

export interface CustomerAppointmentPayloadInput {
  readonly kind: CustomerPushKind;
  readonly appointmentId: string;
  readonly privacy: boolean;
  readonly spaName: string | null | undefined;
}

export function buildCustomerAppointmentPayload(input: CustomerAppointmentPayloadInput): string {
  if (!(CUSTOMER_PUSH_KINDS as readonly string[]).includes(input.kind)) {
    throw new TypeError('customer push kind not allowed');
  }
  if (typeof input.appointmentId !== 'string' || !UUID.test(input.appointmentId)) {
    throw new TypeError('customer push id must be a UUID');
  }
  const name = safeText(input.spaName, SPA_TITLE_MAX, 'Spa');
  return JSON.stringify({
    v: 1,
    kind: input.kind,
    id: input.appointmentId.toLowerCase(),
    title: name,
    body: input.privacy
      ? safeText(`${GENERIC_BODY} từ ${name}`, 160, GENERIC_BODY)
      : BODY[input.kind],
  });
}
