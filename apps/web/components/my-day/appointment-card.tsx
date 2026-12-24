'use client';

import { useTranslations } from 'use-intl';
import { customerLabel } from '@/lib/appointments/customer-label';
import { AppointmentConsumption } from '@/components/appointments/appointment-consumption';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { canAck, type MyDayAppointment } from '@/lib/my-day/model';

const clock = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
export const formatClock = (value: string) => clock.format(new Date(value));

export function AppointmentCard({
  appointment,
  scheduleUserId,
  focused,
  detailOpen = false,
  acking,
  onAck,
  onOpen,
}: Readonly<{
  appointment: MyDayAppointment;
  scheduleUserId: string | undefined;
  focused: boolean;
  /** The detail sheet already mounts the consumption control (own idempotency intent); never mount a second one. */
  detailOpen?: boolean;
  acking: boolean;
  onAck: () => void;
  onOpen: () => void;
}>) {
  const t = useTranslations('myDay');
  const status = useTranslations('appointments.status');
  const unnamed = useTranslations('appointments')('unnamedCustomer');
  return (
    <li id={`appointment-${appointment.id}`} aria-current={focused ? 'true' : undefined}>
      <Card className={focused ? 'ring-2 ring-brand' : undefined}>
        <CardContent className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
              {formatClock(appointment.startsAt)}–{formatClock(appointment.endsAt)}
            </span>
            <Badge>{status(appointment.status)}</Badge>
          </div>
          <p className="text-sm">
            {appointment.serviceName}
            {appointment.resourceName ? ` · ${appointment.resourceName}` : ''}
          </p>
          <p className="text-sm text-muted-foreground">
            {customerLabel(appointment.customer.name, unnamed)}
            {appointment.contactPhoneE164 ? ` · ${appointment.contactPhoneE164}` : ''}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {canAck(appointment) ? (
              <Button className="min-h-11" disabled={acking} onClick={onAck}>
                {t('ack')}
              </Button>
            ) : appointment.performerAckAt ? (
              <span className="text-sm text-success">
                {t('acked', { time: formatClock(appointment.performerAckAt) })}
              </span>
            ) : null}
            <Button className="min-h-11" variant="outline" onClick={onOpen}>
              {t('details')}
            </Button>
          </div>
          {scheduleUserId && !detailOpen ? (
            <AppointmentConsumption
              appointment={{
                id: appointment.id,
                branchId: appointment.branchId,
                status: appointment.status,
                // /me/today is server-scoped to this actor's performer appointments.
                // Its DTO intentionally omits performerUserId; never infer ownership from detail.
                performerUserId: scheduleUserId,
              }}
            />
          ) : null}
        </CardContent>
      </Card>
    </li>
  );
}
