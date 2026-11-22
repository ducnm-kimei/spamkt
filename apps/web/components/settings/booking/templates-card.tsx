'use client';

import {
  BOOKING_TEMPLATE_ALLOWED,
  BOOKING_TEMPLATE_MAX,
  validateBookingTemplate,
  BOOKING_TEMPLATE_KEYS,
  type BookingMessageKey,
} from '@spamkt/shared';
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { bookingErrorKey } from '@/lib/booking/access';
import { usePatchTenantBooking, useTenantBooking } from '@/lib/booking/tenant-booking';
import {
  insertVariable,
  previewTemplate,
  templateErrorKey,
  type TemplateErrorKey,
} from '@/lib/booking/templates';
import { ApiError } from '@/lib/api/client';

type TemplateKey = BookingMessageKey;
type TemplateError = Exclude<TemplateErrorKey, 'templateInvalid'>;
const AREA =
  'min-h-32 w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink placeholder:text-ink-muted pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand aria-invalid:border-2 aria-invalid:border-danger';

export function TemplatesCard({
  keys = BOOKING_TEMPLATE_KEYS,
  title,
}: Readonly<{ keys?: readonly BookingMessageKey[]; title?: string }>) {
  const t = useTranslations('settings.booking.templates');
  const booking = useTranslations('settings.booking');
  const errors = useTranslations('settings.booking.templates.errors');
  const query = useTenantBooking(true);
  const update = usePatchTenantBooking();
  const { toast } = useToast();
  const [selected, setSelected] = useState<TemplateKey>(keys[0]!);
  const [drafts, setDrafts] = useState<Partial<Record<TemplateKey, string>>>({});
  const [invalid, setInvalid] = useState<TemplateError | null>(null);
  const [asking, setAsking] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const options = useRef<Array<HTMLButtonElement | null>>([]);
  const data = query.data;
  const template = data?.messageTemplates[selected];
  const text = drafts[selected] ?? template?.text ?? '';
  const count = [...text].length;
  const serverError = update.isError ? update.error : null;
  const serverErrorText = serverError
    ? serverError instanceof ApiError && serverError.code.startsWith('TEMPLATE_')
      ? (() => {
          const key = templateErrorKey(serverError.code);
          return key === 'templateInvalid' ? booking('errors.templateInvalid') : errors(key);
        })()
      : booking(`errors.${bookingErrorKey(serverError)}`)
    : null;
  const errorText = invalid ? errors(invalid, { max: BOOKING_TEMPLATE_MAX }) : serverErrorText;
  const dialogError = asking ? serverErrorText : null;

  useLayoutEffect(() => {
    if (caret === null || !area.current) return;
    area.current.focus();
    area.current.setSelectionRange(caret, caret);
    setCaret(null);
  }, [caret, text]);

  const select = (key: TemplateKey) => {
    setSelected(key);
    setInvalid(null);
    update.reset();
  };
  const onOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const offset =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    const target =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? keys.length - 1
          : offset
            ? (index + offset + keys.length) % keys.length
            : -1;
    if (target < 0) return;
    event.preventDefault();
    const key = keys[target]!;
    select(key);
    options.current[target]?.focus();
  };
  const patch = async (key: TemplateKey, value: string | null) => {
    if (update.isPending) return;
    setInvalid(null);
    update.reset();
    try {
      const saved = await update.mutateAsync({ messageTemplates: { [key]: value } });
      setDrafts((current) => ({ ...current, [key]: saved.messageTemplates[key].text }));
      setAsking(false);
      toast({ title: booking('saved') });
    } catch {
      // Keep the draft and show the server error beside the field.
    }
  };
  const save = () => {
    if (!template || update.isPending) return;
    const result = validateBookingTemplate(selected, text);
    if (!result.ok) {
      update.reset();
      setInvalid(templateErrorKey(result.code) as TemplateError);
      return;
    }
    void patch(selected, text);
  };
  const restore = () => {
    if (!template || template.isDefault || update.isPending) return;
    void patch(selected, null);
  };
  const addVariable = (name: string) => {
    const input = area.current;
    if (!input) return;
    const result = insertVariable(text, input.selectionStart, input.selectionEnd, name);
    setDrafts((current) => ({ ...current, [selected]: result.text }));
    setInvalid(null);
    update.reset();
    setCaret(result.caret);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{title ?? t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-5">
        {query.isPending ? (
          <Skeleton role="status" aria-label={t('loading')} className="h-32" />
        ) : null}
        {query.isError ? (
          <Notice tone="danger" live>
            <div className="flex flex-col items-start gap-2">
              <p>{t('loadError', { error: booking(`errors.${bookingErrorKey(query.error)}`) })}</p>
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
                {booking('retry')}
              </Button>
            </div>
          </Notice>
        ) : null}
        {data && template ? (
          <>
            <div role="radiogroup" aria-label={t('pick')} className="flex flex-wrap gap-2">
              {keys.map((key, index) => (
                <Button
                  key={key}
                  ref={(node) => {
                    options.current[index] = node;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected === key}
                  tabIndex={selected === key ? 0 : -1}
                  variant={selected === key ? 'default' : 'outline'}
                  onClick={() => select(key)}
                  onKeyDown={(event) => onOptionKeyDown(event, index)}
                >
                  {t(`key.${key}`)}
                </Button>
              ))}
            </div>
            <div className="flex min-w-0 flex-col gap-2">
              <label htmlFor="booking-template-text" className="text-sm font-medium">
                {t(`key.${selected}`)}
              </label>
              <textarea
                ref={area}
                id="booking-template-text"
                value={text}
                className={AREA}
                aria-invalid={!!errorText}
                aria-describedby="booking-template-count booking-template-error"
                onChange={(event) => {
                  setDrafts((current) => ({ ...current, [selected]: event.target.value }));
                  setInvalid(null);
                  update.reset();
                }}
              />
              <div className="flex flex-wrap justify-between gap-2 text-xs text-ink-muted">
                <span id="booking-template-count">
                  {t('count', { count, max: BOOKING_TEMPLATE_MAX })}
                </span>
                <span>{t('variables')}</span>
              </div>
              <div role="group" aria-label={t('variables')} className="flex flex-wrap gap-2">
                {(BOOKING_TEMPLATE_ALLOWED[selected] as readonly string[]).map((name) => (
                  <Button
                    key={name}
                    type="button"
                    variant="outline"
                    size="sm"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => addVariable(name)}
                  >
                    {'{' + name + '}'}
                  </Button>
                ))}
              </div>
              {errorText ? <FormError id="booking-template-error">{errorText}</FormError> : null}
              {!errorText ? <span id="booking-template-error" className="sr-only" /> : null}
            </div>
            <section
              aria-labelledby="booking-template-preview-title"
              className="flex min-w-0 flex-col gap-2"
            >
              <h3 id="booking-template-preview-title" className="text-sm font-semibold">
                {t('preview')}
              </h3>
              <p
                aria-live="polite"
                className="min-h-14 whitespace-pre-wrap break-words rounded-control border border-line bg-surface-raised p-3 text-sm text-ink"
              >
                {previewTemplate(selected, text)}
              </p>
            </section>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                disabled={template.isDefault || update.isPending}
                onClick={() => setAsking(true)}
              >
                {t('restore')}
              </Button>
              <Button disabled={update.isPending} onClick={save}>
                {t('save')}
              </Button>
            </div>
            <ConfirmDialog
              open={asking}
              title={t('restoreTitle')}
              body={t('restoreBody')}
              confirmLabel={t('restore')}
              pending={update.isPending}
              error={dialogError}
              onConfirm={restore}
              onClose={() => {
                setAsking(false);
                update.reset();
              }}
            />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
