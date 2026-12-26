import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { useQueryState } from 'nuqs';
import { NuqsTestingAdapter } from 'nuqs/adapters/testing';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDataTable } from '@/hooks/use-data-table';
import {
  getColumnFilterParser,
  parseColumnFilter,
} from '@/lib/data-table-parsers';
import { meQuery } from '@/lib/session';
import { signedInUser } from '@/test/server';

type Row = { id: string; title: string };

function renderTable() {
  // Who is signed in: the table's days are of their time zone.
  const queryClient = new QueryClient();
  queryClient.setQueryData(meQuery.queryKey, signedInUser);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <NuqsTestingAdapter hasMemory>{children}</NuqsTestingAdapter>
    </QueryClientProvider>
  );
  const { result } = renderHook(
    () => ({
      // Another part of the page that writes the same URL key, as a link does.
      link: useQueryState('title', getColumnFilterParser('title', 'text'))[1],
      ...useDataTable<Row>({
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
      }),
    }),
    { wrapper },
  );
  return {
    title: () => result.current.table.getColumn('title')!,
    link: (value: string) =>
      result.current.link([parseColumnFilter('title', 'text', value)]),
  };
}

describe('useDataTable filters', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps what was typed while its own write to the URL is on its way', async () => {
    vi.useFakeTimers();
    const { title } = renderTable();

    act(() => title().setFilterValue('f'));
    act(() => {
      // The debounced write sends `f` to the URL, and `i` is typed before
      // the table has rendered that write.
      vi.advanceTimersByTime(0);
      title().setFilterValue('fi');
    });
    expect(title().getFilterValue()).toBe('fi');

    // The URL shows `f` (the table's own write), then `fi`: nothing typed is lost.
    await act(() => vi.runAllTimersAsync());
    expect(title().getFilterValue()).toBe('fi');
  });

  it('lets a link that moves the URL win over a write still waiting', async () => {
    vi.useFakeTimers();
    const { title, link } = renderTable();

    act(() => title().setFilterValue('f'));
    act(() => {
      void link('zz');
    });
    // The write of `f` was meant for the URL before the link: dropped.
    await act(() => vi.runAllTimersAsync());
    expect(title().getFilterValue()).toBe('zz');
  });
});
