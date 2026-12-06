'use client';
// Inventory section of the appointment detail (S8-17b2). Two independent gates:
// - the deduction status, for branch/all inventory readers covering the branch or the
//   consume-eligible user;
// - the "record materials" action, for inventory.consume on this appointment (own performer for
//   assigned scopes, branch/all as granted) in service, with the plan feature available.
// Nothing renders, and no request is made, without access; cached answers disappear as soon as
// access is lost. No balances, costs or inventory history links.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  useAppointmentDeduction,
  useConsumptionAccess,
  useConsumptionAvailability,
  useRecordConsumption,
} from '@/lib/appointments/consumption';
import type { ConsumptionAppointmentRef } from '@/lib/appointments/consumption-model';
import { ConsumptionDialog } from './consumption-dialog';

const DEDUCTION_TONE = {
  off: 'neutral',
  none: 'neutral',
  deducted: 'success',
  pending: 'warning',
} as const;

export function AppointmentConsumption({
  appointment,
}: Readonly<{ appointment: ConsumptionAppointmentRef }>) {
  return (
    <AppointmentConsumptionSection key={appointment.id.toLowerCase()} appointment={appointment} />
  );
}

function AppointmentConsumptionSection({
  appointment: input,
}: Readonly<{ appointment: ConsumptionAppointmentRef }>) {
  const t = useTranslations('appointmentConsumption');
  const { id, branchId, status: appointmentStatus, performerUserId } = input;
  // One stable reference per appointment state, so callers may pass a fresh object each render.
  const appointment = useMemo(
    () => ({ id, branchId, status: appointmentStatus, performerUserId }),
    [id, branchId, appointmentStatus, performerUserId],
  );
  const access = useConsumptionAccess(appointment);
  // The retry identity outlives closing/reopening the form, and is isolated per appointment.
  const record = useRecordConsumption(access.viewer, appointment);
  const availability = useConsumptionAvailability(
    access.viewer,
    access.hasConsumeGrant && access.canConsume,
  );
  const deduction = useAppointmentDeduction(access.viewer, appointment);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const canRecord = access.canConsume && availability.status === 'ready';

  useEffect(() => {
    if (wasOpen.current && !open) opener.current?.focus();
    wasOpen.current = open;
  }, [open]);
  // Access lost while the dialog is open (revocation, status change): close it.
  useEffect(() => {
    if (!access.canConsume && open) setOpen(false);
  }, [access.canConsume, open]);

  const status = deduction.status === 'ready' ? deduction.data?.status : undefined;
  if (!canRecord && !status) return null;

  return (
    <section aria-label={t('deduction.label')} className="grid gap-2">
      {status ? (
        <p className="flex items-center gap-2 text-sm">
          <span className="text-ink-muted">{t('deduction.label')}</span>
          <Badge tone={DEDUCTION_TONE[status]}>{t(`deduction.${status}`)}</Badge>
        </p>
      ) : null}
      {canRecord ? (
        <Button
          ref={opener}
          variant="outline"
          className="justify-self-start"
          onClick={() => setOpen(true)}
        >
          {t('action')}
        </Button>
      ) : null}
      {open && access.canConsume ? (
        // The Dialog stops its close event, so closing it never closes the appointment sheet.
        <ConsumptionDialog
          viewer={access.viewer}
          appointment={appointment}
          record={record}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </section>
  );
}
