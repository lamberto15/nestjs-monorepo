import { Button } from '@nestjs-monorepo/ui/components/button';
import { Field, FieldLabel } from '@nestjs-monorepo/ui/components/field';
import { Input } from '@nestjs-monorepo/ui/components/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@nestjs-monorepo/ui/components/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@nestjs-monorepo/ui/components/table';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  deleteMapping,
  type EmbeddedChildMeta,
  type ImportMapping,
  mappingsQuery,
  saveMapping,
} from './api';

/** A header's choice in the select: its own name, ignored, or a column. */
const SAME = '__same';
const IGNORE = '__ignore';

/** Prefixed `<prefix>.<field>` targets eligible for multi-column mapping (only 1 non-id field of that prefix used). */
function repeatableSingleFieldTargets(
  targets: readonly (string | null)[],
  childPrefixes: ReadonlySet<string>,
): Set<string> {
  if (childPrefixes.size === 0) return new Set();
  const fieldsByPrefix = new Map<string, Set<string>>();
  for (const target of targets) {
    if (!target) continue;
    const base = target.replace(/ \([^()]+\)$/, '');
    const dot = base.indexOf('.');
    if (dot <= 0) continue;
    const prefix = base.slice(0, dot);
    if (!childPrefixes.has(prefix)) continue;
    const set = fieldsByPrefix.get(prefix) ?? new Set<string>();
    set.add(base.slice(dot + 1));
    fieldsByPrefix.set(prefix, set);
  }
  const repeatable = new Set<string>();
  for (const [prefix, fields] of fieldsByPrefix) {
    if (fields.size === 1) {
      const [only] = fields;
      if (only && only !== 'id') repeatable.add(`${prefix}.${only}`);
    }
  }
  return repeatable;
}

/**
 * The file's headers against the template's columns
 * (apps/api/src/modules/data-transfer/README.md, "Imports"): each header with a
 * sample value, renamed to a column, ignored, or kept as it is. Only what
 * differs goes in the mapping; the server checks it again against the template
 * and the caller's fields, and the dry run shows the rows as they would import.
 * Saved mappings are the tenant's, by import.
 */
