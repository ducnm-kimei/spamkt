// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { UserRound } from 'lucide-react';
import { afterEach, describe, expect, it } from 'vitest';
import { Avatar, avatarInitials, avatarTone } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';

afterEach(cleanup);

describe('Avatar', () => {
  it.each([
    ['Anh', 'A'],
    ['Ngọc Anh', 'NA'],
    ['Nguyễn Thị Ánh', 'TÁ'],
    ['  Nguyễn   Thị  Ánh  ', 'TÁ'],
    ['ngọc ánh', 'NÁ'],
    ['', ''],
    ['   ', ''],
  ])('takes uppercase initials from the last two words of %j', (name, expected) => {
    expect(avatarInitials(name)).toBe(expected);
  });

  it.each(['Anh', 'Ngọc Anh', 'Nguyễn Thị Ánh', '  Ánh  ', '', '   '])(
    'assigns %j a stable background token',
    (name) => {
      expect(avatarTone(name)).toBe(avatarTone(name));
      expect(['brand-soft', 'lilac', 'peach']).toContain(avatarTone(name));
    },
  );

  it.each([
    ['sm', 'size-[34px]'],
    ['md', 'size-[42px]'],
    ['lg', 'size-[58px]'],
  ] as const)('renders a named %s image without remote content or inline colour', (size, token) => {
    render(<Avatar name="Nguyễn Thị Ánh" size={size} />);
    const avatar = screen.getByRole('img', { name: 'Nguyễn Thị Ánh' });
    expect(avatar.textContent).toBe('TÁ');
    expect(avatar.className.split(' ')).toEqual(
      expect.arrayContaining([
        token,
        'rounded-full',
        'border-surface-raised',
        `bg-${avatarTone('Nguyễn Thị Ánh')}`,
      ]),
    );
    expect(avatar.hasAttribute('style')).toBe(false);
    expect(avatar.querySelector('img')).toBeNull();
  });

  it('hides a decorative avatar from the accessibility tree', () => {
    const { container } = render(<Avatar name="Ngọc Anh" decorative />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('Badge', () => {
  it.each([
    ['brand', 'bg-brand-soft', 'text-brand-deep'],
    ['success', 'bg-success-soft', 'text-success'],
    ['warning', 'bg-warning-soft', 'text-warning'],
    ['danger', 'bg-danger-soft', 'text-danger'],
    ['neutral', 'bg-line', 'text-ink-muted'],
  ] as const)('uses explicit %s tokens', (tone, background, foreground) => {
    render(<Badge tone={tone}>Trạng thái</Badge>);
    expect(screen.getByText('Trạng thái').className.split(' ')).toEqual(
      expect.arrayContaining([background, foreground, 'rounded-badge', 'text-xs', 'font-semibold']),
    );
  });

  it('defaults to neutral independently of its text', () => {
    const { rerender } = render(<Badge>Đã kết nối</Badge>);
    const classes = screen.getByText('Đã kết nối').className;
    expect(classes.split(' ')).toContain('text-ink-muted');
    rerender(<Badge>Chờ quét lại</Badge>);
    expect(screen.getByText('Chờ quét lại').className).toBe(classes);
  });
});

it('replaces initials with a decorative icon while retaining the avatar accessible name', () => {
  render(<Avatar name="Ngọc Anh" icon={UserRound} />);
  const avatar = screen.getByRole('img', { name: 'Ngọc Anh' });
  expect(avatar.textContent).toBe('');
  expect(avatar.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
  expect(screen.queryByText('NA')).toBeNull();
});
