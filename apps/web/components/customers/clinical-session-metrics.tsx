'use client';
// S13-03c; invariants 2, 7: skin score (0-100) and pigment level of each session already started
// (checked in, in progress, completed). The server decides (version, status, consent, scope); the
// form only refuses input it can see is wrong. Never a phone number: the date and the service name.
import {
  CLINICAL_SESSION_STATUSES,
  PIGMENT_LEVELS,
  type ClinicalMetrics,
  type CustomerClinical,
} from '@spamkt/shared';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { SELECT_CLASS } from '@/components/customers/custom-field-input';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { useCustomerSessions } from '@/lib/appointments/customer';
import { can, useMe } from '@/lib/auth/use-me';
import {
  clinicalDay,
  clinicalWriteProblem,
  useSaveSessionMetrics,
  type ClinicalWriteProblem,
} from '@/lib/customers/clinical';

type Pigment = ClinicalMetrics['pigmentLevel'];
type Session = { id: string; startsAt: string; serviceName: string; status: string };

const SCORE = /^\d{1,3}$/;
const isSession = (status: string) =>
  (CLINICAL_SESSION_STATUSES as readonly string[]).includes(status);

function SessionForm({
  customerId,
  session,
  existing,
}: Readonly<{ customerId: string; session: Session; existing: ClinicalMetrics | undefined }>) {
  const t = useTranslations('customers.clinical.metrics');
  const { toast } = useToast();
  const ids = useId();
  const save = useSaveSessionMetrics(customerId);
  const [score, setScore] = useState(existing ? String(existing.skinScore) : '');
  const [pigment, setPigment] = useState<Pigment | ''>(existing?.pigmentLevel ?? '');
  const [problem, setProblem] = useState<ClinicalWriteProblem | 'invalid' | null>(null);
  const name = `${clinicalDay(session.startsAt)} · ${session.serviceName}`;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    const value = score.trim();
    if (!SCORE.test(value) || Number(value) > 100 || pigment === '') return setProblem('invalid');
    setProblem(null);
    save.mutate(
      {
        appointmentId: session.id,
        version: existing?.version ?? 0,
        skinScore: Number(value),
        pigmentLevel: pigment,
      },
      {
        onSuccess: () => {
          save.reset();
          toast({ title: t('saved') });
        },
        onError: (error) => setProblem(clinicalWriteProblem(error)),
      },
    );
  };
  return (
    <form
      noValidate
      aria-label={t('formLabel', { session: name })}
      onSubmit={submit}
      className="flex flex-col gap-2 rounded-control border border-line p-3"
    >
      <p className="text-sm font-medium text-ink">{name}</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[8rem_minmax(0,12rem)_auto] sm:items-end">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${ids}-score`} className="text-sm font-medium">
            {t('score')}
          </label>
          <Input
            id={`${ids}-score`}
            inputMode="numeric"
            value={score}
            aria-invalid={problem === 'invalid'}
            onChange={(event) => setScore(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${ids}-pigment`} className="text-sm font-medium">
            {t('pigment')}
          </label>
          <select
            id={`${ids}-pigment`}
            value={pigment}
            className={SELECT_CLASS}
            aria-invalid={problem === 'invalid'}
            onChange={(event) => setPigment(event.target.value as Pigment | '')}
          >
            <option value="">{t('pigmentUnselected')}</option>
            {PIGMENT_LEVELS.map((level) => (
              <option key={level} value={level}>
                {t(`pigmentLevel.${level}`)}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" aria-disabled={save.isPending}>
          {t('save')}
        </Button>
      </div>
      {problem !== null ? (
        <Notice tone="danger" live>
          {t(`error.${problem}`)}
        </Notice>
      ) : null}
    </form>
  );
}

export function ClinicalSessionMetrics({
  customerId,
  metrics,
}: Readonly<{ customerId: string; metrics: CustomerClinical['metrics'] }>) {
  const t = useTranslations('customers.clinical.metrics');
  const ids = useId();
  const me = useMe();
  const canEdit =
    me.data !== undefined &&
    can(me.data, 'appointment.view') &&
    can(me.data, 'customer.clinical.note');
  const appointments = useCustomerSessions(customerId, canEdit);
  const sessions = (appointments.data ?? [])
    .filter((item) => isSession(item.status))
    .sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt));
  const byAppointment = new Map(metrics.map((m) => [m.appointmentId, m]));
  let body: ReactNode;
  if (!canEdit) {
    body =
      metrics.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('empty')}</p>
      ) : (
        <ul className="flex flex-col gap-1 text-sm">
          {metrics.map((m) => (
            <li key={m.id}>
              {t('readOnly', {
                date: clinicalDay(m.updatedAt),
                score: m.skinScore,
                pigment: t(`pigmentLevel.${m.pigmentLevel}`),
              })}
            </li>
          ))}
        </ul>
      );
  } else if (appointments.isError) {
    body = (
      <Notice tone="danger" live>
        {t('listError')}
      </Notice>
    );
  } else if (appointments.isPending) {
    body = <p className="text-sm text-ink-muted">{t('loading')}</p>;
  } else if (sessions.length === 0) {
    body = <p className="text-sm text-ink-muted">{t('empty')}</p>;
  } else {
    body = (
      <ul className="flex flex-col gap-2">
        {sessions.map((item) => {
          const existing = byAppointment.get(item.id);
          return (
            <li key={`${item.id}-${existing?.version ?? 0}`}>
              <SessionForm customerId={customerId} session={item} existing={existing} />
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <section aria-labelledby={`${ids}-metrics`} className="flex flex-col gap-2">
      <h2 id={`${ids}-metrics`} className="text-base font-semibold">
        {t('title')}
      </h2>
      {body}
    </section>
  );
}
