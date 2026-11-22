'use client';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  SHIFT_SEGMENTS_MAX,
  draftError,
  emptyDraft,
  segmentsToDraft,
  shiftErrorKey,
  toBody,
  useSaveShiftTemplate,
  warningPositions,
  type DraftErrorKey,
  type ShiftTemplate,
  type TemplateDraft,
} from '@/lib/shift/templates';

export function ShiftTemplateDialog({
  branchId,
  template,
  onClose,
  onSaved,
}: Readonly<{
  branchId: string;
  template: ShiftTemplate | null;
  onClose: () => void;
  onSaved: (warningPositions: number[]) => void;
}>) {
  const t = useTranslations('settings.shifts');
  const errors = useTranslations('settings.shifts.errors');
  const save = useSaveShiftTemplate(branchId);
  const [draft, setDraft] = useState<TemplateDraft>(() =>
    template ? { name: template.name, segments: segmentsToDraft(template.segments) } : emptyDraft(),
  );
  const [invalid, setInvalid] = useState<DraftErrorKey | null>(null);
  const nameId = useId();
  const errorId = useId();
  const archived = template?.status === 'archived';
  const serverKey = save.isError ? shiftErrorKey(save.error) : null;
  const nameError = invalid === 'name' || serverKey === 'nameTaken';
  const nameMessage =
    invalid === 'name'
      ? t('fieldErrors.name')
      : serverKey === 'nameTaken'
        ? errors('nameTaken')
        : null;
  const segmentsMessage = invalid === 'segments' ? t('fieldErrors.segments') : null;
  const formMessage = serverKey && serverKey !== 'nameTaken' ? errors(serverKey) : null;

  const edit = (next: TemplateDraft) => {
    setDraft(next);
    setInvalid(null);
    save.reset();
  };
  const setSegment = (index: number, key: 'startsLocal' | 'endsLocal', value: string) =>
    edit({
      ...draft,
      segments: draft.segments.map((s, i) => (i === index ? { ...s, [key]: value } : s)),
    });
  const submit = () => {
    if (save.isPending) return;
    const problem = draftError(draft);
    setInvalid(problem);
    if (problem) return;
    const body = template ? toBody(draft, template.version, template.status) : toBody(draft);
    save.mutate(
      { id: template?.id, body },
      {
        onSuccess: (result) => {
          onSaved(warningPositions(result));
          onClose();
        },
      },
    );
  };
  const restore = () => {
    if (!template || save.isPending) return;
    save.mutate(
      {
        id: template.id,
        body: toBody(
          { name: template.name, segments: segmentsToDraft(template.segments) },
          template.version,
          'active',
        ),
      },
      {
        onSuccess: () => {
          onSaved([]);
          onClose();
        },
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={archived ? t('dialogRestore') : template ? t('dialogEdit') : t('dialogAdd')}
      description={archived ? t('restoreBody') : undefined}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          {archived ? (
            <Button aria-disabled={save.isPending} onClick={restore}>
              {t('restore')}
            </Button>
          ) : (
            <Button aria-disabled={save.isPending} onClick={submit}>
              {t('save')}
            </Button>
          )}
        </>
      }
    >
      {archived ? (
        <p className="text-sm text-ink">{template.name}</p>
      ) : (
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-2">
            <label htmlFor={nameId} className="text-sm font-medium">
              {t('name')}
            </label>
            <Input
              id={nameId}
              value={draft.name}
              aria-invalid={nameError}
              aria-describedby={errorId}
              onChange={(event) => edit({ ...draft, name: event.target.value })}
            />
            {nameMessage ? <FormError id={errorId}>{nameMessage}</FormError> : null}
          </div>
          <fieldset
            className="flex min-w-0 flex-col gap-3"
            aria-invalid={segmentsMessage !== null}
            aria-describedby={`${errorId}-segments`}
          >
            <legend className="mb-2 text-sm font-medium">{t('segments')}</legend>
            {draft.segments.map((segment, index) => (
              <div key={index} className="flex min-w-0 flex-wrap items-end gap-2">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <label htmlFor={`${nameId}-s${index}`} className="text-xs text-ink-muted">
                    {t('segmentStart', { n: index + 1 })}
                  </label>
                  <Input
                    id={`${nameId}-s${index}`}
                    type="time"
                    step={300}
                    value={segment.startsLocal}
                    aria-invalid={segmentsMessage !== null}
                    onChange={(event) => setSegment(index, 'startsLocal', event.target.value)}
                  />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <label htmlFor={`${nameId}-e${index}`} className="text-xs text-ink-muted">
                    {t('segmentEnd', { n: index + 1 })}
                  </label>
                  <Input
                    id={`${nameId}-e${index}`}
                    type="time"
                    step={300}
                    value={segment.endsLocal}
                    aria-invalid={segmentsMessage !== null}
                    onChange={(event) => setSegment(index, 'endsLocal', event.target.value)}
                  />
                </div>
                {draft.segments.length > 1 ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      edit({ ...draft, segments: draft.segments.filter((_, i) => i !== index) })
                    }
                  >
                    {t('removeSegment', { n: index + 1 })}
                  </Button>
                ) : null}
              </div>
            ))}
            <div id={`${errorId}-segments`}>
              {segmentsMessage ? (
                <FormError id={`${errorId}-segments-msg`}>{segmentsMessage}</FormError>
              ) : null}
            </div>
            {draft.segments.length < SHIFT_SEGMENTS_MAX ? (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                onClick={() =>
                  edit({
                    ...draft,
                    segments: [...draft.segments, { startsLocal: '13:00', endsLocal: '17:00' }],
                  })
                }
              >
                {t('addSegment')}
              </Button>
            ) : null}
          </fieldset>
        </div>
      )}
      {formMessage ? <FormError id={`${errorId}-form`}>{formMessage}</FormError> : null}
    </Dialog>
  );
}
