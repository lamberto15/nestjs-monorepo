import type {
  Column,
  ColumnFilter,
  RowData,
  SortingState,
  Table,
} from '@tanstack/react-table';
import type { TFunction } from 'i18next';

import type { DataTableFeatures } from '@/lib/data-table-features';
import type {
  ColumnFilterItem,
  FilterOperator,
  FilterOperatorOption,
  FilterVariant,
} from '@/lib/data-table-types';

import { formatDate } from '@/lib/format';

export const FILTER_VARIANTS = [
  'text',
  'number',
  'range',
  'date',
  'dateRange',
  'boolean',
  'select',
  'multiSelect',
] as const;

export const FILTER_OPERATORS = {
  iLike: 'ilike',
  notILike: 'not.ilike',
  // Patched in (not in the registry): the API's text operators `startsWith`, `endsWith`.
  startsWith: 'starts',
  endsWith: 'ends',
  eq: 'eq',
  ne: 'neq',
  inArray: 'in',
  notInArray: 'not.in',
  isEmpty: 'is.empty',
  isNotEmpty: 'not.is.empty',
  lt: 'lt',
  lte: 'lte',
  gt: 'gt',
  gte: 'gte',
  isBetween: 'between',
  isRelativeToToday: 'rel',
} as const;

export const JOIN_OPERATORS = ['and', 'or'] as const;

export const SORT_ORDERS = [
  { label: 'Asc', value: 'asc' },
  { label: 'Desc', value: 'desc' },
] as const;

const TEXT_OPERATORS = [
  { label: 'Contains', value: 'iLike' },
  { label: 'Does not contain', value: 'notILike' },
  { label: 'Is', value: 'eq' },
  { label: 'Is not', value: 'ne' },
  // Patched in, after `Is` so a field without `contains` still defaults to it.
  { label: 'Starts with', value: 'startsWith' },
  { label: 'Ends with', value: 'endsWith' },
  { label: 'Is empty', value: 'isEmpty' },
  { label: 'Is not empty', value: 'isNotEmpty' },
] satisfies FilterOperatorOption[];

const NUMERIC_OPERATORS = [
  { label: 'Is', value: 'eq' },
  { label: 'Is not', value: 'ne' },
  { label: 'Is less than', value: 'lt' },
  { label: 'Is less than or equal to', value: 'lte' },
  { label: 'Is greater than', value: 'gt' },
  { label: 'Is greater than or equal to', value: 'gte' },
  { label: 'Is between', value: 'isBetween' },
  { label: 'Is empty', value: 'isEmpty' },
  { label: 'Is not empty', value: 'isNotEmpty' },
] satisfies FilterOperatorOption[];

const DATE_OPERATORS = [
  { label: 'Is', value: 'eq' },
  { label: 'Is not', value: 'ne' },
  { label: 'Is before', value: 'lt' },
  { label: 'Is after', value: 'gt' },
  { label: 'Is on or before', value: 'lte' },
  { label: 'Is on or after', value: 'gte' },
  { label: 'Is between', value: 'isBetween' },
  { label: 'Is relative to today', value: 'isRelativeToToday' },
  { label: 'Is empty', value: 'isEmpty' },
  { label: 'Is not empty', value: 'isNotEmpty' },
] satisfies FilterOperatorOption[];

const SELECT_OPERATORS = [
  { label: 'Is', value: 'eq' },
  { label: 'Is not', value: 'ne' },
  { label: 'Is empty', value: 'isEmpty' },
  { label: 'Is not empty', value: 'isNotEmpty' },
] satisfies FilterOperatorOption[];

const MULTI_SELECT_OPERATORS = [
  { label: 'Has any of', value: 'inArray' },
  { label: 'Has none of', value: 'notInArray' },
  { label: 'Is empty', value: 'isEmpty' },
  { label: 'Is not empty', value: 'isNotEmpty' },
] satisfies FilterOperatorOption[];

