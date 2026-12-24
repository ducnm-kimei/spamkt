// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BranchSelector } from '../components/app/branch-selector';
import type { BranchChoice, BranchRef } from '../lib/auth/branch-selection';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

let currentPath = '/';
vi.mock('next/navigation', () => ({ usePathname: () => currentPath }));

const A: BranchRef = { id: 'a', name: 'Cơ sở Q1' };
const B: BranchRef = { id: 'b', name: 'Cơ sở Q7' };
const two = [A, B];
const eight: BranchRef[] = [
  A,
  B,
  { id: 'c', name: 'Đà Nẵng' },
  { id: 'd', name: 'Cơ sở Q2' },
  { id: 'e', name: 'Cơ sở Q3' },
  { id: 'f', name: 'Cơ sở Q4' },
  { id: 'g', name: 'Cơ sở Q5' },
  { id: 'h', name: 'Cơ sở Q6' },
];
const seven = eight.slice(0, 7);
const longName = `CơSở${'X'.repeat(76)}`;

function renderSelector({
  branches = two,
  value = null,
  onChange = vi.fn(),
  className,
  layout,
}: {
  branches?: readonly BranchRef[];
  value?: BranchChoice;
  onChange?: (choice: BranchChoice) => void;
  className?: string;
  layout?: 'popover' | 'inline';
} = {}) {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <BranchSelector
        branches={branches}
        value={value}
        onChange={onChange}
        className={className}
        layout={layout}
      />
    </IntlProvider>,
  );
}

afterEach(() => {
  cleanup();
  currentPath = '/';
});

