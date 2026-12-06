'use client';
// One material row of the consumption form (S8-17b2): the recipe quantity is shown for reference
// only, the used quantity is typed by the user in the base unit, and the lot is an explicit choice
// (a known lot of the chosen warehouse, or "no lot"). No automatic FEFO and no stock amounts.
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ConsumptionDraftLine, LotChoice } from '@/lib/appointments/consumption-model';

export const NO_LOT_VALUE = '__none__';

export type LineMaterial = {
  name: string;
  code: string;
  baseUnit: string;
  archived: boolean;
};

export type LineLot = { lotCode: string; expiryDate: string | null };

const lotValue = (lot: LotChoice) =>
  lot.kind === 'none' ? NO_LOT_VALUE : lot.kind === 'lot' ? lot.lotCode : '';

const date = (value: string) =>
  new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(`${value}T00:00:00+07:00`));

/** Stable DOM ids of a line's controls, used for linked errors and first-invalid focus. */
export const lineControlId = (formId: string, lineKey: string, field: 'quantity' | 'lot') =>
  `${formId}-${lineKey}-${field}`;

export function ConsumptionLine({
  formId,
  line,
  material,
  lots,
  errors,
  disabled,
  onChange,
  onRemove,
}: Readonly<{
  formId: string;
  line: ConsumptionDraftLine;
  material: LineMaterial;
  lots: readonly LineLot[];
  /** Translated messages per field of this line. */
  errors: Partial<Record<'material' | 'quantity' | 'lot', string>>;
  disabled: boolean;
  onChange: (next: ConsumptionDraftLine) => void;
  onRemove: () => void;
}>) {
  const t = useTranslations('appointmentConsumption');
  const quantityId = lineControlId(formId, line.key, 'quantity');
  const lotId = lineControlId(formId, line.key, 'lot');
  const materialErrorId = `${formId}-${line.key}-material-error`;
  const quantityErrorId = `${quantityId}-error`;
  const lotErrorId = `${lotId}-error`;
  const referenceId = `${formId}-${line.key}-reference`;
  const describedBy = (...ids: (string | false)[]) => ids.filter(Boolean).join(' ') || undefined;

  return (
    <li
      className="grid gap-3 rounded-control border border-line p-3"
      aria-describedby={errors.material ? materialErrorId : undefined}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold break-words">
            {material.name}{' '}
            {material.archived ? <Badge tone="warning">{t('archived')}</Badge> : null}
          </p>
          <p className="text-xs text-ink-muted">{material.code}</p>
          {line.referenceQuantity !== null ? (
            <p id={referenceId} className="text-sm text-ink-muted">
              {t('reference', { quantity: line.referenceQuantity, unit: material.baseUnit })}
            </p>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={onRemove}
          aria-label={t('removeLine', { name: material.name })}
        >
          <span aria-hidden="true">×</span>
        </Button>
      </div>
      {errors.material ? (
        <p id={materialErrorId} className="text-sm text-danger">
          {errors.material}
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1 text-sm">
          <label htmlFor={quantityId}>{t('quantity', { unit: material.baseUnit })}</label>
          <Input
            id={quantityId}
            inputMode="decimal"
            autoComplete="off"
            value={line.quantity}
            disabled={disabled}
            aria-invalid={errors.quantity ? true : undefined}
            aria-describedby={describedBy(
              Boolean(errors.quantity) && quantityErrorId,
              line.referenceQuantity !== null && referenceId,
            )}
            onChange={(event) => onChange({ ...line, quantity: event.target.value })}
          />
          {errors.quantity ? (
            <p id={quantityErrorId} className="text-danger">
              {errors.quantity}
            </p>
          ) : null}
        </div>
        <div className="grid gap-1 text-sm">
          <label htmlFor={lotId}>{t('lot')}</label>
          <select
            id={lotId}
            className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-2 aria-invalid:border-2 aria-invalid:border-danger"
            value={lotValue(line.lot)}
            disabled={disabled}
            aria-invalid={errors.lot ? true : undefined}
            aria-describedby={errors.lot ? lotErrorId : undefined}
            onChange={(event) => {
              const value = event.target.value;
              onChange({
                ...line,
                lot:
                  value === ''
                    ? { kind: 'unset' }
                    : value === NO_LOT_VALUE
                      ? { kind: 'none' }
                      : { kind: 'lot', lotCode: value },
              });
            }}
          >
            <option value="">{t('lotPlaceholder')}</option>
            <option value={NO_LOT_VALUE}>{t('noLot')}</option>
            {lots.map((lot) => (
              <option key={lot.lotCode} value={lot.lotCode}>
                {lot.expiryDate
                  ? t('lotExpiry', { lot: lot.lotCode, date: date(lot.expiryDate) })
                  : lot.lotCode}
              </option>
            ))}
          </select>
          {errors.lot ? (
            <p id={lotErrorId} className="text-danger">
              {errors.lot}
            </p>
          ) : null}
        </div>
      </div>
    </li>
  );
}
