'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';

/** Receives only the device-clock deadline; the QR image stays in its query. */
export function QrCountdown({ deadline }: { deadline: number }) {
  const t = useTranslations('channel');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  const [before, after] = t('qr.expiresIn', { seconds: '{seconds}' }).split('{seconds}');
  return (
    <p className="text-center text-sm text-ink-muted" aria-live="off">
      {before}
      <b>{seconds}</b>
      {after}
    </p>
  );
}
