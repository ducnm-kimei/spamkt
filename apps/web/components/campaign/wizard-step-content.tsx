'use client';
// S6-13f: wizard step 3. Text-only template (Q-56) with variable buttons and a Zalo-bubble
// preview; the preview is plain text, never HTML. The server validates again (422).
import { useId, useLayoutEffect, useRef, type Dispatch } from 'react';
import { useTranslations } from 'use-intl';
import { CAMPAIGN_TEMPLATE_MAX, type CAMPAIGN_TEMPLATE_VARIABLES } from '@spamkt/shared';
import { Button } from '@/components/ui/button';
import {
  insertVariable,
  previewMessage,
  type WizardAction,
  type WizardDraft,
  type WizardError,
} from '@/lib/campaign/wizard';
import { cn } from '@/lib/utils';
import { FieldError } from './wizard-step-basics';

const VARIABLES = [
  'ten_khach',
  'co_so',
  'link_dat_lich',
] as const satisfies readonly (keyof typeof CAMPAIGN_TEMPLATE_VARIABLES)[];

export function WizardStepContent({
  draft,
  dispatch,
  errors,
  branchName,
  sampleName,
}: Readonly<{
  draft: WizardDraft;
  dispatch: Dispatch<WizardAction>;
  errors: readonly WizardError[];
  branchName: string;
  sampleName: string | null;
}>) {
  const t = useTranslations('campaign.wizard');
  const id = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);

  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    const ta = ref.current;
    if (caret === null || ta === null) return;
    pendingCaret.current = null;
    ta.focus();
    ta.setSelectionRange(caret, caret);
  }, [draft.template]);

  const insert = (variable: (typeof VARIABLES)[number]) => {
    const ta = ref.current;
    const at = ta?.selectionStart ?? draft.template.length;
    const result = insertVariable(draft.template, at, ta?.selectionEnd ?? at, variable);
    pendingCaret.current = result.caret;
    dispatch({ type: 'set', patch: { template: result.text } });
  };

  const preview = previewMessage(draft.template, {
    customerName: sampleName,
    branchName,
    linkLabel: t('linkLabel'),
  });
  const contentErrors = errors.filter((e): e is Extract<WizardError, `template${string}`> =>
    e.startsWith('template'),
  );
  const describedBy = [`${id}-count`, ...contentErrors.map((e) => `${id}-${e}`)].join(' ');

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="text-sm font-medium text-ink">
          {t('content')}
        </label>
        <textarea
          ref={ref}
          id={id}
          rows={6}
          value={draft.template}
          aria-invalid={contentErrors.length > 0 || undefined}
          aria-describedby={describedBy}
          onChange={(e) => dispatch({ type: 'set', patch: { template: e.target.value } })}
          className={cn(
            'w-full rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink',
            'focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand',
            'aria-invalid:border-2 aria-invalid:border-danger pointer-fine:text-sm',
          )}
        />
        <p id={`${id}-count`} className="self-end text-sm text-ink-muted">
          {t('count', { n: [...draft.template].length, max: CAMPAIGN_TEMPLATE_MAX })}
        </p>
        {contentErrors.map((e) => (
          <FieldError key={e} id={`${id}-${e}`} show text={t(`errors.${e}`)} />
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {VARIABLES.map((v) => (
          <Button key={v} type="button" variant="outline" size="sm" onClick={() => insert(v)}>
            {t(`insert.${v}`)}
          </Button>
        ))}
      </div>
      <p className="text-sm text-ink-muted">{t('noImage')}</p>
      <section aria-labelledby={`${id}-preview`} className="flex flex-col gap-2">
        <h3 id={`${id}-preview`} className="text-sm font-medium text-ink">
          {t('previewTitle')}
        </h3>
        <p
          className={cn(
            'max-w-sm self-start whitespace-pre-wrap break-words rounded-2xl border border-line bg-surface-raised px-4 py-3 text-sm',
            preview === null ? 'text-ink-muted' : 'text-ink',
          )}
        >
          {preview ?? t('previewEmpty')}
        </p>
      </section>
    </div>
  );
}
