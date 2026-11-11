'use client';
// S3-17g (US-INB-13; brainstorm §3.7; invariants 2, 6, 7): the "Tin mẫu" picker. It lists what
// GET /conversations/{id}/quick-replies returned (rendered and masked by the server) and hands the
// chosen text to the composer, which only inserts it; this component never sends and never fills a
// variable. A text with `{gio_hen}` left empty asks first; a `tooLong` one is locked.
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog } from '@/components/ui/dialog';
import { SearchBox } from '@/components/ui/search-box';
import { Skeleton } from '@/components/ui/skeleton';
import {
  filterQuickReplies,
  groupQuickReplies,
  useConversationQuickReplies,
} from '@/lib/inbox/quick-replies';

export function QuickReplyPicker({
  open,
  onClose,
  conversationId,
  branchName,
  onPick,
}: Readonly<{
  open: boolean;
  onClose: () => void;
  conversationId: string;
  branchName: string;
  /** Receives the text to insert; the composer never sends it by itself. */
  onPick: (text: string) => void;
}>) {
  const t = useTranslations('inbox.quickReplies');
  const list = useConversationQuickReplies(conversationId, open);
  const [query, setQuery] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  useEffect(() => {
    if (!open) {
      setQuery('');
      setAsking(null);
    }
  }, [open]);

  const choose = (text: string) => {
    setAsking(null);
    onPick(text);
    onClose();
  };
  const groups = groupQuickReplies(filterQuickReplies(list.data?.items ?? [], query), branchName);

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && onClose()} title={t('title')}>
        {open ? (
          <div className="flex flex-col gap-3">
            <SearchBox
              label={t('search')}
              placeholder={t('search')}
              value={query}
              onChange={setQuery}
            />
            {list.isPending ? (
              <div aria-busy="true" className="flex flex-col gap-2">
                <Skeleton className="h-11" />
                <Skeleton className="h-11" />
                <Skeleton className="h-11" />
              </div>
            ) : list.isError ? (
              <div role="alert" className="flex items-center gap-2 text-sm text-ink">
                <span>{t('loadError')}</span>
                <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                  {t('retry')}
                </Button>
              </div>
            ) : (list.data?.items.length ?? 0) === 0 ? (
              <p className="text-sm text-ink-muted">{t('empty')}</p>
            ) : (
              <div className="flex max-h-[50dvh] flex-col gap-3 overflow-y-auto">
                {groups.map((group) => (
                  <section key={group.branchName ?? 'all'} className="flex flex-col gap-1">
                    <h3 className="text-xs font-semibold text-ink-muted">
                      {group.branchName ?? t('wholeSpa')}
                    </h3>
                    <ul className="flex flex-col gap-1">
                      {group.items.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            disabled={item.tooLong}
                            onClick={() =>
                              item.missing.includes('gio_hen')
                                ? setAsking(item.text)
                                : choose(item.text)
                            }
                            className="flex min-h-11 w-full flex-col items-start gap-0.5 rounded-control border border-line bg-surface px-3 py-2 text-left text-sm text-ink hover:bg-brand-soft focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <span className="font-semibold">{item.title}</span>
                            {item.tooLong ? (
                              <span className="text-xs text-ink-muted">{t('tooLong')}</span>
                            ) : (
                              <span className="line-clamp-2 text-xs whitespace-pre-line text-ink-muted">
                                {item.text}
                              </span>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </Dialog>
      <ConfirmDialog
        open={asking !== null}
        title={t('missingAppointment')}
        body=""
        confirmLabel={t('insertAnyway')}
        onConfirm={() => asking !== null && choose(asking)}
        onClose={() => setAsking(null)}
      />
    </>
  );
}
