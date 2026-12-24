'use client';
// S30-03c: the button only. The parent that stays mounted owns <WalkInDialog>: an unmounted dialog
// loses the key it needs to resend an uncertain write.
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { walkInBranches } from '@/lib/appointments/walk-in';
import type { Me } from '@/lib/auth/use-me';

export function WalkInButton({ me, onOpen }: Readonly<{ me: Me | undefined; onOpen: () => void }>) {
  const t = useTranslations('appointments.walkIn');
  if (!me || walkInBranches(me).length === 0) return null;
  return (
    <Button variant="outline" onClick={onOpen}>
      {t('title')}
    </Button>
  );
}
