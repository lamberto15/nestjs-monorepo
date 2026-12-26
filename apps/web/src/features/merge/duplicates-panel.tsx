import { isApiError } from '@nestjs-monorepo/api-client';
import { Button } from '@nestjs-monorepo/ui/components/button';
import { Checkbox } from '@nestjs-monorepo/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@nestjs-monorepo/ui/components/dialog';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { errorMessage } from '@/lib/errors';
import { useInvalidateRecords } from '@/lib/records';
import {
  duplicateKeys,
  type Duplicate,
  listDuplicates,
  mergeRecord,
  previewMerge,
} from './api';
import { panelKeys } from '@/components/records/panels/api';

/** A value as a cell shows it. */
const shown = (value: unknown) =>
  value === null || value === undefined || value === ''
    ? '—'
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);

/** What a duplicate is called: the values it matched by. */
export const nameOf = (duplicate: Duplicate) =>
  duplicate.matched[0]
    ?.map((field) => shown(duplicate.record[field]))
    .join(' · ') ?? duplicate.id;

/**
 * The record's likely duplicates (the `merge` capability:
 * apps/api/src/modules/merge/README.md), as the API finds them among those the
 * user may read, and with `canMerge` a merge of one into this record: a preview
 * of the fields the user may choose (each kept from this record unless ticked)
 * and what moves, then the merge, which sends the duplicate to the recycle bin.
 */
export function DuplicatesPanel(props: {
  base: string;
  id: string;
  listPath: string;
  canMerge: boolean;
}) {
  const { t } = useTranslation('merge');
  const [merging, setMerging] = useState<Duplicate | null>(null);
  const duplicates = useQuery({
    queryKey: duplicateKeys(props.base, props.id),
    queryFn: () => listDuplicates(props.base, props.id),
  });

  if (duplicates.isPending) {
    return <Skeleton className="h-16 w-full" aria-busy />;
  }
  if (duplicates.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {t('error')}
      </p>
    );
  }
  if (duplicates.data.items.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('empty')}</p>;
  }
  return (
    <>
      <ul className="flex flex-col divide-y rounded-md border">
        {duplicates.data.items.map((duplicate) => (
          <li
            key={duplicate.id}
            className="flex items-center justify-between gap-2 p-2 text-sm"
          >
            <span>
              {nameOf(duplicate)}
              <span className="ms-2 text-muted-foreground">
                {t('matched', {
                  fields: duplicate.matched
                    .map((rule) => rule.join(' + '))
                    .join(', '),
                })}
              </span>
            </span>
            {props.canMerge && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setMerging(duplicate)}
              >
                {t('merge')}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {merging && (
        <MergeDialog
          {...props}
          duplicate={merging}
          onClose={() => setMerging(null)}
        />
      )}
    </>
  );
}

function MergeDialog(props: {
  base: string;
  id: string;
  listPath: string;
  duplicate: Duplicate;
  onClose: () => void;
}) {
  const { t } = useTranslation('merge');
  const queryClient = useQueryClient();
  const invalidate = useInvalidateRecords(props.listPath);
  // The fields that take the duplicate's value; every other keeps this record's.
  const [taken, setTaken] = useState<string[]>([]);
  const body = {
    duplicateId: props.duplicate.id,
    fields: Object.fromEntries(
      taken.map((field) => [field, 'duplicate' as const]),
    ),
  };
  const preview = useQuery({
    queryKey: [
      ...duplicateKeys(props.base, props.id),
      'preview',
      props.duplicate.id,
    ],
    queryFn: () => previewMerge(props.base, props.id, body),
    // The dialog says it, as it says why the merge was refused.
    meta: { errorToast: false },
  });
  const merge = useMutation({
    mutationFn: () => mergeRecord(props.base, props.id, body),
    onSuccess: async () => {
      toast.success(t('merged'));
      props.onClose();
      await queryClient.invalidateQueries({
        queryKey: panelKeys.all(props.base, props.id),
      });
      await invalidate();
    },
    meta: { errorToast: false },
  });
  /** Why the merge was refused: a chosen value's own errors, by its label, else the API's detail. */
  const refusal = (error: unknown) =>
    isApiError(error) && error.errors?.length
      ? error.errors
          .map(({ path, message }) => {
            const field = preview.data?.fields.find((f) => f.name === path);
            return `${field?.label ?? path}: ${message}`;
          })
          .join('\n')
      : errorMessage(error);
  const differing = preview.data?.fields.filter((field) => field.differs) ?? [];
  const moves = preview.data?.moves;

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>
            {t('description', { name: nameOf(props.duplicate) })}
          </DialogDescription>
        </DialogHeader>
        {preview.isPending ? (
          <Skeleton className="h-24 w-full" aria-busy />
        ) : preview.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {errorMessage(preview.error)}
          </p>
        ) : (
          <div className="flex flex-col gap-3 text-sm">
            {differing.length === 0 ? (
              <p className="text-muted-foreground">{t('same')}</p>
            ) : (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 font-medium">{t('choose')}</legend>
                {differing.map((field) => (
                  <label key={field.name} className="flex items-start gap-2">
                    <Checkbox
                      checked={taken.includes(field.name)}
                      onCheckedChange={(checked) =>
                        setTaken((fields) =>
                          checked
                            ? [...fields, field.name]
                            : fields.filter((name) => name !== field.name),
                        )
                      }
                    />
                    <span>
                      {t('take', {
                        field: field.label ?? field.name,
                        value: shown(field.duplicate),
                        current: shown(field.survivor),
                      })}
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {moves && (
              <p className="text-muted-foreground">
                {t('moves', {
                  references: moves.references.reduce(
                    (sum, reference) => sum + reference.count,
                    0,
                  ),
                })}
              </p>
            )}
          </div>
        )}
        {merge.isError && (
          <p
            role="alert"
            className="text-sm whitespace-pre-line text-destructive"
          >
            {refusal(merge.error)}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            {t('records:cancel')}
          </Button>
          <Button
            disabled={!preview.isSuccess || merge.isPending}
            onClick={() => merge.mutate()}
          >
            {merge.isPending && <Spinner />}
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
