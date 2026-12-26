import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NuqsTestingAdapter } from 'nuqs/adapters/testing';
import { describe, expect, it } from 'vitest';
import { DataTableFilterMenu } from '@/components/data-table/data-table-filter-menu';
import { useDataTable } from '@/hooks/use-data-table';
import { renderComponent } from '@/test/render-component';

type Row = { id: string; total: number; tax: number };

/** The filter menu of a page whose totals go from 10 to 500: the list holds others. */
function Filters() {
  const { table } = useDataTable<Row>({
    data: [
      { id: '1', total: 10, tax: 1 },
      { id: '2', total: 500, tax: 60 },
    ],
    columns: (['total', 'tax'] as const).map((id) => ({
      id,
      accessorKey: id,
      meta: { label: id, variant: 'number' },
      enableColumnFilter: true,
    })),
    pageCount: 9,
    debounceMs: 0,
    getRowId: (row) => row.id,
  });
  return <DataTableFilterMenu table={table} />;
}

/** Opens the menu on these filters of the URL; `sent()`: what the URL, so the list, holds now. */
async function openMenu(searchParams: string) {
  let sent = new URLSearchParams(searchParams);
  await renderComponent(
    <NuqsTestingAdapter
      searchParams={searchParams}
      hasMemory
      onUrlUpdate={(event) => {
        sent = event.searchParams;
      }}
    >
      <Filters />
    </NuqsTestingAdapter>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /Filter/ }));
  return { user, sent: () => sent };
}

describe('DataTableFilterMenu', () => {
  it('filters between the numbers it shows, also past those of the page', async () => {
    const { user, sent } = await openMenu('?total=between.20,300');
    const [from, to] = await screen.findAllByRole('spinbutton');
    await user.clear(from!);
    await user.type(from!, '-1000.125');
    await user.clear(to!);
    await user.type(to!, '5000');
    expect(from).toHaveDisplayValue('-1000.125');
    expect(to).toHaveDisplayValue('5000');
    await waitFor(() =>
      expect(sent().get('total')).toBe('between.-1000.125,5000'),
    );
  });

  it("does not show a number for a field it doesn't filter by", async () => {
    const { user, sent } = await openMenu('?total=20');
    expect(
      await screen.findByRole('spinbutton', { name: 'total filter value' }),
    ).toHaveValue(20);
    await user.click(screen.getByRole('button', { name: 'total' }));
    await user.click(await screen.findByRole('option', { name: 'tax' }));
    expect(
      await screen.findByRole('spinbutton', { name: 'tax filter value' }),
    ).toHaveValue(null);
    await waitFor(() => expect(sent().toString()).not.toContain('20'));
  });
});
