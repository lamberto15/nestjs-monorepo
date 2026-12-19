import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NuqsTestingAdapter } from 'nuqs/adapters/testing';
import { describe, expect, it } from 'vitest';
import { DataTableToolbar } from '@/components/data-table/data-table-toolbar';
import { useDataTable } from '@/hooks/use-data-table';
import { renderComponent } from '@/test/render-component';

type Row = { id: string; title: string };

function Toolbar() {
  const { table } = useDataTable<Row>({
    data: [{ id: '1', title: 'First' }],
    columns: [
      {
        id: 'title',
        accessorKey: 'title',
        meta: { label: 'Title', variant: 'text' },
        enableColumnFilter: true,
      },
    ],
    pageCount: 1,
    debounceMs: 0,
    getRowId: (row) => row.id,
  });
  return <DataTableToolbar table={table} />;
}

describe('DataTableToolbar', () => {
  it('offers Reset once a filter is set, and clears it', async () => {
    const user = userEvent.setup();
    await renderComponent(
      <NuqsTestingAdapter hasMemory>
        <Toolbar />
      </NuqsTestingAdapter>,
    );

    const input = await screen.findByPlaceholderText('Title');
    expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull();

    await user.type(input, 'fir');
    const reset = await screen.findByRole('button', { name: 'Reset filters' });
    expect(reset).toHaveTextContent('Reset');

    await user.click(reset);
    expect(input).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull();
  });
});