const BOOLEAN_OPERATORS = [
  { label: 'Is', value: 'eq' },
  { label: 'Is not', value: 'ne' },
] satisfies FilterOperatorOption[];

const MULTI_VALUE_FILTER_VARIANTS: FilterVariant[] = [
  'select',
  'multiSelect',
  'range',
  'dateRange',
];

const FILTER_OPERATORS_BY_VARIANT: Record<
  FilterVariant,
  FilterOperatorOption[]
> = {
  text: TEXT_OPERATORS,
  number: NUMERIC_OPERATORS,
  range: NUMERIC_OPERATORS,
  date: DATE_OPERATORS,
  dateRange: DATE_OPERATORS,
  boolean: BOOLEAN_OPERATORS,
  select: SELECT_OPERATORS,
  multiSelect: MULTI_SELECT_OPERATORS,
};

function getColumnVar(columnId: string, property: 'size' | 'offset') {
  const name = columnId.replace(
    /[^a-zA-Z0-9-]/g,
    (char) => `_${char.codePointAt(0)?.toString(16)}_`,
  );
  return `--column-${name}-${property}`;
}

export function getAriaSort(
  sorting: SortingState,
  columnId: string,
): React.AriaAttributes['aria-sort'] {
  const sort = sorting[0];
  if (sort?.id !== columnId) return undefined;
  return sort.desc ? 'descending' : 'ascending';
}

export function getVisibleSelectedRows<TData extends RowData>(
  table: Table<DataTableFeatures, TData>,
) {
  return table.getRowModel().rows.filter((row) => row.getIsSelected());
}

export function getColumnPinningStyle<TData extends RowData>(
  column: Column<DataTableFeatures, TData>,
): React.CSSProperties {
  const isPinned = column.getIsPinned();

  return {
    insetInlineStart:
      isPinned === 'start'
        ? `var(${getColumnVar(column.id, 'offset')})`
        : undefined,
    insetInlineEnd:
      isPinned === 'end'
        ? `var(${getColumnVar(column.id, 'offset')})`
        : undefined,
    opacity: isPinned ? 0.97 : 1,
    position: isPinned ? 'sticky' : 'relative',
    width: `var(${getColumnVar(column.id, 'size')})`,
    zIndex: isPinned ? 20 : undefined,
  };
}

export function getColumnSizingStyle<TData extends RowData>(
  table: Table<DataTableFeatures, TData>,
): React.CSSProperties {
  const style: Record<string, string> = {
    minWidth: `${table.getTotalSize()}px`,
  };

  for (const header of table.getFlatHeaders()) {
    style[getColumnVar(header.column.id, 'size')] = `${header.getSize()}px`;
  }

  for (const { column } of table.getLeafHeaders()) {
    const isPinned = column.getIsPinned();
    if (!isPinned) continue;

    const offset =
      isPinned === 'start' ? column.getStart('start') : column.getAfter('end');
    style[getColumnVar(column.id, 'offset')] = `${offset}px`;
  }

  return style;
}

// `allowed` is patched in (see DataTableColumnMeta.operators): the column's
// own operators, which the server lists, narrow the variant's.
export function getFilterOperators(
  filterVariant: FilterVariant,
  allowed?: FilterOperator[],
) {
  const operators = FILTER_OPERATORS_BY_VARIANT[filterVariant] ?? [];
  return allowed
    ? operators.filter((operator) => allowed.includes(operator.value))
    : operators;
}

export function getDefaultFilterOperator(
  filterVariant: FilterVariant,
  allowed?: FilterOperator[],
) {
  const operators = getFilterOperators(filterVariant, allowed);

  return operators[0]?.value ?? (filterVariant === 'text' ? 'iLike' : 'eq');
}

