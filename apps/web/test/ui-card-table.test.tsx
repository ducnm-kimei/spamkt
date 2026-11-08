// @vitest-environment jsdom
// S1-17c2: Card and Table primitives (components/ui).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

afterEach(cleanup);

describe('Card', () => {
  it('uses demo rounding, shadow and responsive padding', () => {
    const { container } = render(
      <Card>
        <CardHeader />
        <CardContent />
        <CardFooter />
      </Card>,
    );
    expect(container.querySelector('[data-slot="card"]')?.className.split(' ')).toEqual(
      expect.arrayContaining(['rounded-card', 'shadow-card', 'py-5', 'phone:py-[18px]']),
    );
    for (const slot of ['card-header', 'card-content', 'card-footer']) {
      expect(container.querySelector(`[data-slot="${slot}"]`)?.className.split(' ')).toEqual(
        expect.arrayContaining(['px-[22px]', 'phone:px-[18px]']),
      );
    }
  });

  it('renders its parts and a heading of the requested level', () => {
    render(
      <Card>
        <CardHeader>
          <CardTitle as="h3">Thiết bị</CardTitle>
          <CardDescription>Mô tả</CardDescription>
        </CardHeader>
        <CardContent>Nội dung</CardContent>
        <CardFooter>Chân</CardFooter>
      </Card>,
    );
    expect(screen.getByRole('heading', { level: 3, name: 'Thiết bị' })).toBeTruthy();
    expect(screen.getByText('Mô tả').tagName).toBe('P');
    expect(screen.getByText('Nội dung')).toBeTruthy();
    expect(screen.getByText('Chân')).toBeTruthy();
  });

  it('defaults the title to h2 and lets a caller class replace a default', () => {
    render(
      <Card className="py-2">
        <CardTitle>Tiêu đề</CardTitle>
      </Card>,
    );
    expect(screen.getByRole('heading', { level: 2 })).toBeTruthy();
    const card = document.querySelector('[data-slot="card"]');
    expect(card?.className).toContain('py-2');
    expect(card?.className).not.toContain('py-5');
  });
});

describe('Table', () => {
  const sample = (props: Parameters<typeof Table>[0]) => (
    <Table {...props}>
      <TableCaption>Chú thích</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>Thiết bị</TableHead>
          <TableHead>Lần cuối</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableHead scope="row">iPhone</TableHead>
          <TableCell>Hôm nay</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );

  it('preserves the default native structure without explicit roles or labels', () => {
    const { container } = render(sample({}));
    const table = container.querySelector('table')!;
    expect([...table.querySelectorAll('*')].map((element) => element.tagName)).toEqual([
      'CAPTION',
      'THEAD',
      'TR',
      'TH',
      'TH',
      'TBODY',
      'TR',
      'TH',
      'TD',
    ]);
    expect(table.hasAttribute('role')).toBe(false);
    expect(table.querySelector('[role], [data-label]')).toBeNull();
  });

  it('keeps explicit table semantics and cell labels when stacked on phones', () => {
    render(
      <Table stackOnPhone aria-label="Thiết bị">
        <TableHeader>
          <TableRow>
            <TableHead>Tên</TableHead>
            <TableHead>Lần cuối</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableHead scope="row">iPhone</TableHead>
            <TableCell label="Lần cuối">Hôm nay</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(screen.getByRole('table', { name: 'Thiết bị' }).getAttribute('role')).toBe('table');
    for (const [role, count] of [
      ['rowgroup', 2],
      ['row', 2],
      ['columnheader', 2],
      ['cell', 1],
      ['rowheader', 1],
    ] as const) {
      const elements = screen.getAllByRole(role);
      expect(elements).toHaveLength(count);
      for (const element of elements) expect(element.getAttribute('role')).toBe(role);
    }
    expect(screen.getByRole('cell').getAttribute('data-label')).toBe('Lần cuối');
    expect(screen.getByRole('cell').className).toContain('before:content-[attr(data-label)]');
    expect(screen.getAllByRole('rowgroup')[0]!.className).toContain('phone:sr-only');
  });

  it('exposes column and row headers with the right scope', () => {
    render(sample({}));
    expect(screen.getByRole('columnheader', { name: 'Thiết bị' }).getAttribute('scope')).toBe(
      'col',
    );
    expect(screen.getByRole('rowheader', { name: 'iPhone' }).getAttribute('scope')).toBe('row');
    expect(screen.getByRole('table', { name: 'Chú thích' })).toBeTruthy();
  });

  it('makes a named table a focusable scroll region, an unnamed one a plain wrapper', () => {
    const { unmount } = render(sample({ 'aria-label': 'Danh sách thiết bị' }));
    const region = screen.getByRole('region', { name: 'Danh sách thiết bị' });
    expect(region.getAttribute('tabindex')).toBe('0');
    unmount();
    render(sample({}));
    expect(screen.queryByRole('region')).toBeNull();
  });
});