describe('BranchSelector', () => {
  it('renders nothing without branches', () => {
    const { container } = renderSelector({ branches: [] });
    expect(container.innerHTML).toBe('');
  });

  it('shows the sole branch as text without a control', () => {
    const { container } = renderSelector({ branches: [A], value: A.id });
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.querySelector('[aria-haspopup]')).toBeNull();
    const text = screen.getByText('Cơ sở Q1');
    expect(text.getAttribute('title')).toBe('Cơ sở Q1');
    expect(text.className).toContain('truncate');
  });

  it('opens a listbox from the trigger and picks a branch or all branches', async () => {
    const onChange = vi.fn();
    renderSelector({ branches: two, value: null, onChange });
    const trigger = screen.getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    await userEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const panelId = trigger.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    expect(document.getElementById(panelId!)).toBeTruthy();

    const listbox = screen.getByRole('listbox', { name: 'Cơ sở' });
    const options = within(listbox).getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(options[0]!.textContent).toBe('Tất cả cơ sở');
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
    expect(options[1]!.getAttribute('aria-selected')).toBe('false');

    await userEvent.click(within(listbox).getByRole('option', { name: 'Cơ sở Q7' }));
    expect(onChange).toHaveBeenCalledWith(B.id);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole('option', { name: 'Tất cả cơ sở' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('shows search only with eight or more branches and folds Vietnamese names', async () => {
    const first = renderSelector({ branches: seven });
    await userEvent.click(screen.getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' }));
    expect(screen.queryByRole('searchbox')).toBeNull();
    first.unmount();

    renderSelector({ branches: eight });
    const trigger = screen.getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' });
    await userEvent.click(trigger);
    const search = screen.getByRole('searchbox', { name: 'Tìm cơ sở' });
    const listbox = screen.getByRole('listbox', { name: 'Cơ sở' });
    expect(within(listbox).getAllByRole('option')).toHaveLength(9);

    await userEvent.type(search, 'co so q7');
    expect(
      within(listbox)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Cơ sở Q7']);

    await userEvent.clear(search);
    await userEvent.type(search, 'da nang');
    expect(
      within(listbox)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Đà Nẵng']);

    await userEvent.clear(search);
    await userEvent.type(search, 'khong co');
    expect(within(listbox).queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByRole('status').textContent).toBe('Không có cơ sở khớp');
    expect(screen.queryByRole('option', { name: 'Tất cả cơ sở' })).toBeNull();

    await userEvent.clear(search);
    expect(
      within(listbox)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Tất cả cơ sở', ...eight.map((branch) => branch.name)]);

    await userEvent.type(search, 'co so');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    await userEvent.click(trigger);
    expect((screen.getByRole('searchbox', { name: 'Tìm cơ sở' }) as HTMLInputElement).value).toBe(
      '',
    );
  });

  it('truncates a long branch name with the full name in the title', async () => {
    const long: BranchRef = { id: 'long', name: longName };
    const { container } = renderSelector({ branches: [A, long], value: long.id });
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain('min-w-0');
    await userEvent.click(screen.getByRole('button', { name: `Cơ sở: ${longName}` }));
    const spans = screen.getAllByTitle(longName);
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.className).toContain('truncate');
      expect(span.textContent).toBe(longName);
    }
  });

  it('drives the listbox from the keyboard', async () => {
    const onChange = vi.fn();
    renderSelector({ branches: two, value: null, onChange });
    const trigger = screen.getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' });
    trigger.focus();

    await userEvent.keyboard('{ArrowDown}');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const options = screen.getAllByRole('option');
    expect(document.activeElement).toBe(options[0]);
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
    expect(options[1]!.getAttribute('aria-selected')).toBe('false');

    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(options[1]);
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(options[2]);
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(options[1]);
    await userEvent.keyboard('{End}');
    expect(document.activeElement).toBe(options[2]);
    await userEvent.keyboard('{Home}');
    expect(document.activeElement).toBe(options[0]);

    await userEvent.keyboard('{End}');
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith(B.id);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await userEvent.keyboard('{ArrowDown}');
    expect(screen.getByRole('listbox')).toBeTruthy();
    await userEvent.keyboard('{Tab}');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('moves focus across search and options, keeping Home/End native in search', async () => {
    renderSelector({ branches: eight });
    const trigger = screen.getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' });
    trigger.focus();
    await userEvent.keyboard('{ArrowDown}');
    const search = screen.getByRole('searchbox', { name: 'Tìm cơ sở' });
    expect(document.activeElement).toBe(search);

    // Home/End stay native while the search input has focus (caret jumps, no preventDefault).
    expect(fireEvent.keyDown(search, { key: 'Home' })).toBe(true);
    expect(document.activeElement).toBe(search);
    expect(fireEvent.keyDown(search, { key: 'End' })).toBe(true);
    expect(document.activeElement).toBe(search);

    await userEvent.keyboard('{ArrowDown}');
    const options = screen.getAllByRole('option');
    expect(document.activeElement).toBe(options[0]);
    await userEvent.keyboard('{End}');
    expect(document.activeElement).toBe(options[options.length - 1]);
    await userEvent.keyboard('{Home}');
    expect(document.activeElement).toBe(search);
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(options[0]);
    await userEvent.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(search);
  });

  it('closes when the pathname changes', async () => {
    const view = () => (
      <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
        <BranchSelector branches={two} value={null} onChange={() => {}} />
      </IntlProvider>
    );
    const { rerender } = render(view());
    const trigger = screen.getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' });
    await userEvent.click(trigger);
    expect(screen.getByRole('listbox', { name: 'Cơ sở' })).toBeTruthy();

    currentPath = '/khac';
    rerender(view());

    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes on an outside pointer press but not on a click inside', async () => {
    renderSelector({ branches: two });
    const trigger = screen.getByRole('button', { name: 'Cơ sở: Tất cả cơ sở' });
    await userEvent.click(trigger);
    const listbox = screen.getByRole('listbox', { name: 'Cơ sở' });
    await userEvent.pointer({ target: listbox, keys: '[MouseLeft]' });
    expect(screen.getByRole('listbox')).toBeTruthy();
    await userEvent.pointer({ target: document.body, keys: '[MouseLeft]' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
