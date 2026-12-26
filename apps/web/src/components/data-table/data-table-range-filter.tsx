'use client';

import type { Column, RowData } from '@tanstack/react-table';

import { cn } from 'cn';
import type * as React from 'react';
import { useTranslation } from 'react-i18next';

import type { DataTableFeatures } from '@/lib/data-table-features';
import type { ColumnFilterItem } from '@/lib/data-table-types';

import { Input } from '@nestjs-monorepo/ui/components/input';

function getRangeFilterValues(value: string | string[]): [string, string] {
  if (Array.isArray(value)) return [value[0] ?? '', value[1] ?? ''];
  return [value, ''];
}

/** Number inputs only accept plain numbers, so skip rounding and grouping. */
function getInputValue(value: string) {
  return value === '' || Number.isNaN(Number(value)) ? '' : value;
}

interface DataTableRangeFilterProps<
  TData extends RowData,
> extends React.ComponentProps<'div'> {
  filter: ColumnFilterItem;
  column: Column<DataTableFeatures, TData>;
  inputId: string;
  onFilterUpdate: (
    filterId: string,
    updates: Partial<Omit<ColumnFilterItem, 'filterId'>>,
  ) => void;
}

// Patched in (not in the registry): no bounds from the rows of the page shown.
// A number outside them, which other pages hold, was shown but not sent. The
// texts go through react-i18next (`list.table.*`).
export function DataTableRangeFilter<TData extends RowData>({
  filter,
  column,
  inputId,
  onFilterUpdate,
  className,
  ...props
}: DataTableRangeFilterProps<TData>) {
  const { t } = useTranslation();
  const label = column.columnDef.meta?.label;
  const [from = '', to = ''] = getRangeFilterValues(filter.value).map(
    getInputValue,
  );

  return (
    <div
      data-slot="data-table-range-filter"
      className={cn('flex w-full items-center gap-2', className)}
      {...props}
    >
      <Input
        id={`${inputId}-min`}
        type="number"
        step="any"
        aria-label={t('list.table.minimumAria', { label })}
        placeholder={t('list.table.minimum')}
        data-slot="data-table-range-filter-min"
        className="w-full min-w-24"
        value={from}
        onChange={(event) =>
          onFilterUpdate(filter.filterId, { value: [event.target.value, to] })
        }
      />
      <span className="sr-only">{t('list.table.rangeTo')}</span>
      <Input
        id={`${inputId}-max`}
        type="number"
        step="any"
        aria-label={t('list.table.maximumAria', { label })}
        placeholder={t('list.table.maximum')}
        data-slot="data-table-range-filter-max"
        className="w-full min-w-24"
        value={to}
        onChange={(event) =>
          onFilterUpdate(filter.filterId, { value: [from, event.target.value] })
        }
      />
    </div>
  );
}
