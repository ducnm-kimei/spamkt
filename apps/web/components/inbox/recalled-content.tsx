'use client';
// Each reveal calls the audited route. Original content lives only in this mounted component.
import { recalledContentSchema, type RecalledContent as Content } from '@spamkt/shared';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { unwrap } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { AttachmentView } from './attachment-view';

export function RecalledContent({
  conversationId,
  messageId,
}: Readonly<{ conversationId: string; messageId: string }>) {
  const t = useTranslations('inbox.recalledContent');
  const session = useAuthSession();
  const [content, setContent] = useState<Content | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const reveal = async () => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setFailed(false);
    setContent(null);
    try {
      const result = await unwrap(
        session.api().POST('/conversations/{id}/messages/{messageId}/recalled-content', {
          params: { path: { id: conversationId, messageId } },
          body: {},
          cache: 'no-store',
        }),
      );
      setContent(recalledContentSchema.parse(result));
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setLoading(false);
    }
  };
  return (
    <div className="mt-2 space-y-2">
      <Button
        variant="outline"
        className="min-h-11 min-w-11"
        aria-disabled={loading}
        aria-expanded={content !== null}
        onClick={() => (content ? setContent(null) : void reveal())}
      >
        {content ? t('hide') : t('show')}
      </Button>
      {loading ? <p role="status">{t('loading')}</p> : null}
      {failed ? <p role="alert">{t('error')}</p> : null}
      {content ? (
        <div className="space-y-2 rounded-md border border-line bg-surface p-3">
          <p className="text-xs text-ink-muted">{t('label')}</p>
          {content.text ? <p className="break-words whitespace-pre-wrap">{content.text}</p> : null}
          {content.linkUrl ? (
            <a
              href={content.linkUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="break-all text-brand underline focus-visible:outline-2 focus-visible:outline-brand"
            >
              {content.linkUrl}
            </a>
          ) : null}
          {content.attachments.map((attachment) => (
            <AttachmentView
              key={attachment.id}
              attachment={attachment}
              onReload={() => void reveal()}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
