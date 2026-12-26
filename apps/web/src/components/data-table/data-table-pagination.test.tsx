import { screen } from '@testing-library/react';
import { NuqsTestingAdapter } from 'nuqs/adapters/testing';
import { describe, expect, it } from 'vitest';
import { useDataTable } from '@/hooks/use-data-table';
import { renderComponent } from '@/test/render-component';
import { DataTable } from './data-table';
import { getDataTableSelectColumn } from './data-table-select-column';

type Row = { id: string; title: string };

function Rows(props: { checkboxes?: boolean; enableRowSelection?: boolean }) {
  const { table } = useDataTable<Row>({
    data: [{ id: '1', title: 'First' }],
    columns: [
      ...(props.checkboxes ? [getDataTableSelectColumn<Row>()] : []),
      { id: 'title', accessorKey: 'title', header: 'Title' },
    ],
    pageCount: 1,
    getRowId: (row) => row.id,
    ...(props.enableRowSelection === false && { enableRowSelection: false }),
  });
  return <DataTable table={table} aria-label="Rows" />;
}

const List = (props: Parameters<typeof Rows>[0]) => (
  <NuqsTestingAdapter>
    <Rows {...props} />
  </NuqsTestingAdapter>
);

describe('the count of selected rows', () => {
  it('shows under a table whose rows can be selected', async () => {
    await renderComponent(<List checkboxes />);
    expect(await screen.findByText('0 rows selected.')).toBeVisible();
  });

  it('is left out where no row can be: no checkboxes, or selection off', async () => {
    const view = await renderComponent(<List />);
    expect(await screen.findByText('First')).toBeVisible();
    expect(screen.queryByText(/selected\./)).toBeNull();
    view.unmount();
    await renderComponent(<List checkboxes enableRowSelection={false} />);
    expect(await screen.findByText('First')).toBeVisible();
    expect(screen.queryByText(/selected\./)).toBeNull();
  });
});
