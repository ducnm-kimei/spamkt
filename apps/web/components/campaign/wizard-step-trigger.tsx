'use client';

import { useId, type Dispatch } from 'react';
import { useTranslations } from 'use-intl';
import { PACKAGE_EXPIRING_MARKS, type CampaignTriggerType } from '@spamkt/shared';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import type { Me } from '@/lib/auth/use-me';
import { useBranchServices } from '@/lib/booking/branch-services';
import {
  TRIGGERS_BY_KIND,
  triggerSelectable,
  type ContinuousDraft,
  type DelayUnit,
} from '@/lib/campaign/continuous';
import type { WizardAction, WizardDraft, WizardError } from '@/lib/campaign/wizard';
import { SEGMENT_SELECT } from './segment-filter-fields';
import { FieldError } from './wizard-step-basics';

interface TriggerProps {
  me: Me;
  draft: WizardDraft;
  dispatch: Dispatch<WizardAction>;
  errors: readonly WizardError[];
}

export function WizardStepTrigger({ draft, dispatch, errors }: Readonly<TriggerProps>) {
  const t = useTranslations('campaign.wizard');
  const id = useId();
  const c = draft.continuous;
  if (!c) return null;
  const patch = (value: Partial<ContinuousDraft>) => dispatch({ type: 'continuous', patch: value });
  const servicesError = errors.includes('servicesNone');
  const delayError = errors.includes('delayInvalid');
  const inactiveError = errors.includes('inactiveInvalid');
  const hasDelay = c.triggerType === 'appointment_completed' || c.triggerType === 'new_customer';
  return (
    <fieldset className="flex flex-col gap-4">
      <legend className="mb-2 text-sm font-medium text-ink">{t('trigger.label')}</legend>
      {c.kind !== 'reactivation' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-type`} className="sr-only">
            {t('trigger.label')}
          </label>
          <select
            id={`${id}-type`}
            className={SEGMENT_SELECT}
            value={c.triggerType}
            onChange={(e) => patch({ triggerType: e.target.value as CampaignTriggerType })}
          >
            {TRIGGERS_BY_KIND[c.kind].map((type) => (
              <option key={type} value={type} disabled={!triggerSelectable(type)}>
                {triggerSelectable(type)
                  ? t(`trigger.${type}`)
                  : `${t(`trigger.${type}`)} · ${t('trigger.soon')}`}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-inactive`} className="text-sm font-medium text-ink">
            {t('trigger.inactiveDays')}
          </label>
          <Input
            id={`${id}-inactive`}
            type="number"
            min={30}
            max={365}
            step={1}
            value={c.inactiveDays}
            aria-invalid={inactiveError || undefined}
            aria-describedby={
              inactiveError ? `${id}-inactive-hint ${id}-inactive-error` : `${id}-inactive-hint`
            }
            onChange={(e) => patch({ inactiveDays: e.target.value })}
          />
          <p id={`${id}-inactive-hint`} className="text-sm text-ink-muted">
            {t('trigger.inactiveHint')}
          </p>
          <FieldError
            id={`${id}-inactive-error`}
            show={inactiveError}
            text={t('errors.inactiveInvalid')}
          />
        </div>
      )}
      {c.triggerType === 'appointment_completed' ? (
        <div className="flex flex-col gap-2">
          <p id={`${id}-services-label`} className="text-sm font-medium text-ink">
            {t('trigger.services')}
          </p>
          <label className="flex min-h-6 items-center gap-2 text-sm text-ink">
            <input
              type="checkbox"
              className="size-4 accent-brand"
              checked={c.serviceMode === 'all'}
              aria-invalid={servicesError || undefined}
              aria-describedby={servicesError ? `${id}-services-error` : undefined}
              onChange={(e) => patch({ serviceMode: e.target.checked ? 'all' : 'some' })}
            />
            {t('trigger.allServices')}
          </label>
          {c.serviceMode === 'some' ? (
            <ServiceChoices
              branchId={draft.branchId}
              selected={c.serviceIds}
              dispatch={dispatch}
              labelId={`${id}-services-label`}
              errorId={servicesError ? `${id}-services-error` : undefined}
            />
          ) : null}
          <FieldError
            id={`${id}-services-error`}
            show={servicesError}
            text={t('errors.servicesNone')}
          />
        </div>
      ) : null}
      {hasDelay ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-delay`} className="text-sm font-medium text-ink">
            {t('trigger.delay')}
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={`${id}-delay`}
              type="number"
              min={1}
              step={1}
              value={c.delayValue}
              aria-invalid={delayError || undefined}
              aria-describedby={delayError ? `${id}-delay-error` : undefined}
              onChange={(e) => patch({ delayValue: e.target.value })}
            />
            <select
              className={SEGMENT_SELECT}
              value={c.delayUnit}
              aria-label={t('trigger.delay')}
              aria-invalid={delayError || undefined}
              aria-describedby={delayError ? `${id}-delay-error` : undefined}
              onChange={(e) => patch({ delayUnit: e.target.value as DelayUnit })}
            >
              <option value="hour">{t('trigger.unitHour')}</option>
              <option value="day">{t('trigger.unitDay')}</option>
            </select>
          </div>
          <FieldError
            id={`${id}-delay-error`}
            show={delayError}
            text={t(
              c.triggerType === 'appointment_completed'
                ? 'errors.delayAppointment'
                : 'errors.delayNewCustomer',
            )}
          />
        </div>
      ) : null}
      {c.triggerType === 'birthday' ? (
        <p className="text-sm text-ink-muted">{t('trigger.birthdayHint')}</p>
      ) : null}
      {c.triggerType === 'segment_entry' ? (
        <p className="text-sm text-ink-muted">{t('trigger.segmentEntryHint')}</p>
      ) : null}
      {c.triggerType === 'package_expiring' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-before`} className="text-sm font-medium text-ink">
            {t('trigger.daysBefore')}
          </label>
          <select
            id={`${id}-before`}
            className={SEGMENT_SELECT}
            value={c.daysBefore ?? 7}
            aria-describedby={`${id}-before-hint`}
            onChange={(e) => patch({ daysBefore: e.target.value === '1' ? 1 : 7 })}
          >
            {PACKAGE_EXPIRING_MARKS.map((days) => (
              <option key={days} value={days}>
                {t('trigger.daysBeforeOption', { days })}
              </option>
            ))}
          </select>
          <p id={`${id}-before-hint`} className="text-sm text-ink-muted">
            {t('trigger.packageHint')}
          </p>
        </div>
      ) : null}
    </fieldset>
  );
}

