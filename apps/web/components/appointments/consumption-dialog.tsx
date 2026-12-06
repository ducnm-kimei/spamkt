'use client';
// Records the materials used on one appointment (S8-17b2). The recipe is a reference: every
// quantity is typed by the user, every lot is an explicit choice, and nothing is submitted
// automatically. The POST goes through useRecordConsumption (frozen body + Idempotency-Key per
// uncertain attempt, synchronous double-submit guard). Errors keep the form; a server lineNo maps
// back to the submitted row. No stock amounts, costs or customer details are shown.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { ConsumptionOptions } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { useToast } from '@/components/ui/toast';
import { ApiError } from '@/lib/api/client';
import { useConsumptionOptions, useRecordConsumption } from '@/lib/appointments/consumption';
import {
  buildConsumptionRequest,
  initialConsumptionForm,
  lineKeyForServerLineNo,
  mergeConsumptionLots,
  sameId,
  type ConsumptionAppointmentRef,
  type ConsumptionDraftLine,
  type ConsumptionFieldError,
  type ConsumptionForm,
  type ConsumptionViewer,
  type ExtraMaterial,
} from '@/lib/appointments/consumption-model';
import { ConsumptionLine, lineControlId, type LineMaterial } from './consumption-line';
import { ConsumptionMaterialPicker } from './consumption-material-picker';

type LineField = 'material' | 'quantity' | 'lot';
type MessageCode = ConsumptionFieldError['code'] | 'insufficientStock' | 'lotExpiryMismatch';
type DisplayError = {
  lineKey: string | null;
  field: ConsumptionFieldError['field'];
  code: MessageCode;
};
export type ConsumptionNotice =
  'uncertain' | 'keyReused' | 'forbidden' | 'notInService' | 'generic';

const NOTE_MAX = 500;

/**
 * Turns a rejected POST into what the form shows: a line error when the server names the failing
 * line (lineNo, 1-based, of the submitted body), otherwise one privacy-safe notice.
 */
export function serverErrorView(
  error: unknown,
  lineKeys: readonly string[],
): { notice: ConsumptionNotice | null; line: DisplayError | null } {
  if (!(error instanceof ApiError)) return { notice: 'generic', line: null };
  if (error.status === 401 || error.status === 403 || error.status === 404)
    return { notice: 'forbidden', line: null };
  const code: string = error.code;
  if (code === 'APPOINTMENT_NOT_IN_SERVICE') return { notice: 'notInService', line: null };
  const lineCode: MessageCode | null =
    code === 'INSUFFICIENT_STOCK'
      ? 'insufficientStock'
      : code === 'LOT_EXPIRY_MISMATCH'
        ? 'lotExpiryMismatch'
        : code === 'PRODUCT_NOT_IN_NORM'
          ? 'notInRecipe'
          : code === 'QUANTITY_INVALID'
            ? 'invalid'
            : null;
  const lineKey = lineKeyForServerLineNo(lineKeys, error.problem?.lineNo);
  if (lineCode && lineKey) {
    const field: LineField =
      lineCode === 'lotExpiryMismatch'
        ? 'lot'
        : lineCode === 'notInRecipe'
          ? 'material'
          : 'quantity';
    return { notice: null, line: { lineKey, field, code: lineCode } };
  }
  return { notice: 'generic', line: null };
}

/** The control to focus for the first error, in on-screen order. */
function firstInvalidId(formId: string, form: ConsumptionForm, errors: readonly DisplayError[]) {
  if (errors.some((e) => e.field === 'warehouse')) return `${formId}-warehouse`;
  for (const line of form.lines) {
    const own = errors.filter((e) => e.lineKey === line.key);
    if (own.length === 0) continue;
    const lotOnly = !own.some((e) => e.field !== 'lot');
    return lineControlId(formId, line.key, lotOnly ? 'lot' : 'quantity');
  }
  if (errors.some((e) => e.field === 'note')) return `${formId}-note`;
  return `${formId}-summary`;
}

export function ConsumptionDialog({
  viewer,
  appointment,
  onClose,
  record,
}: Readonly<{
  viewer: ConsumptionViewer;
  appointment: ConsumptionAppointmentRef;
  onClose: () => void;
  record?: ReturnType<typeof useRecordConsumption>;
}>) {
  const t = useTranslations('appointmentConsumption');
  const localRecord = useRecordConsumption(viewer, appointment);
  const options = useConsumptionOptions(viewer, appointment, { available: true, open: true });
  if (options.status === 'ready' && options.data)
    return (
      <ConsumptionFormDialog
        key={appointment.id}
        viewer={viewer}
        appointment={appointment}
        options={options.data}
        record={record ?? localRecord}
        onClose={onClose}
      />
    );
  return (
    <Dialog
      open
      title={t('title')}
      className="max-w-[640px]"
      onOpenChange={(open) => !open && onClose()}
    >
      {options.status === 'loading' ? <p role="status">{t('loading')}</p> : null}
      {options.status === 'denied' || options.status === 'idle' ? (
        <Notice tone="danger" live>
          {t('errors.forbidden')}
        </Notice>
      ) : null}
      {options.status === 'error' ? (
        <>
          <Notice tone="danger" live>
            {t('errors.generic')}
          </Notice>
          <Button variant="outline" className="justify-self-start" onClick={options.refetch}>
            {t('retry')}
          </Button>
        </>
      ) : null}
    </Dialog>
  );
}

