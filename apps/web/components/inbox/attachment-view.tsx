'use client';
// One attachment of a message (S2-17c; brainstorm D10; US-INB-03). Only the `url`/`thumbnailUrl`
// the API signed (≤ 5 minutes, never a Zalo CDN link) is used; no URL is ever built here. A file not
// stored yet keeps its box; a failed one, or a signed link that expired (the element's onError),
// offers a reload of the page that holds it. A stored image opens a full-size preview dialog when
// clicked (the bubble keeps a bounded thumbnail).
import type { InboxAttachment } from '@spamkt/shared';
import { useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

const MAX_WIDTH = 240;
const MB = 1024 * 1024;

export function AttachmentView({
  attachment,
  onReload,
  sticker = false,
}: Readonly<{ attachment: InboxAttachment; onReload: () => void; sticker?: boolean }>) {
  const t = useTranslations('inbox.attachment');
  const format = useFormatter();
  const [broken, setBroken] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const { kind, status, url, width, height } = attachment;
  const visual = kind === 'photo' || kind === 'sticker' || kind === 'video';
  const maxWidth = sticker ? 128 : MAX_WIDTH;
  // Keep the box of a picture from its known size so the list does not jump when it arrives.
  const box =
    visual && width && height
      ? {
          width: Math.min(width, maxWidth),
          aspectRatio: `${width} / ${height}`,
        }
      : undefined;
  const reload = () => {
    setBroken(false);
    onReload();
  };
  const onError = () => setBroken(true);

  if (status === 'failed' || broken) {
    return (
      <div className="flex flex-wrap items-center gap-2 py-1 text-sm">
        <span>
          <span aria-hidden="true">⚠ </span>
          {t('failed')}
        </span>
        <Button variant="outline" size="sm" onClick={reload}>
          {t('retry')}
        </Button>
      </div>
    );
  }
  if (status === 'pending' || url === null) {
    return (
      <div
        style={box}
        className="flex min-h-16 max-w-60 items-center justify-center rounded-md border border-line bg-surface text-xs text-ink-muted"
      >
        {t('pending')}
      </div>
    );
  }
  if (kind === 'photo' || kind === 'sticker') {
    const bare = sticker || kind === 'sticker';
    return (
      <>
        <button
          type="button"
          aria-label={t('viewPhoto')}
          onClick={() => setPreviewOpen(true)}
          className={cn(
            'block cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand',
            bare ? 'rounded-none' : 'rounded-md',
          )}
        >
          <img
            loading="lazy"
            alt={t(bare ? 'sticker' : 'photo')}
            src={attachment.thumbnailUrl ?? url}
            width={box?.width}
            style={box}
            onError={onError}
            className={bare ? 'block h-auto max-w-32' : 'block h-auto max-w-60 rounded-md'}
          />
        </button>
        {previewOpen ? (
          <Dialog
            open
            onOpenChange={setPreviewOpen}
            title={t('previewTitle')}
            className="max-w-3xl"
          >
            <img
              src={url}
              alt={t(bare ? 'sticker' : 'photo')}
              onError={() => {
                setPreviewOpen(false);
                setBroken(true);
              }}
              className="mx-auto max-h-[75vh] w-auto max-w-full rounded-md object-contain"
            />
          </Dialog>
        ) : null}
      </>
    );
  }
  if (kind === 'video') {
    return (
      <video
        controls
        preload="none"
        src={url}
        style={box}
        onError={onError}
        className="block max-w-60 rounded-md"
      />
    );
  }
  if (kind === 'voice') {
    return <audio controls preload="none" src={url} onError={onError} className="max-w-60" />;
  }
  const bytes = attachment.sizeBytes;
  const size =
    bytes === null
      ? null
      : bytes >= MB
        ? t('mb', { size: format.number(bytes / MB, { maximumFractionDigits: 1 }) })
        : t('kb', { size: format.number(bytes / 1024, { maximumFractionDigits: 1 }) });
  return (
    <a
      href={url}
      download
      // The signed link is on the storage origin, where `download` is ignored: a new tab, so the
      // conversation stays open.
      target="_blank"
      rel="noopener noreferrer"
      className="flex max-w-60 items-center gap-2 rounded-md border border-line bg-surface px-3 py-2 text-sm text-ink underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <span className="min-w-0 flex-1 truncate">{attachment.fileName ?? t('file')}</span>
      {size ? <span className="shrink-0 text-xs text-ink-muted">{size}</span> : null}
    </a>
  );
}
