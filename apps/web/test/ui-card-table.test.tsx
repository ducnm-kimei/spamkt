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
