import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@nestjs-monorepo/ui/components/dialog';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@nestjs-monorepo/ui/components/table';
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PersonName, RecordName, UnitName } from '@/components/person-name';
import { recordLinkOf } from '@/features/watching/record-links';
import { useMe } from '@/lib/features';
import { useTimeZone } from '@/lib/date-time';
import { formatTotal } from '@/lib/format';
import { customValue, fieldLabel } from '@/lib/list-columns';
import { type ListDescription, useListDescription } from '@/lib/list-query';
import { isRecordRef } from '@/lib/list-refs';
import { personNameQuery, unitNameQuery, useNames } from '@/lib/people';
import { recordNameQuery } from '@/lib/record-names';
import { recordKeys, useRecordCan } from '@/lib/records';
import { type RecordForm, recordFormOf } from '../record-forms';
import { recordName } from '../record-picker';
import { listRelated, panelKeys, RELATED_LIMIT } from './api';

type Related = ListDescription['related'][number];
type Row = Record<string, unknown>;

/** What every record has, which a child table does not repeat. */
const COMMON = new Set([
  'id',
  'ownerId',
  'unitId',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'deletedBy',
  'custom',
]);

/**
 * The records that refer to this one through one relation (a `ref` field of
 * theirs: docs/adding-a-feature.md, "A child table"), as a table: newest
 * first, RELATED_LIMIT a page, read from their own list filtered by the
 * reference, so the API shows only those the user may read, and however
 * many there are. A title opens the record's page, and "Open all" their
 * list narrowed to this parent (search, sort, export), when their feature
 * registers them (`record-link.ts`). When the feature registers its form
 * (`record-form.tsx`), the table is where they are added, changed and
 * deleted, in place (the lines of an invoice): each through the record's
 * own routes and permissions.
 */