function ServiceChoices({
  branchId,
  selected,
  dispatch,
  labelId,
  errorId,
}: Readonly<{
  branchId: string;
  selected: readonly string[];
  dispatch: Dispatch<WizardAction>;
  labelId: string;
  errorId?: string;
}>) {
  const t = useTranslations('campaign.wizard.trigger');
  const services = useBranchServices(branchId);
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      aria-busy={services.isPending || undefined}
      className="flex flex-col gap-2"
    >
      {services.isPending ? (
        <Skeleton className="h-11" />
      ) : services.isError ? (
        <Notice tone="warning" live>
          {t('servicesLoadFailed')}
        </Notice>
      ) : (
        services.data
          .filter((item) => item.enabled && item.service.status === 'active')
          .map(({ service }) => (
            <label key={service.id} className="flex min-h-6 items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                className="size-4 accent-brand"
                checked={selected.includes(service.id)}
                aria-invalid={errorId ? true : undefined}
                aria-describedby={errorId}
                onChange={(e) =>
                  dispatch({
                    type: 'continuous',
                    patch: {
                      serviceIds: e.target.checked
                        ? [...selected, service.id]
                        : selected.filter((id) => id !== service.id),
                    },
                  })
                }
              />
              {service.name}
            </label>
          ))
      )}
    </div>
  );
}
