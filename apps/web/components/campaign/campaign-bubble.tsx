// The Zalo-bubble preview of a campaign message: its image (US-CMP-26) above the plain text.
import { useTranslations } from 'use-intl';
import { cn } from '@/lib/utils';

export function CampaignBubble({
  text,
  imageUrl,
  className,
}: Readonly<{ text: string | null; imageUrl: string | null; className: string }>) {
  const t = useTranslations('campaign');
  return (
    <div className={cn('flex max-w-sm flex-col gap-2 self-start rounded-2xl px-4 py-3', className)}>
      {imageUrl === null ? null : (
        <img src={imageUrl} alt={t('image.alt')} className="max-h-64 w-fit rounded-lg" />
      )}
      <p className="whitespace-pre-wrap break-words text-sm">{text}</p>
    </div>
  );
}