export function RelatedPanel(props: {
  base: string;
  id: string;
  related: Related;
  /** Another relation leads to the same subject: the heading names this one's field. */
  showField?: boolean;
}) {
  const { t } = useTranslation('records');
  const { path, field, title, subject } = props.related;
  const queryClient = useQueryClient();
  // The cursors of the pages shown so far: the last is this page's.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const page = useQuery({
    queryKey: [...panelKeys.related(props.base, props.id, path, field), cursor],
    queryFn: () => listRelated(path, field, props.id, cursor),
    placeholderData: keepPreviousData,
  });
  const { through } = props.related;
  // Read through this record: its description names their columns, as the
  // reader may not read their own list.
  const description = useListDescription(subject, !through);
  const form = recordFormOf(subject);
  const link = recordLinkOf(subject);
  const heading = `related-${path}-${field}`;
  const plural = link?.label ? t(link.label) : fieldLabel(subject);
  const columns = childColumns(through ?? description.data, field, title);
  const [editing, setEditing] = useState<{ id?: string } | null>(null);
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: panelKeys.related(props.base, props.id, path, field),
    });
  /** After an add or a change: from the first page, and the parent read again (its own values may follow its children's). */
  const saved = () => {
    setCursors([undefined]);
    void refresh();
    void queryClient.invalidateQueries({
      queryKey: recordKeys.detail(
        props.base.replace(/\/\{id\}$/, ''),
        props.id,
      ),
    });
  };
  const first = (cursors.length - 1) * RELATED_LIMIT;

  return (
    <section aria-labelledby={heading} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 id={heading} className="text-sm font-medium">
          {props.showField
            ? t('related.headingBy', {
                title: plural,
                field: fieldLabel(field),
              })
            : plural}
        </h3>
        <div className="flex items-center gap-2">
          {link?.list && !through && (
            <Button
              size="sm"
              variant="ghost"
              nativeButton={false}
              render={<Link to={link.list} search={{ [field]: props.id }} />}
            >
              {t('related.openAll')}
            </Button>
          )}
          {form && (
            <AddButton
              form={form}
              parent={{ subject: props.related.subject, field, id: props.id }}
              onAdd={() => setEditing({})}
            />
          )}
        </div>
      </div>
      {page.isPending ? (
        <Skeleton className="h-16 w-full" aria-busy />
      ) : page.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {t('related.error')}
        </p>
      ) : page.data.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('related.empty')}</p>
      ) : (
        <>
          <div className="overflow-x-auto rounded-md border">
            <Table aria-labelledby={heading}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('related.name')}</TableHead>
                  {columns.map((column) => (
                    <TableHead key={column.name}>{column.label}</TableHead>
                  ))}
                  {form && (
                    <TableHead>
                      <span className="sr-only">{t('related.actions')}</span>
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {page.data.items.map((item) => {
                  const id = item.id as string;
                  return (
                    <RelatedRow
                      key={id}
                      item={item}
                      title={title}
                      columns={columns}
                      path={link?.path(id)}
                      actions={
                        form &&
                        ((name) => (
                          <RowActions
                            form={form}
                            subject={subject}
                            item={item}
                            name={name}
                            onEdit={() => setEditing({ id })}
                            onDeleted={refresh}
                          />
                        ))
                      }
                    />
                  );
                })}
              </TableBody>
            </Table>
          </div>
          {(cursors.length > 1 || page.data.nextCursor) && (
            <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
              <span>
                {page.data.total == null
                  ? t('related.span', {
                      from: first + 1,
                      to: first + page.data.items.length,
                    })
                  : t('related.range', {
                      from: first + 1,
                      to: first + page.data.items.length,
                      total: formatTotal(
                        page.data.total,
                        page.data.totalCapped,
                      ),
                    })}
              </span>
              <Button
                size="icon-sm"
                variant="outline"
                aria-label={t('related.previous')}
                disabled={cursors.length === 1}
                onClick={() => setCursors((c) => c.slice(0, -1))}
              >
                <ChevronLeftIcon aria-hidden />
              </Button>
              <Button
                size="icon-sm"
                variant="outline"
                aria-label={t('related.next')}
                disabled={!page.data.nextCursor || page.isPlaceholderData}
                onClick={() =>
                  setCursors((c) => [...c, page.data.nextCursor ?? undefined])
                }
              >
                <ChevronRightIcon aria-hidden />
              </Button>
            </div>
          )}
        </>
      )}
      {form && (
        <Dialog
          open={editing !== null}
          onOpenChange={(open) => !open && setEditing(null)}
        >
          <DialogContent className="max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {editing?.id ? t('related.edit') : t('related.add')}
              </DialogTitle>
            </DialogHeader>
            {editing && (
              <form.Form
                id={editing.id}
                parent={editing.id ? undefined : { field, id: props.id }}
                onDone={(record) => {
                  setEditing(null);
                  if (record) saved();
                }}
              />
            )}
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

/** One child: its name (a link when it has a page), its fields, its actions. */
function RelatedRow(props: {
  item: Row;
  title: string | null;
  columns: Column[];
  path?: string;
  actions?: (name: string) => ReactNode;
}) {
  const { item, columns } = props;
  const name = useChildName(item, props.title, columns);
  return (
    <TableRow>
      <TableCell>
        {props.path ? (
          <Link to={props.path} className="hover:underline">
            {name}
          </Link>
        ) : (
          name
        )}
      </TableCell>
      {columns.map((column) => (
        <TableCell key={column.name} className="max-w-48 truncate">
          <Value column={column} value={item[column.name]} />
        </TableCell>
      ))}
      {props.actions && (
        <TableCell className="w-0 whitespace-nowrap">
          {props.actions(name)}
        </TableCell>
      )}
    </TableRow>
  );
}

/** A person's key, a unit's or a record's id: what the lookups take (not a job's key). */
const NAMED =
  /^(?:(?:user|client):)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * A child's own name (recordName); with none but its id (a join record: its
 * references and nothing else), the names of what it refers to, as its
 * columns show them.
 */
function useChildName(item: Row, title: string | null, columns: Column[]) {
  const own = recordName(item, title);
  const refs = new Map(
    own === item.id
      ? columns.flatMap(({ name, ref }): [string, string][] =>
          ref && typeof item[name] === 'string' ? [[item[name], ref]] : [],
        )
      : [],
  );
  const names = useNames([...refs.keys()], NAMED, (key) => {
    const ref = refs.get(key)!;
    if (ref === 'principal') return personNameQuery(key);
    if (ref === 'unit') return unitNameQuery(key);
    return recordNameQuery(ref)(key);
  });
  const known = [...refs.keys()].flatMap((key) => names.get(key) ?? []);
  return known.length > 0 ? known.join(', ') : own;
}

/** Add, for whoever may: the feature's own rule (`useCanAdd`), else the role's `<Subject>.create`. */
function AddButton(props: {
  form: RecordForm;
  parent: { subject: string; field: string; id: string };
  onAdd: () => void;
}) {
  const { t } = useTranslation('records');
  const useCanAdd = props.form.useCanAdd ?? useCanCreate;
  if (!useCanAdd(props.parent)) return null;
  return (
    <Button size="sm" variant="outline" onClick={props.onAdd}>
      <PlusIcon aria-hidden />
      {t('related.add')}
    </Button>
  );
}

function useCanCreate(parent: { subject: string }) {
  return useMe()?.can?.[`${parent.subject}.create`] === true;
}

/** No delete: a feature whose records are never deleted (a log). */
function useNoDelete() {
  return null;
}

/** A row's change and delete, when the user may (the row's `can`, else the role's). */
function RowActions(props: {
  form: RecordForm;
  subject: string;
  item: Row;
  name: string;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation('records');
  const can = useRecordCan(props.subject)(
    props.item as { can?: Record<string, boolean> },
  );
  const useDelete = props.form.useDelete ?? useNoDelete;
  const remove = useDelete({ onDeleted: props.onDeleted });
  return (
    <div className="flex justify-end gap-1">
      {can.update && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('related.editOne', { name: props.name })}
          onClick={props.onEdit}
        >
          <PencilIcon aria-hidden />
        </Button>
      )}
      {remove && can.delete && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('related.deleteOne', { name: props.name })}
          onClick={() => remove.ask({ id: props.item.id as string })}
        >
          <Trash2Icon aria-hidden />
        </Button>
      )}
      {remove?.dialog}
    </div>
  );
}