function ConsumptionFormDialog({
  viewer,
  appointment,
  options,
  onClose,
  record,
}: Readonly<{
  viewer: ConsumptionViewer;
  appointment: ConsumptionAppointmentRef;
  options: ConsumptionOptions;
  onClose: () => void;
  record: ReturnType<typeof useRecordConsumption>;
}>) {
  const t = useTranslations('appointmentConsumption');
  const { toast } = useToast();
  const formId = useId();
  const [form, setForm] = useState<ConsumptionForm>(() => initialConsumptionForm(options));
  const [extras, setExtras] = useState<ExtraMaterial[]>([]);
  const [extraLots, setExtraLots] = useState<ConsumptionOptions['lots']>([]);
  const [errors, setErrors] = useState<DisplayError[]>([]);
  const [notice, setNotice] = useState<ConsumptionNotice | null>(() =>
    record.outcome === 'uncertain' || record.outcome === 'keyReused' ? record.outcome : null,
  );
  const [focusRequest, setFocusRequest] = useState<{ id: string } | null>(null);
  const counter = useRef(0);
  const availableLots = mergeConsumptionLots(options.lots, extraLots);

  useEffect(() => {
    if (!focusRequest) return;
    document.getElementById(focusRequest.id)?.focus();
  }, [focusRequest]);

  const restricted = options.restrictedToNorm;
  const emptyRecipe = options.norm.length === 0;
  const blocked = restricted && emptyRecipe;

  const materialOf = (line: ConsumptionDraftLine): LineMaterial => {
    const n = options.norm.find((m) => sameId(m.productId, line.productId));
    if (n)
      return {
        name: n.productName,
        code: n.productCode,
        baseUnit: n.baseUnit,
        archived: n.productStatus === 'archived',
      };
    const e = extras.find((m) => sameId(m.productId, line.productId));
    return e
      ? { name: e.name, code: e.code, baseUnit: e.baseUnit, archived: false }
      : { name: t('material'), code: '', baseUnit: '', archived: false };
  };
  const lotsOf = (line: ConsumptionDraftLine) =>
    availableLots.filter(
      (lot) => sameId(lot.warehouseId, form.warehouseId) && sameId(lot.productId, line.productId),
    );
  const message = (code: MessageCode) => t(`errors.${code}`);
  const lineErrors = (key: string) => {
    const out: Partial<Record<LineField, string>> = {};
    for (const e of errors)
      if (
        e.lineKey === key &&
        (e.field === 'material' || e.field === 'quantity' || e.field === 'lot')
      )
        out[e.field] ??= message(e.code);
    return out;
  };
  const formError = (field: 'warehouse' | 'lines' | 'note') =>
    errors.find((e) => e.lineKey === null && e.field === field);

  const updateLine = (next: ConsumptionDraftLine) =>
    setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.key === next.key ? next : l)) }));
  const removeLine = (key: string) =>
    setForm((f) => ({ ...f, lines: f.lines.filter((l) => l.key !== key) }));
  const pick = (material: ExtraMaterial, lots: ConsumptionOptions['lots']) => {
    setExtraLots((known) => mergeConsumptionLots(known, lots));
    counter.current += 1;
    const key = `extra-${counter.current}-${material.productId.toLowerCase()}`;
    setExtras((list) =>
      list.some((m) => sameId(m.productId, material.productId)) ? list : [...list, material],
    );
    setForm((f) => ({
      ...f,
      lines: [
        ...f.lines,
        {
          key,
          productId: material.productId,
          source: 'extra',
          quantity: '',
          referenceQuantity: null,
          lot: { kind: 'unset' },
        },
      ],
    }));
    setFocusRequest({ id: lineControlId(formId, key, 'quantity') });
  };

  const send = async (acknowledgeKeyReuse = false) => {
    if (record.pending) return;
    const built = buildConsumptionRequest({ ...options, lots: availableLots }, form, extras);
    if (!built.ok) {
      setErrors(built.errors);
      setNotice(null);
      setFocusRequest({ id: firstInvalidId(formId, form, built.errors) });
      return;
    }
    setErrors([]);
    setNotice(null);
    const result = await record.submit(built.body, { acknowledgeKeyReuse });
    switch (result.kind) {
      case 'busy':
        return;
      case 'completed':
        toast({ title: t('success') });
        onClose();
        return;
      case 'denied':
        setNotice('forbidden');
        break;
      case 'keyReused':
      case 'keyReusedBlocked':
        setNotice('keyReused');
        break;
      case 'uncertain':
        setNotice('uncertain');
        break;
      case 'rejected': {
        const view = serverErrorView(result.error, built.lineKeys);
        if (view.line) {
          setErrors([view.line]);
          setFocusRequest({ id: firstInvalidId(formId, form, [view.line]) });
          return;
        }
        setNotice(view.notice);
        break;
      }
    }
    setFocusRequest({ id: `${formId}-summary` });
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void send();
  };

  const linesError = formError('lines');
  const warehouseError = formError('warehouse');
  const noteError = formError('note');
  const pending = record.pending;

  return (
    <Dialog
      open
      title={t('title')}
      description={t('description')}
      className="max-w-[640px]"
      dismissOnBackdrop={false}
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          {notice === 'keyReused' ? (
            <Button
              variant="outline"
              aria-disabled={pending || undefined}
              onClick={() => void send(true)}
            >
              {t('errors.keyReusedConfirm')}
            </Button>
          ) : null}
          {blocked || notice === 'forbidden' ? null : (
            <Button aria-disabled={pending || undefined} onClick={() => void send()}>
              {pending ? t('submitting') : notice === 'uncertain' ? t('retry') : t('submit')}
            </Button>
          )}
        </>
      }
    >
      <form id={formId} noValidate className="grid gap-4" onSubmit={onSubmit}>
        <div id={`${formId}-summary`} tabIndex={-1} className="grid gap-2 outline-none">
          {notice ? (
            <Notice tone={notice === 'uncertain' ? 'warning' : 'danger'} live>
              {t(`errors.${notice}`)}
            </Notice>
          ) : null}
          {linesError ? (
            <Notice tone="danger" live>
              {message(linesError.code)}
            </Notice>
          ) : null}
        </div>
        {emptyRecipe ? (
          <Notice tone={restricted ? 'warning' : 'info'}>
            {restricted ? t('emptyRecipeRestricted') : t('emptyRecipe')}
          </Notice>
        ) : null}
        <div className="grid gap-1 text-sm">
          <label htmlFor={`${formId}-warehouse`}>{t('warehouse')}</label>
          <select
            id={`${formId}-warehouse`}
            className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-2 aria-invalid:border-2 aria-invalid:border-danger"
            value={form.warehouseId ?? ''}
            disabled={pending}
            aria-invalid={warehouseError ? true : undefined}
            aria-describedby={warehouseError ? `${formId}-warehouse-error` : undefined}
            onChange={(event) => {
              const warehouseId = event.target.value || null;
              setForm((f) => ({
                ...f,
                warehouseId,
                // A lot belongs to one warehouse: choosing another asks for the lot again.
                lines: f.lines.map((l) =>
                  l.lot.kind === 'lot' ? { ...l, lot: { kind: 'unset' } } : l,
                ),
              }));
            }}
          >
            <option value="">{t('warehousePlaceholder')}</option>
            {options.warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
          {warehouseError ? (
            <p id={`${formId}-warehouse-error`} className="text-danger">
              {message(warehouseError.code)}
            </p>
          ) : null}
        </div>
        {form.lines.length > 0 ? (
          <ul className="grid gap-3" aria-label={t('material')}>
            {form.lines.map((line) => (
              <ConsumptionLine
                key={line.key}
                formId={formId}
                line={line}
                material={materialOf(line)}
                lots={lotsOf(line)}
                errors={lineErrors(line.key)}
                disabled={pending}
                onChange={updateLine}
                onRemove={() => removeLine(line.key)}
              />
            ))}
          </ul>
        ) : null}
        {restricted ? null : (
          <ConsumptionMaterialPicker
            viewer={viewer}
            appointment={appointment}
            options={options}
            disabled={pending}
            onPick={pick}
          />
        )}
        {blocked ? null : (
          <div className="grid gap-1 text-sm">
            <label htmlFor={`${formId}-note`}>{t('note')}</label>
            <textarea
              id={`${formId}-note`}
              rows={2}
              maxLength={NOTE_MAX}
              value={form.note}
              disabled={pending}
              aria-invalid={noteError ? true : undefined}
              aria-describedby={noteError ? `${formId}-note-error` : undefined}
              className="min-h-11 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base pointer-fine:text-sm"
              onChange={(event) => setForm((f) => ({ ...f, note: event.target.value }))}
            />
            {noteError ? (
              <p id={`${formId}-note-error`} className="text-danger">
                {message(noteError.code)}
              </p>
            ) : null}
          </div>
        )}
      </form>
    </Dialog>
  );
}
