'use client';

import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { Me } from '@/lib/auth/use-me';
import { reportAllowed, type Campaign } from '@/lib/campaign/model';
import { useCampaignReport } from '@/lib/campaign/queries';
import { reportable } from '@/lib/campaign/report';
import { EndLine, FlowDiagram, TriggerLine } from './campaign-card';

export function CampaignFlow({ campaign, me }: Readonly<{ campaign: Campaign; me: Me }>) {
  const t = useTranslations('campaign');
  const id = useId();
  const allowed = reportAllowed(me, campaign.branchId) && reportable(campaign.status);
  const report = useCampaignReport(campaign.id, { from: '', to: '' }, allowed);
  if (campaign.kind === 'broadcast') return null;
  return (
    <section aria-labelledby={id}>
      <Card>
        <CardHeader>
          <CardTitle id={id}>{t('flow.diagram')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <TriggerLine trigger={campaign.trigger} />
          <EndLine endsAt={campaign.endsAt} />
          <FlowDiagram
            steps={campaign.steps}
            report={allowed && !report.isError ? report.data : undefined}
            customers
          />
        </CardContent>
      </Card>
    </section>
  );
}
