'use client';
// S3-17i; US-INB-11, US-CUS-04; brainstorm §3.9; invariants 2, 7: the customer's tags as badges.
// With the server flag `canEdit` a "Đổi nhãn" dialog lists the catalog as checkboxes, each change
// is one PUT/DELETE (the route checks customer.edit again). Names and colours only.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useCustomerTagDefs, useToggleCustomerTag } from '@/lib/inbox/customer';

export interface TagRef {
  id: string;
  name: string;
  color: string;
}
type Tone = 'brand' | 'success' | 'warning' | 'danger' | 'neutral';
/** The catalog colours mapped onto the badge tones that exist (no raw colour codes). */
const TONE_OF: Record<string, Tone> = {
  rose: 'danger',
  amber: 'warning',
  emerald: 'success',
  sky: 'brand',
  violet: 'brand',
  slate: 'neutral',
  orange: 'warning',
  teal: 'success',
};
export const toneOf = (color: string): Tone => TONE_OF[color] ?? 'neutral';

export function CustomerTagsEditor({
  customerId,
  summaryId,
  tags,
  canEdit,
}: Readonly<{
  customerId: string;
  summaryId: string;
  tags: readonly TagRef[];
  canEdit: boolean;
}>) {
  const t = useTranslations('inbox.customer');
  const [open, setOpen] = useState(false);
  const defs = useCustomerTagDefs(canEdit && open);
  const toggle = useToggleCustomerTag(customerId, summaryId);
  const attached = new Set(tags.map((tag) => tag.id));
  // The catalog (active tags) plus any attached tag it no longer lists, so it can be removed.
  const options: TagRef[] = [
    ...(defs.data ?? []),
    ...tags.filter((tag) => !(defs.data ?? []).some((def) => def.id === tag.id)),
  ];
  return (
    <div className="flex flex-wrap items-center gap-1">
      {tags.map((tag) => (
        <Badge key={tag.id} tone={toneOf(tag.color)}>
          {tag.name}
        </Badge>
      ))}
      {canEdit ? (
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          {t('editTags')}
        </Button>
      ) : null}
      {canEdit ? (
        <Dialog open={open} onOpenChange={setOpen} title={t('editTags')}>
          <ul className="flex flex-col">
            {options.map((tag) => (
              <li key={tag.id}>
                <label className="flex min-h-11 items-center gap-3 text-sm">
                  <input
                    type="checkbox"
                    className="size-5 accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
                    checked={attached.has(tag.id)}
                    disabled={toggle.isPending}
                    onChange={(event) =>
                      toggle.mutate({ tagId: tag.id, attach: event.target.checked })
                    }
                  />
                  {tag.name}
                </label>
              </li>
            ))}
          </ul>
        </Dialog>
      ) : null}
    </div>
  );
}
