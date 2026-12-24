// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

  describe('with a signed image src', () => {
    const url = 'https://files.example/a.jpg?sig=1';
    const name = 'Nguyễn Thị Ánh';

    it.each([undefined, null, '', '   '])('renders initials without an img for src %j', (src) => {
      render(<Avatar name={name} src={src} />);
      const avatar = screen.getByRole('img', { name });
      expect(avatar.querySelector('img')).toBeNull();
      expect(avatar.textContent).toBe('TÁ');
    });

    it.each([
      ['sm', 'size-[34px]'],
      ['md', 'size-[42px]'],
      ['lg', 'size-[58px]'],
    ] as const)('renders the image inside the %s span', (size, token) => {
      render(<Avatar name={name} size={size} src={url} />);
      const avatar = screen.getByRole('img', { name });
      const img = avatar.querySelector('img')!;
      expect(img.getAttribute('src')).toBe(url);
      expect(img.getAttribute('loading')).toBe('lazy');
      expect(img.getAttribute('decoding')).toBe('async');
      expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
      expect(img.getAttribute('draggable')).toBe('false');
      expect(img.getAttribute('alt')).toBe('');
      expect(img.className.split(' ')).toEqual(
        expect.arrayContaining(['size-full', 'object-cover']),
      );
      expect(avatar.className.split(' ')).toEqual(
        expect.arrayContaining([token, 'rounded-full', 'border-surface-raised', 'overflow-hidden']),
      );
      expect(avatar.textContent).toBe('');
    });

    it('trims the src', () => {
      const { container } = render(<Avatar name={name} src={`  ${url}  `} />);
      expect(container.querySelector('img')?.getAttribute('src')).toBe(url);
    });

    it('exposes only the span as an image to assistive tech', () => {
      render(<Avatar name={name} src={url} />);
      expect(screen.getAllByRole('img')).toHaveLength(1);
      expect(screen.getByRole('img').getAttribute('aria-label')).toBe(name);
    });

    it('hides a decorative avatar with src', () => {
      const { container } = render(<Avatar name={name} src={url} decorative />);
      expect(screen.queryByRole('img')).toBeNull();
      expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    });

    it('falls back to initials when the image fails to load', () => {
      const { container } = render(<Avatar name={name} src={url} />);
      fireEvent.error(container.querySelector('img')!);
      expect(container.querySelector('img')).toBeNull();
      expect(container.firstElementChild?.textContent).toBe('TÁ');
    });

    it('falls back to the icon when the image fails to load', () => {
      const { container } = render(<Avatar name="" icon={UserRound} src={url} />);
      expect(container.querySelector('img')).toBeTruthy();
      fireEvent.error(container.querySelector('img')!);
      expect(container.querySelector('img')).toBeNull();
      expect(container.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    });

    it('retries with a new src after an error', () => {
      const { container, rerender } = render(<Avatar name={name} src={url} />);
      fireEvent.error(container.querySelector('img')!);
      rerender(<Avatar name={name} src="https://files.example/b.jpg?sig=2" />);
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        'https://files.example/b.jpg?sig=2',
      );
    });

    it('stays on the fallback for the same failed src', () => {
      const { container, rerender } = render(<Avatar name={name} src={url} />);
      fireEvent.error(container.querySelector('img')!);
      rerender(<Avatar name={name} src={url} />);
      expect(container.querySelector('img')).toBeNull();
    });

    it('keeps the failed state keyed on the url across a null src', () => {
      const { container, rerender } = render(<Avatar name={name} src={url} />);
      fireEvent.error(container.querySelector('img')!);
      rerender(<Avatar name={name} src={null} />);
      rerender(<Avatar name={name} src={url} />);
      expect(container.querySelector('img')).toBeNull();
    });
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
