import { Badge } from '@nestjs-monorepo/ui/components/badge';
import { FieldGroup } from '@nestjs-monorepo/ui/components/field';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import {
  Timeline,
  TimelineConnector,
  TimelineContent,
  TimelineDescription,
  TimelineDot,
  TimelineHeader,
  TimelineItem,
  TimelineTime,
  TimelineTitle,
} from '@nestjs-monorepo/ui/components/timeline';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LoadMore } from '@/components/load-more';
import { RelativeTime } from '@/features/notifications/relative-time';
import { useDateTimeFormat } from '@/lib/date-time';
import { applyFieldErrors, errorMessage } from '@/lib/errors';
import { FormAlert, useAppForm } from '@/lib/form';
import { z } from '@/lib/zod';
import {
  addJournalEntry,
  journalKeys,
  listJournal,
  type JournalEntry,
} from './api';

/** The API's limits (apps/api/src/modules/journal/journal.schemas.ts). */
const KIND = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_KIND = 50;
const MAX_TEXT = 4_000;

function EntryForm(props: {
  onAdd: (body: { kind: string; text: string }) => Promise<unknown>;
}) {
  const { t } = useTranslation('journal');
  const [error, setError] = useState<string>();
  const form = useAppForm({
    defaultValues: { kind: 'note', text: '' },
    validators: {
      onSubmit: z.object({
        kind: z
          .string()
          .max(MAX_KIND, t('kindInvalid'))
          .regex(KIND, t('kindInvalid')),
        text: z
          .string()
          .trim()
          .min(1, t('textRequired'))
          .max(MAX_TEXT, t('textTooLong')),
      }),
    },
    onSubmit: async ({ value }) => {
      setError(undefined);
      try {
        await props.onAdd({ kind: value.kind, text: value.text.trim() });
        // The kind stays: the next entry is often of the same one.
        form.resetField('text');
      } catch (caught) {
        if (!applyFieldErrors(form, caught)) {
          setError(errorMessage(caught));
        }
      }
    },
  });
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldGroup>
        <FormAlert message={error} />
        <form.AppField name="kind">
          {(field) => <field.TextField label={t('kind')} autoComplete="off" />}
        </form.AppField>
        <form.AppField name="text">
          {(field) => (
            <field.TextAreaField
              label={t('text')}
              description={t('hint')}
              rows={3}
            />
          )}
        </form.AppField>
        <form.AppForm>
          <form.SubmitButton className="self-end">{t('add')}</form.SubmitButton>
        </form.AppForm>
      </FieldGroup>
    </form>
  );
}

function Entry({ entry }: { entry: JournalEntry }) {
  const { t } = useTranslation('journal');
  const date = useDateTimeFormat();
  const who =
    entry.authorName ??
    (/^(client|system):/.test(entry.author)
      ? t('common:actors.system')
      : t('common:actors.someone'));
  const data = Object.entries(entry.data ?? {});
  return (
    <TimelineItem>
      <TimelineDot />
      <TimelineConnector />
      <TimelineContent className="min-w-0">
        <TimelineHeader>
          <TimelineTitle>
            <Badge variant="secondary">{entry.kind}</Badge>
          </TimelineTitle>
          <TimelineTime dateTime={entry.at} title={date(entry.at)}>
            <RelativeTime value={entry.at} />
          </TimelineTime>
        </TimelineHeader>
        {entry.text !== null && (
          <p className="text-sm break-words whitespace-pre-wrap">
            {entry.text}
          </p>
        )}
        {data.length > 0 && (
          <ul className="text-xs break-words">
            {data.map(([key, value]) => (
              <li key={key}>
                {key}:{' '}
                {typeof value === 'string' ? value : JSON.stringify(value)}
              </li>
            ))}
          </ul>
        )}
        <TimelineDescription>{t('by', { name: who })}</TimelineDescription>
      </TimelineContent>
    </TimelineItem>
  );
}

/**
 * What happened to the record (newest first) as a timeline, a page at a time.
 * With `canWrite`, a form adds an entry; none is ever edited or deleted.
 */
export function JournalPanel(props: {
  base: string;
  id: string;
  canWrite: boolean;
}) {
  const { t } = useTranslation('journal');
  const queryClient = useQueryClient();
  const key = journalKeys(props.base, props.id);
  const query = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) => listJournal(props.base, props.id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const entries = query.data?.pages.flatMap((page) => page.items);

  return (
    <div className="flex flex-col gap-4">
      {props.canWrite && (
        <EntryForm
          onAdd={async (body) => {
            await addJournalEntry(props.base, props.id, body);
            // From the first page again, not every page loaded so far.
            void queryClient.resetQueries({ queryKey: key });
          }}
        />
      )}
      {query.isPending ? (
        <Skeleton className="h-24 w-full" aria-busy />
      ) : !entries ? (
        <p role="alert" className="text-sm text-destructive">
          {t('error')}
        </p>
      ) : entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <Timeline orientation="vertical" aria-label={t('title')}>
          {entries.map((entry) => (
            <Entry key={entry.id} entry={entry} />
          ))}
        </Timeline>
      )}
      <LoadMore list={query} />
    </div>
  );
}
