import type { ReactNode } from 'react';
import { PageHeading } from '@/components/ui/page-heading';
import { TabLinks } from '@/components/ui/tabs';

export function TabbedFrame({
  eyebrow,
  title,
  description,
  actions,
  tabsLabel,
  tabs,
  current,
  children,
}: Readonly<{
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
  tabsLabel: string;
  tabs: readonly { href: string; label: string }[];
  current: string;
  children: ReactNode;
}>) {
  return (
    <main className="flex flex-col gap-6">
      <PageHeading eyebrow={eyebrow} title={title} description={description} actions={actions} />
      <div className="-mx-1 overflow-x-auto px-1">
        <TabLinks label={tabsLabel} items={tabs} value={current} />
      </div>
      {children}
    </main>
  );
}
