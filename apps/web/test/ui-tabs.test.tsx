// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it } from 'vitest';
import { TabLinks, Tabs } from '@/components/ui/tabs';

afterEach(cleanup);

const items = [
  { value: 'all', label: 'Tất cả', panelId: 'panel-all' },
  { value: 'mine', label: 'Của tôi', panelId: 'panel-mine' },
  { value: 'queue', label: 'Chưa phân công', panelId: 'panel-queue' },
];

function StatefulTabs() {
  const [value, setValue] = useState('all');
  return (
    <>
      <Tabs label="Nhóm hội thoại" items={items} value={value} onChange={setValue} />
      {items.map((item) => (
        <section key={item.value} id={item.panelId} hidden={value !== item.value}>
          {item.label}
        </section>
      ))}
    </>
  );
}

it('moves selection and focus with arrows, Home and End, with one tab stop', async () => {
  const user = userEvent.setup();
  render(<StatefulTabs />);
  expect(screen.getByRole('tablist', { name: 'Nhóm hội thoại' })).toBeTruthy();
  const tabs = screen.getAllByRole('tab');
  await user.tab();
  const selected = (index: number) => {
    tabs.forEach((tab, position) => {
      expect(tab.getAttribute('aria-selected')).toBe(String(position === index));
      expect(tab.tabIndex).toBe(position === index ? 0 : -1);
      expect(tab.getAttribute('aria-controls')).toBe(items[position]?.panelId);
      expect(tab.className.split(' ')).toContain('h-11');
    });
    expect(document.activeElement).toBe(tabs[index]);
  };
  selected(0);
  for (const [key, index] of [
    ['{ArrowRight}', 1],
    ['{End}', 2],
    ['{ArrowRight}', 0],
    ['{ArrowLeft}', 2],
    ['{Home}', 0],
  ] as const) {
    await user.keyboard(key);
    selected(index);
  }
  await user.click(tabs[1]!);
  selected(1);
});

it('uses navigation links and aria-current for route tabs', () => {
  render(
    <TabLinks
      label="Cài đặt"
      items={[
        { href: '/cai-dat', label: 'Thông tin spa' },
        { href: '/cai-dat/kenh-zalo', label: 'Kết nối Zalo' },
      ]}
      value="/cai-dat/kenh-zalo"
    />,
  );
  expect(screen.getByRole('navigation', { name: 'Cài đặt' })).toBeTruthy();
  expect(screen.queryByRole('tab')).toBeNull();
  const links = screen.getAllByRole('link');
  expect(links[0]?.hasAttribute('aria-current')).toBe(false);
  expect(links[1]?.getAttribute('aria-current')).toBe('page');
  expect(links[1]?.getAttribute('href')).toBe('/cai-dat/kenh-zalo');
});
