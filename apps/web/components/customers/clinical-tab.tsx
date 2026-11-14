'use client';
// S3-18i; US-CUS-09; brainstorm §3.11; invariants 2, 7, 8: the "Hồ sơ da & sức khỏe" tab. Without
// customer.clinical.view nothing is asked (not even /consents); without a consent in force /clinical
// is not asked; the record is read once per opening and dropped from the cache when the tab closes.
import { CLINICAL_ERROR_CODES } from '@spamkt/shared';
import { LockKeyhole } from 'lucide-react';
import { useTranslations } from 'use-intl';
import { ClinicalRecord } from '@/components/customers/clinical-record';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import { can, useMe } from '@/lib/auth/use-me';
import {
  clinicalDay,
  clinicalGate,
  useCustomerClinical,
  useForgetClinical,
} from '@/lib/customers/clinical';
import { useCustomerConsents } from '@/lib/customers/consents';

export function ClinicalTab({ customerId }: Readonly<{ customerId: string }>) {
  const t = useTranslations('customers.clinical');
  const tc = useTranslations('customers');
  const me = useMe();
  const allowed = me.data !== undefined && can(me.data, 'customer.clinical.view');
  const consents = useCustomerConsents(customerId, allowed);
  const gate = clinicalGate(me.data, consents.data);
  // Leaving 'ready' (consent withdrawn, permission gone) drops the record: no stale copy may come back.
  useForgetClinical(customerId, gate === 'ready');
  const record = useCustomerClinical(customerId, gate === 'ready');
  const consentMissing =
    record.error instanceof ApiError && record.error.code === CLINICAL_ERROR_CODES.CONSENT_REQUIRED;
  const outOfScope =
    record.error instanceof ApiError &&
    (record.error.status === 403 || record.error.status === 404);

  const failed = (retry: () => unknown) => (
    <Notice tone="danger" live>
      <p className="font-medium">{t('loadError')}</p>
      <Button variant="outline" className="mt-2" onClick={() => void retry()}>
        {t('retry')}
      </Button>
    </Notice>
  );
  const sentence = (text: string) => <p className="text-sm text-ink-muted">{text}</p>;

  let body;
  if (gate === 'no_permission') body = sentence(t('noPermission'));
  else if (consents.isError) body = failed(consents.refetch);
  else if (gate === 'no_consent' || consentMissing) body = sentence(t('noConsent'));
  else if (outOfScope) body = sentence(tc('profile.notFound'));
  else if (record.isError) body = failed(record.refetch);
  else if (gate === 'loading' || !record.data) {
    body = (
      <div role="status">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-32" />
      </div>
    );
  } else {
    const { consent } = record.data;
    body = (
      <>
        <div>
          <Badge tone="success">
            {t('consentBadge', {
              version: consent.textVersion,
              date: clinicalDay(consent.recordedAt),
            })}
          </Badge>
        </div>
        <ClinicalRecord record={record.data} />
      </>
    );
  }
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <Notice icon={LockKeyhole}>{t('lockNotice')}</Notice>
        {body}
      </CardContent>
    </Card>
  );
}