type Column = {
  name: string;
  label: string;
  type: ListDescription['fields'][number]['type'];
  ref?: string;
};

/**
 * The child's own fields a table shows: those its list may answer
 * (`select`), every one, not the reference to this parent, the title (the
 * first column), nor what every record has. A wide table scrolls sideways;
 * a long text is cut to its cell.
 */
function childColumns(
  description: Pick<ListDescription, 'fields' | 'select'> | undefined,
  parentField: string,
  title: string | null,
): Column[] {
  if (!description) return [];
  // A description without them (an older API, a test's) gives the titles only.
  const byName = new Map((description.fields ?? []).map((f) => [f.name, f]));
  return (description.select ?? [])
    .filter(
      (name) =>
        name !== parentField &&
        name !== title &&
        !COMMON.has(name) &&
        !name.startsWith('custom.'),
    )
    .flatMap((name): Column[] => {
      // A money field is listed by its currency: `amountCurrency`.
      const f = byName.get(name) ?? byName.get(`${name}Currency`);
      if (!f) return [];
      return [
        {
          name,
          label: f.label ?? fieldLabel(name),
          type: f.type,
          ...(f.ref && { ref: f.ref }),
        },
      ];
    });
}

/** A cell: a reference by name, an amount with its currency, else as a list shows it. */
function Value({ column, value }: { column: Column; value: unknown }) {
  // `list.yes` and `list.no`, as a list's own cells.
  const { t, i18n } = useTranslation('common');
  const timeZone = useTimeZone();
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && column.ref) {
    if (column.ref === 'principal') return <PersonName value={value} />;
    if (column.ref === 'unit') return <UnitName value={value} />;
    if (isRecordRef(column.ref)) {
      return <RecordName subject={column.ref} value={value} />;
    }
  }
  if (typeof value === 'object' && 'amount' in value && 'currency' in value) {
    const money = value as { amount: string; currency: string };
    return <>{`${money.amount} ${money.currency}`}</>;
  }
  return <>{customValue(value, column.type, i18n.language, t, timeZone)}</>;
}