export function getIsEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;

  return (
    target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

export function getIsValuelessOperator(operator: FilterOperator) {
  return operator === 'isEmpty' || operator === 'isNotEmpty';
}

export function coerceFilterValue(
  operator: FilterOperator,
  value: string | string[],
) {
  if (getIsValuelessOperator(operator)) return '';

  if (operator === 'inArray' || operator === 'notInArray') {
    if (Array.isArray(value)) return value;
    return value ? [value] : [];
  }

  if (operator === 'isBetween') {
    return Array.isArray(value) ? value : [value, ''];
  }

  if (Array.isArray(value)) return value.find((item) => item !== '') ?? '';

  return value;
}

export function getDefaultFilter<TData extends RowData>(
  column: Column<DataTableFeatures, TData>,
) {
  const variant = column.columnDef.meta?.variant ?? 'text';

  return {
    id: column.id,
    variant,
    operator: getDefaultFilterOperator(
      variant,
      column.columnDef.meta?.operators,
    ),
    value: '',
  };
}

export function getSelectFilterValue(filter: ColumnFilterItem) {
  if (filter.variant === 'multiSelect') {
    return Array.isArray(filter.value) ? filter.value : [];
  }

  return typeof filter.value === 'string' ? filter.value : undefined;
}

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseFilterDate(value: unknown): Date | undefined {
  if (value instanceof Date) return getValidDate(value);
  if (typeof value === 'number') return getValidDate(new Date(value));
  if (typeof value !== 'string' || value.trim() === '') return undefined;

  const text = value.trim();
  const match = CALENDAR_DATE_PATTERN.exec(text);
  if (match) {
    const [, year, month, day] = match.map(Number);
    if (year === undefined || month === undefined || day === undefined) {
      return undefined;
    }
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year &&
      date.getMonth() === month - 1 &&
      date.getDate() === day
      ? date
      : undefined;
  }

  const numeric = Number(text);
  return getValidDate(new Date(Number.isNaN(numeric) ? text : numeric));
}

export function formatFilterDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function getValidDate(date: Date) {
  return Number.isNaN(date.getTime()) ? undefined : date;
}

// A filter's date is a day of this zone (`YYYY-MM-DD`), or the instant a day
// of another zone starts at (a saved view from there), kept exact.
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T/;

export function isDayStart(date: Date) {
  return (
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() ===
    date.getTime()
  );
}

/** Calendar days later (never +24 h), at the same time of day. */
export function shiftDay(date: Date, days: number) {
  if (isDayStart(date)) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  }
  const shifted = new Date(date);
  shifted.setDate(shifted.getDate() + days);
  return shifted;
}

/** The filter's value for a day that starts at `date`. */
export function filterDay(date: Date) {
  return isDayStart(date) ? formatFilterDate(date) : date.toISOString();
}

export function isFilterInstant(value: unknown) {
  return typeof value === 'string' && INSTANT_PATTERN.test(value);
}

function stringifyFilterDate(value: unknown) {
  const date = parseFilterDate(value);
  if (!date) return '';
  return isFilterInstant(value) ? filterDay(date) : formatFilterDate(date);
}

export function getIsDateVariant(variant: FilterVariant) {
  return variant === 'date' || variant === 'dateRange';
}

function getFilterValueStringifier(
  variant: FilterVariant,
  operator: FilterOperator,
) {
  return getIsDateVariant(variant) && operator !== 'isRelativeToToday'
    ? stringifyFilterDate
    : stringifyFilterValue;
}

export function getFilterDateValue(date: Date | undefined) {
  return date ? formatFilterDate(date) : '';
}

/** A range's start and end, each in its place: either may be left out. */
export function getFilterDateRange(value: ColumnFilterItem['value']) {
  const [from, to] = Array.isArray(value) ? value : [value];
  return [parseFilterDate(from), parseFilterDate(to)] as const;
}

