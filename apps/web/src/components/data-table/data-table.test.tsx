import { fireEvent, screen } from '@testing-library/react';
import { NuqsTestingAdapter } from 'nuqs/adapters/testing';
import { useMemo, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { useDataTable } from '@/hooks/use-data-table';
import { renderComponent } from '@/test/render-component';
import { DataTable } from './data-table';

type Row = { id: string; unitId: string };
const data: Row[] = [
  { id: '1', unitId: 'u1' },
  { id: '2', unitId: 'u2' },
];

/** Names looked up in a second query, which the columns close over. */
function Rows({
  mode,
  inline,
}: {
  mode: 'server' | 'client';
  inline?: boolean;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  const [rows, setRows] = useState(data);
  const columns = useMemo(
    () => [
      {
        id: 'cell',
        accessorKey: 'unitId' as const,
        header: 'Cell',
        cell: ({ row }: { row: { original: Row } }) =>
          `cell ${names[row.original.unitId] ?? row.original.unitId}`,
      },
      {
        id: 'accessor',
        accessorFn: (row: Row) => `value ${names[row.unitId] ?? row.unitId}`,
        header: 'Accessor',
      },
    ],
    [names],
  );
  const { table } = useDataTable<Row>({
    data: rows,
    // New ones on every render, as a page that forgot its useMemo.
    columns: inline ? [...columns] : columns,
    getRowId: (row) => row.id,
    ...(mode === 'server'
      ? { mode, pageCount: 1 }
      : { mode, initialState: { pagination: { pageIndex: 0, pageSize: 1 } } }),
  });
  return (
    <DataTable table={table} aria-label="Rows">
      <button onClick={() => setNames({ u1: 'North', u2: 'South' })}>
        Names arrive
      </button>
      <button onClick={() => setRows([...data])}>Rows arrive</button>
    </DataTable>
  );
}

const show = (mode: 'server' | 'client', inline?: boolean) =>
  renderComponent(
    <NuqsTestingAdapter hasMemory>
      <Rows mode={mode} inline={inline} />
    </NuqsTestingAdapter>,
  );

describe('DataTable', () => {
  it('draws its rows again when only the columns change', async () => {
    await show('server');
    expect(await screen.findByText('cell u1')).toBeVisible();
    expect(screen.getByText('value u1')).toBeVisible();
    fireEvent.click(screen.getByText('Names arrive'));
    expect(screen.getByText('cell North')).toBeVisible();
    expect(screen.getByText('value North')).toBeVisible();
  });

  it.each([
    ['kept', false],
    ['new on every render', true],
  ])(
    'stays on its page when it pages its own rows, its columns %s',
    async (_name, inline) => {
      await show('client', inline);
      expect(await screen.findByText('cell u1')).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));
      expect(await screen.findByText('cell u2')).toBeVisible();
      fireEvent.click(screen.getByText('Names arrive'));
      expect(await screen.findByText('cell South')).toBeVisible();
      expect(screen.getByText('value South')).toBeVisible();
      // The reset, were there one, comes after the render.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByText('cell South')).toBeVisible();
    },
  );

  it('goes back to its first page when its rows change', async () => {
    await show('client');
    expect(await screen.findByText('cell u1')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));
    expect(await screen.findByText('cell u2')).toBeVisible();
    fireEvent.click(screen.getByText('Rows arrive'));
    expect(await screen.findByText('cell u1')).toBeVisible();
  });

  it('gives the whole of a text it cuts, and only then', async () => {
    await show('server');
    const cell = (await screen.findByText('cell u1')).closest('td')!;
    // jsdom lays nothing out: the widths are said here.
    const widths = { scrollWidth: 80, clientWidth: 80 };
    for (const name of ['scrollWidth', 'clientWidth'] as const) {
      Object.defineProperty(cell, name, { get: () => widths[name] });
    }
    Object.defineProperty(cell, 'innerText', { get: () => cell.textContent });
    fireEvent.pointerEnter(cell);
    expect(cell.title).toBe('');
    widths.scrollWidth = 200;
    fireEvent.pointerEnter(cell);
    expect(cell).toHaveAttribute('title', 'cell u1');
  });
});
