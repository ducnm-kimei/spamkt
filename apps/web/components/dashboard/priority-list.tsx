'use client';

import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { PRIORITY_PHONE_MAX, type PriorityRow } from '@/lib/dashboard/model';

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';
const TITLE_ID = 'dashboard-priority-title';

export function PriorityList({ rows }: Readonly<{ rows: readonly PriorityRow[] }>) {
  const t = useTranslations('dashboard');
  if (rows.length === 0) return null;
  return (
    <Card>
      <section aria-labelledby={TITLE_ID} className="flex flex-col gap-4">
        <CardHeader>
          <CardTitle id={TITLE_ID}>{t('priority.title')}</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-col gap-1">
            {rows.map((row, index) => (
              <li
                key={row.key}
                className={index >= PRIORITY_PHONE_MAX ? 'phone:hidden' : undefined}
              >
                <Link
                  href={row.href}
                  className={`flex min-h-11 items-center rounded-control px-2 text-sm font-medium text-brand hover:bg-brand-soft ${FOCUS}`}
                >
                  {t(`priority.rows.${row.key}`, {
                    count: row.capped ? `${row.count}+` : row.count,
                  })}
                </Link>
              </li>
            ))}
          </ul>
        </CardContent>
      </section>
    </Card>
  );
}
