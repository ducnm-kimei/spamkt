'use client';
// S13-03c; invariants 2, 7: whether one note or photo shows to the customer in their app. The state
// is the API's answer; the server checks the permission again. Without customer.clinical.note it is
// only a badge. A failure says a sentence, never the note's text.
import type { ClinicalVisibilityPut } from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { can, useMe } from '@/lib/auth/use-me';
import {
  clinicalWriteProblem,
  useSetClinicalVisibility,
  type ClinicalWriteProblem,
} from '@/lib/customers/clinical';

export function ClinicalVisibilityToggle({
  customerId,
  itemKind,
  itemId,
  visibility,
  label,
}: Readonly<{
  customerId: string;
  itemKind: ClinicalVisibilityPut['itemKind'];
  itemId: string;
  visibility: ClinicalVisibilityPut['visibility'];
  /** What the item is, for the screen reader (a date and a kind; never the note text). */
  label: string;
}>) {
  const t = useTranslations('customers.clinical.visibility');
  const me = useMe();
  const id = useId();
  const set = useSetClinicalVisibility(customerId);
  const [problem, setProblem] = useState<ClinicalWriteProblem | null>(null);
  const shown = visibility === 'customer';
  if (me.data === undefined || !can(me.data, 'customer.clinical.note'))
    return <Badge tone={shown ? 'brand' : 'neutral'}>{t(visibility)}</Badge>;
  const press = () => {
    if (set.isPending) return;
    setProblem(null);
    set.mutate(
      { itemKind, itemId, visibility: shown ? 'internal' : 'customer' },
      {
        onSuccess: () => set.reset(),
        // No consent: the record is dropped by useClinicalWrite and the tab says so.
        onError: (error) => setProblem(clinicalWriteProblem(error)),
      },
    );
  };
  return (
    <span className="flex flex-col items-start gap-1">
      <Button
        variant="outline"
        aria-pressed={shown}
        aria-label={t('toggle', { item: label, state: t(visibility) })}
        aria-describedby={problem ? `${id}-error` : undefined}
        disabled={set.isPending}
        onClick={press}
      >
        {t(visibility)}
      </Button>
      {problem ? (
        <span id={`${id}-error`}>
          <Notice tone="danger" live>
            {t(`error.${problem}`)}
          </Notice>
        </span>
      ) : null}
    </span>
  );
}
