// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { TabLinks, Tabs } from '@/components/ui/tabs';

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
afterEach(() => {
  cleanup();
  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
  } else {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  }
});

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

it('keeps tabs on one line and scrolls horizontally instead of squeezing them', () => {
  render(<StatefulTabs />);
  const list = screen.getByRole('tablist', { name: 'Nhóm hội thoại' });
  expect(list.className.split(' ')).toContain('overflow-x-auto');
  for (const tab of screen.getAllByRole('tab')) {
    const classes = tab.className.split(' ');
    expect(classes).toContain('shrink-0');
    expect(classes).toContain('whitespace-nowrap');
  }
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

it('scrolls the current route link into view when the value changes', () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  const items = [
    { href: '/cai-dat', label: 'Thông tin spa' },
    { href: '/cai-dat/kenh-zalo', label: 'Kết nối Zalo' },
  ];
  const { rerender } = render(<TabLinks label="Cài đặt" items={items} value="/cai-dat" />);
  expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', inline: 'nearest' });
  expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByRole('link', { name: 'Thông tin spa' }));
  expect(screen.getByRole('link', { name: 'Thông tin spa' }).getAttribute('aria-current')).toBe(
    'page',
  );

  rerender(<TabLinks label="Cài đặt" items={items} value="/cai-dat/kenh-zalo" />);
  expect(scrollIntoView).toHaveBeenCalledTimes(2);
  expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest', inline: 'nearest' });
  expect(scrollIntoView.mock.contexts[1]).toBe(screen.getByRole('link', { name: 'Kết nối Zalo' }));
  expect(screen.getByRole('link', { name: 'Kết nối Zalo' }).getAttribute('aria-current')).toBe(
    'page',
  );
});

it('does not scroll when no route link matches the value', () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  render(
    <TabLinks
      label="Cài đặt"
      items={[
        { href: '/cai-dat', label: 'Thông tin spa' },
        { href: '/cai-dat/kenh-zalo', label: 'Kết nối Zalo' },
      ]}
      value="/khong-khop"
    />,
  );
  expect(screen.getAllByRole('link').every((link) => !link.hasAttribute('aria-current'))).toBe(
    true,
  );
  expect(scrollIntoView).not.toHaveBeenCalled();
});
