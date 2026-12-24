'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { MaskedCode, PortalCodeReveal } from '@/components/customers/portal-code-reveal';
import { PortalPhoneForm } from '@/components/customers/portal-phone-form';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { can, useMe } from '@/lib/auth/use-me';
import {
  PORTAL_STAFF_KEYS,
  issueConversationPortalCode,
  portalErrorKeyOf,
  usePortalStatus,
  type ConversationPortalCodeBody,
  type ConversationPortalCodeResult,
  type PortalErrorKey,
} from '@/lib/customers/portal';
import { refreshNewestMessages } from '@/lib/inbox/queries';

// Sends the one-time app code to the customer over Zalo. Staff without `customer.portal_code_view`
// never see the code; the server delivers it. The code itself is only ever shown by PortalCodeReveal.
export function PortalCodeSendButton({
  conversationId,
  customerId,
  customerName,
  canSend,
}: Readonly<{
  conversationId: string;
  customerId: string;
  customerName: string;
  canSend: boolean;
}>) {
  const t = useTranslations('customerPortalStaff');
  const tc = useTranslations('common');
  const format = useFormatter();
  const me = useMe();
  const session = useAuthSession();
  const client = useQueryClient();
  const selectId = useId();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ConversationPortalCodeResult | null>(null);
  const [error, setError] = useState<{ key: PortalErrorKey; seconds: number | null } | null>(null);
  const epoch = useRef(0);
  const sending = useRef(false);

  const eligible =
    canSend &&
    me.data !== undefined &&
    can(me.data, 'chat.send') &&
    can(me.data, 'customer.portal_invite');
  const status = usePortalStatus(customerId, eligible);

  useEffect(() => {
    if (open) return;
    epoch.current += 1;
    sending.current = false;
    setSelected('');
    setBusy(false);
    setResult(null);
    setError(null);
  }, [open]);

  if (!eligible || !me.data || status.data?.state !== 'available') return null;
  const data = status.data;
  const phones = data.phones;
  const purpose: 'register' | 'reset' = data.hasAccount ? 'reset' : 'register';
  const phoneIdentityId = phones.length > 1 ? selected || phones[0]?.identityId : undefined;

  const send = async () => {
    if (sending.current || phones.length === 0) return;
    sending.current = true;
    const mine = epoch.current;
    setBusy(true);
    setError(null);
    try {
      const body: ConversationPortalCodeBody = {
        purpose,
        confirmedCustomerId: customerId,
        ...(phoneIdentityId !== undefined ? { phoneIdentityId } : {}),
      };
      const next = await issueConversationPortalCode(session.api(), conversationId, body);
      refreshNewestMessages(client, session.api(), conversationId).catch(() => undefined);
      if (mine !== epoch.current) return;
      setResult(next);
    } catch (failure) {
      if (mine !== epoch.current) return;
      const key = portalErrorKeyOf(failure);
      setError({
        key,
        seconds: failure instanceof ApiError ? failure.retryAfterSeconds : null,
      });
      if (key === 'unavailable' || key === 'noPhone' || key === 'phoneRequired') {
        void client.invalidateQueries({ queryKey: PORTAL_STAFF_KEYS.status(customerId) });
      }
    } finally {
      if (mine === epoch.current) {
        sending.current = false;
        setBusy(false);
      }
    }
  };

  const errorText =
    error && !(phones.length > 0 && error.key === 'noPhone')
      ? error.key === 'limited' && error.seconds !== null
        ? t('errors.limitedAfter', { seconds: error.seconds })
        : t(`errors.${error.key}`)
      : null;
  const expiresAt = result
    ? format.dateTime(new Date(result.expiresAt), { timeStyle: 'short' })
    : '';

  let body;
  let footer;
  if (result !== null) {
    body = (
      <div className="flex flex-col gap-3">
        {result.delivery === 'sent' ? (
          <Notice tone="success" live>
            {t('send.sent')}
          </Notice>
        ) : result.delivery === 'not_sent' ? (
          <Notice tone="danger" live>
            {t('send.notSent')}
          </Notice>
        ) : (
          <Notice tone="warning" live>
            {t('send.unknown')}
          </Notice>
        )}
        {result.delivery !== 'not_sent' ? (
          <>
            <p className="font-mono text-3xl tracking-widest text-ink">
              <MaskedCode masked={result.masked} />
            </p>
            <p className="text-sm text-ink-muted">{t('send.expires', { time: expiresAt })}</p>
            <PortalCodeReveal customerId={customerId} codeId={result.codeId} active={open} />
          </>
        ) : null}
        {errorText ? <FormError id="portal-send-error">{errorText}</FormError> : null}
      </div>
    );
    footer =
      result.delivery === 'not_sent' ? (
        <Button
          aria-disabled={busy}
          onClick={() => {
            setResult(null);
            void send();
          }}
        >
          {t('send.retry')}
        </Button>
      ) : (
        <Button variant="outline" onClick={() => setOpen(false)}>
          {tc('close')}
        </Button>
      );
  } else if (phones.length === 0) {
    body = open ? (
      <PortalPhoneForm
        customerId={customerId}
        canEdit={can(me.data, 'customer.edit')}
        onSaved={() => setError(null)}
      />
    ) : null;
    footer = (
      <Button variant="outline" onClick={() => setOpen(false)}>
        {tc('cancel')}
      </Button>
    );
  } else {
    body = (
      <div className="flex flex-col gap-3">
        {phones.length === 1 ? (
          <p className="text-sm text-ink-muted">{phones[0]?.masked}</p>
        ) : (
          <select
            aria-label={t('dialog.phone')}
            id={selectId}
            value={selected || phones[0]?.identityId || ''}
            onChange={(event) => setSelected(event.target.value)}
            className="h-11 rounded-control border border-line bg-surface-raised px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          >
            {phones.map((phone) => (
              <option key={phone.identityId} value={phone.identityId}>
                {phone.masked}
              </option>
            ))}
          </select>
        )}
        {errorText ? <FormError id="portal-send-error">{errorText}</FormError> : null}
      </div>
    );
    footer = (
      <>
        <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
          {tc('cancel')}
        </Button>
        <Button aria-disabled={busy} onClick={() => void send()}>
          {t('send.confirm')}
        </Button>
      </>
    );
  }

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        {t('send.button')}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !busy) setOpen(false);
        }}
        title={t('send.title')}
        description={t('send.body', { name: customerName })}
        dismissOnBackdrop={false}
        dismissible={!busy}
        footer={footer}
      >
        {body}
      </Dialog>
    </>
  );
}