export function getDateFilterLabel(filter: ColumnFilterItem, t: TFunction) {
  const [startDate, endDate] = getFilterDateRange(filter.value);
  const only = startDate ?? endDate;
  if (!only) return undefined;

  const label = (date: Date) =>
    formatDate(date, {
      month: 'short',
      ...(!isDayStart(date) && { hour: 'numeric', minute: '2-digit' }),
    });
  if (filter.operator !== 'isBetween') return label(only);
  if (!endDate) return t('list.table.dateFrom', { date: label(only) });
  if (!startDate) return t('list.table.dateUntil', { date: label(only) });
  return startDate.toDateString() === endDate.toDateString()
    ? label(startDate)
    : `${label(startDate)} - ${label(endDate)}`;
}

export function stringifyFilterValue(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value as string | number | boolean | bigint);
}

export function getIsMultiValueVariant(variant: FilterVariant) {
  return MULTI_VALUE_FILTER_VARIANTS.includes(variant);
}

export function getPlainFilterOperator(variant: FilterVariant): FilterOperator {
  if (variant === 'select' || variant === 'multiSelect') return 'inArray';
  if (variant === 'range' || variant === 'dateRange') return 'isBetween';
  return getDefaultFilterOperator(variant);
}

export function getIsPlainFilter(filter: ColumnFilterItem) {
  return (
    filter.operator === getPlainFilterOperator(filter.variant) &&
    Array.isArray(filter.value) === getIsMultiValueVariant(filter.variant)
  );
}

export function getPlainFilterId(columnId: string) {
  return `${columnId}-filter`;
}

export function createPlainFilter<TColumnId extends string>(
  id: TColumnId,
  variant: FilterVariant,
  value: unknown,
): ColumnFilterItem<TColumnId> | null {
  if (value === undefined || value === null || value === '') return null;

  const operator = getPlainFilterOperator(variant);
  const filterId = getPlainFilterId(id);
  const stringify = getFilterValueStringifier(variant, operator);

  if (getIsMultiValueVariant(variant)) {
    const values = (Array.isArray(value) ? value : [value]).map(stringify);
    if (values.every((item) => item === '')) return null;
    return { id, variant, operator, value: values, filterId };
  }

  if (Array.isArray(value)) return null;

  return { id, variant, operator, value: stringify(value), filterId };
}

export function normalizeColumnFilter(
  filter: ColumnFilter,
  variant: FilterVariant,
): ColumnFilterItem {
  const filterId = filter.filterId ?? getPlainFilterId(filter.id);

  if (filter.operator) {
    const filterVariant = filter.variant ?? variant;
    const stringify = getFilterValueStringifier(filterVariant, filter.operator);

    return {
      id: filter.id,
      variant: filterVariant,
      operator: filter.operator,
      value: Array.isArray(filter.value)
        ? filter.value.map(stringify)
        : stringify(filter.value),
      filterId,
    };
  }

  const item = createPlainFilter(filter.id, variant, filter.value);
  if (item) return { ...item, filterId };

  return {
    id: filter.id,
    variant,
    operator: getPlainFilterOperator(variant),
    value: getIsMultiValueVariant(variant) ? [] : '',
    filterId,
  };
}

export function getPlainFilterValue(filter: ColumnFilterItem): unknown {
  const { variant, value } = filter;

  if (variant === 'select' || variant === 'multiSelect') {
    return Array.isArray(value) ? value : [value];
  }

  if (variant === 'range') {
    return Array.isArray(value)
      ? value.map((item) => (item === '' ? undefined : Number(item)))
      : value;
  }

  if (getIsDateVariant(variant)) {
    return Array.isArray(value)
      ? value.map((item) => parseFilterDate(item)?.getTime())
      : parseFilterDate(value)?.getTime();
  }

  return value;
}

export function getIsActiveFilter(filter: ColumnFilterItem) {
  return (
    getIsValuelessOperator(filter.operator) ||
    (Array.isArray(filter.value)
      ? filter.value.some((value) => value !== '')
      : filter.value !== '' &&
        filter.value !== null &&
        filter.value !== undefined)
  );
}

export function getActiveFilters<TFilterItem extends ColumnFilterItem>(
  filters: TFilterItem[],
): TFilterItem[] {
  return filters.filter(getIsActiveFilter);
}
