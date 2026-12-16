'use client';
import { useFormatter, useTranslations } from 'use-intl';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { can, useMe } from '@/lib/auth/use-me';
import { usePortalStatus, useRevokePortalSessions } from '@/lib/customers/portal';
import { PortalCodeDialog } from './portal-code-dialog';

export function PortalCard({ customerId }: Readonly<{ customerId: string }>) {
  const t = useTranslations('customerPortalStaff');
  const format = useFormatter();
  const { toast } = useToast();
  const titleId = useId();
  const me = useMe();
  const canInvite = me.data !== undefined && can(me.data, 'customer.portal_invite');
  const status = usePortalStatus(customerId, canInvite);
  const revoke = useRevokePortalSessions(customerId);
  const [codeOpen, setCodeOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  if (
    !canInvite ||
    status.isPending ||
    status.isError ||
    status.data === undefined ||
    status.data.state !== 'available'
  ) {
    return null;
  }
  const data = status.data;
  const statusText =
    data.used && data.lastLoginAt
      ? t('status.usedAt', {
          date: format.dateTime(new Date(data.lastLoginAt), {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
          }),
        })
      : data.used
        ? t('status.used')
        : t('status.unused');

  const confirmRevoke = async () => {
    if (revoke.isPending) return;
    setRevokeError(null);
    try {
      const result = await revoke.mutateAsync();
      setRevokeOpen(false);
      toast({ title: t('revoked', { count: result.revoked }), kind: 'info' });
    } catch {
      setRevokeError(t('errors.generic'));
    }
  };

  return (
    <>
      <section
        aria-labelledby={titleId}
        className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface-raised p-4"
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 id={titleId} className="text-base font-semibold text-ink">
            {t('title')}
          </h2>
          <p className="text-sm text-ink-muted">{statusText}</p>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setCodeOpen(true)}>
            {t('issue')}
          </Button>
          {data.liveSessions > 0 ? (
            <Button variant="outline" onClick={() => setRevokeOpen(true)}>
              {t('revoke')}
            </Button>
          ) : null}
        </div>
      </section>
      <PortalCodeDialog
        customerId={customerId}
        status={data}
        open={codeOpen}
        onClose={() => setCodeOpen(false)}
      />
      <ConfirmDialog
        open={revokeOpen}
        title={t('revokeConfirm.title')}
        body={t('revokeConfirm.body')}
        confirmLabel={t('revokeConfirm.confirm')}
        pending={revoke.isPending}
        error={revokeError}
        onConfirm={() => void confirmRevoke()}
        onClose={() => {
          setRevokeOpen(false);
          setRevokeError(null);
        }}
      />
    </>
  );
}