export function ColumnMapping(props: {
  importer: string;
  columns: readonly string[];
  childPrefixes?: readonly EmbeddedChildMeta[];
  headers: readonly string[];
  samples: readonly string[];
  mapping: ImportMapping;
  onChange: (mapping: ImportMapping) => void;
}) {
  const { t } = useTranslation('transfer');
  const client = useQueryClient();
  const saved = useQuery({
    ...mappingsQuery(props.importer),
    meta: { errorToast: false },
  });
  const [name, setName] = useState('');
  const save = useMutation({
    mutationFn: () =>
      saveMapping(props.importer, {
        name: name.trim(),
        mapping: props.mapping,
      }),
    onSuccess: () => {
      setName('');
      toast.success(t('mapping.saved'));
      void client.invalidateQueries(mappingsQuery(props.importer));
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteMapping(props.importer, id),
    onSuccess: () =>
      void client.invalidateQueries(mappingsQuery(props.importer)),
  });

  const choiceOf = (header: string) => {
    if (!Object.hasOwn(props.mapping, header)) return SAME;
    return props.mapping[header] ?? IGNORE;
  };
  const choose = (header: string, value: string) => {
    const next = { ...props.mapping };
    if (value === SAME) delete next[header];
    else next[header] = value === IGNORE ? null : value;
    props.onChange(next);
  };
  // Two headers sent to one column: single-field child columns expand to multiple
  // child rows; any other duplicate is refused by the server, so flag it here.
  const childList = props.childPrefixes ?? [];
  const childPrefixSet = new Set(childList.map((c) => c.prefix));
  const targets = props.headers.map((header) => {
    const choice = choiceOf(header);
    return choice === SAME ? header : choice === IGNORE ? null : choice;
  });
  const repeatable = repeatableSingleFieldTargets(targets, childPrefixSet);
  const duplicates = targets.filter(
    (target, index) => target !== null && targets.indexOf(target) !== index,
  );
  const twice = new Set(
    duplicates.filter((target) => !repeatable.has(target!)),
  );
  const repeatedSingleField = new Set(
    duplicates.filter((target) => repeatable.has(target!)),
  );
  const prefixOf = (column: string) => {
    const dot = column.indexOf('.');
    return dot > 0 ? column.slice(0, dot) : '';
  };
  const items = saved.data?.items ?? [];

  return (
    <section aria-label={t('mapping.title')} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        {items.length > 0 && (
          <Field className="min-w-48 flex-1">
            <FieldLabel htmlFor="import-saved-mapping">
              {t('mapping.apply')}
            </FieldLabel>
            <Select
              items={items.map((item) => ({
                value: item.id,
                label: item.name,
              }))}
              value={null}
              onValueChange={(id) => {
                const found = items.find((item) => item.id === id);
                if (found) props.onChange({ ...found.mapping });
              }}
            >
              <SelectTrigger id="import-saved-mapping" className="w-full">
                <SelectValue placeholder={t('mapping.choose')} />
              </SelectTrigger>
              <SelectContent>
                {items.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}
        {items.map((item) => (
          <Button
            key={item.id}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => remove.mutate(item.id)}
          >
            {t('mapping.delete', { name: item.name })}
          </Button>
        ))}
      </div>

      <div className="overflow-hidden rounded-md border">
        <Table aria-label={t('mapping.title')}>
          <TableHeader>
            <TableRow>
              <TableHead>{t('mapping.header')}</TableHead>
              <TableHead>{t('mapping.sample')}</TableHead>
              <TableHead>{t('mapping.column')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {props.headers.map((header, index) => {
              const choice = choiceOf(header);
              const target = targets[index];
              return (
                <TableRow key={`${header}-${index}`}>
                  <TableCell className="font-medium">{header}</TableCell>
                  <TableCell className="max-w-40 truncate text-muted-foreground">
                    {props.samples[index] ?? ''}
                  </TableCell>
                  <TableCell>
                    <Select
                      value={choice}
                      onValueChange={(value) => choose(header, value ?? SAME)}
                    >
                      <SelectTrigger
                        aria-label={t('mapping.columnOf', { header })}
                        className="w-full"
                        aria-invalid={target !== null && twice.has(target)}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SAME}>
                          {props.columns.includes(header)
                            ? header
                            : t('mapping.asIs', { header })}
                        </SelectItem>
                        <SelectItem value={IGNORE}>
                          {t('mapping.ignore')}
                        </SelectItem>
                        {childList.length > 0 ? (
                          <>
                            <SelectSeparator />
                            <SelectGroup>
                              <SelectLabel>
                                {t('mapping.parentGroup')}
                              </SelectLabel>
                              {props.columns
                                .filter(
                                  (column) =>
                                    column !== header &&
                                    !childPrefixSet.has(prefixOf(column)),
                                )
                                .map((column) => (
                                  <SelectItem key={column} value={column}>
                                    {column}
                                  </SelectItem>
                                ))}
                            </SelectGroup>
                            {childList.map((child) => {
                              const childColumns = props.columns.filter(
                                (column) =>
                                  column !== header &&
                                  prefixOf(column) === child.prefix,
                              );
                              if (childColumns.length === 0) return null;
                              return (
                                <SelectGroup key={child.prefix}>
                                  <SelectLabel>
                                    {t('mapping.childGroup', {
                                      name: child.prefix,
                                    })}
                                  </SelectLabel>
                                  {childColumns.map((column) => (
                                    <SelectItem key={column} value={column}>
                                      {column}
                                    </SelectItem>
                                  ))}
                                </SelectGroup>
                              );
                            })}
                          </>
                        ) : (
                          props.columns
                            .filter((column) => column !== header)
                            .map((column) => (
                              <SelectItem key={column} value={column}>
                                {column}
                              </SelectItem>
                            ))
                        )}
                      </SelectContent>
                    </Select>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {repeatedSingleField.size > 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          {t('mapping.multiColumnHint', {
            columns: [...repeatedSingleField].join(', '),
          })}
        </p>
      )}
      {twice.size > 0 && (
        <p role="alert" className="text-sm text-destructive">
          {t('mapping.twice', { columns: [...twice].join(', ') })}
        </p>
      )}

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        <Field className="min-w-48 flex-1">
          <FieldLabel htmlFor="import-mapping-name">
            {t('mapping.name')}
          </FieldLabel>
          <Input
            id="import-mapping-name"
            value={name}
            maxLength={200}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Button
          type="submit"
          variant="outline"
          disabled={!name.trim() || Object.keys(props.mapping).length === 0}
        >
          {t('mapping.save')}
        </Button>
      </form>
    </section>
  );
}
