import { isApiError } from '@nestjs-monorepo/api-client';
import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Button, buttonVariants } from '@nestjs-monorepo/ui/components/button';
import { Progress } from '@nestjs-monorepo/ui/components/progress';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@nestjs-monorepo/ui/components/table';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlertIcon, DownloadIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLivePoll, useRealtimeEvent, withProgress } from '@/lib/realtime';
import { useIsPast } from '@/lib/use-is-past';
import { parseRowErrors } from './csv';
import {
  cancelTransfer,
  isOpen,
  POLL,
  transferQuery,
  type Transfer,
} from './api';

/** The report shows this many refused rows; the CSV has all of them. */
const SHOWN_ERRORS = 100;

/**
 * One transfer on screen: the worker's progress, then the file to download
 * (an export) or the counts and the refused rows (an import). Its end comes
 * as a realtime event (`data.export-ready`, `data.import-finished`,
 * `data.failed`) for this id and its progress as `data.progress`; the job is
 * polled every second only when there is no connected socket (useLivePoll).
 */
export function TransferStatus(props: { id: string }) {
  const { t } = useTranslation('transfer');
  const queryClient = useQueryClient();
  const poll = useLivePoll(POLL);
  const query = useQuery({
    ...transferQuery(props.id, (status) =>
      poll.interval([{ id: props.id, status }]),
    ),
    meta: { errorToast: false },
  });
  const ended = (event: { id: string }) => {
    if (event.id !== props.id) {
      return;
    }
    poll.push(props.id);
    void queryClient.invalidateQueries({
      queryKey: transferQuery(props.id).queryKey,
    });
  };
  useRealtimeEvent('data.export-ready', ended);
  useRealtimeEvent('data.import-finished', ended);
  useRealtimeEvent('data.failed', ended);
  useRealtimeEvent('data.progress', (event) => {
    if (event.id !== props.id) {
      return;
    }
    queryClient.setQueryData(
      transferQuery(props.id).queryKey,
      (job) =>
        job &&
        withProgress(job, {
          processed: event.processed,
          imported: event.imported,
          failed: event.failed,
        }),
    );
  });

  if (query.isPending) {
    return <Skeleton className="h-10 w-full" aria-busy />;
  }
  if (query.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {isApiError(query.error) && query.error.status === 404
          ? t('status.notFound')
          : t('status.error')}
      </p>
    );
  }
  return <TransferView transfer={query.data} cancellable />;
}

/**
 * A transfer as the API tells it, with no request of its own: the progress,
 * then the file to download (an export) or the counts and the refused rows
 * (an import). A list's item is one (it carries the same fields), and so is
 * the answer of the single route. Once `expiresAt` has passed the links are
 * not offered: the API no longer gives them. `cancellable`: one that waits or
 * runs has a button to cancel it (an account export has none).
 */
export function TransferView(props: {
  transfer: Transfer;
  cancellable?: boolean;
}) {
  const { t } = useTranslation('transfer');
  const { transfer } = props;
  // The API stops giving the links after `expiresAt`; a page left open past
  // it drops them when its time comes.
  const expired = useIsPast(transfer.expiresAt);

  if (transfer.status === 'failed') {
    return (
      <Alert variant="destructive" role="alert">
        <CircleAlertIcon />
        <AlertDescription>
          {transfer.error ?? t('status.failed')}
        </AlertDescription>
      </Alert>
    );
  }
  if (isOpen(transfer)) {
    const processed = transfer.progress.processed ?? 0;
    return (
      <div className="flex items-center gap-3">
        <Progress
          value={null}
          aria-label={t('status.progressLabel')}
          className="flex-1 flex-col"
        >
          <p role="status" className="text-sm text-muted-foreground">
            {transfer.status === 'queued'
              ? t('status.queued')
              : t('status.running', { count: processed })}
          </p>
        </Progress>
        {props.cancellable && <CancelButton id={transfer.id} />}
      </div>
    );
  }
  if (transfer.status === 'cancelled' || expired) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t(expired ? 'status.expired' : 'status.cancelled')}
      </p>
    );
  }
  return transfer.kind === 'export' ? (
    <ExportDone transfer={transfer} />
  ) : (
    <ImportReport transfer={transfer} />
  );
}

/** Busy until the transfer has ended: a running one ends at its worker's next batch, as its event or the poll tells. */
function CancelButton(props: { id: string }) {
  const { t } = useTranslation('transfer');
  const queryClient = useQueryClient();
  const cancel = useMutation({
    mutationFn: () => cancelTransfer(props.id),
    onSuccess: (transfer) => {
      queryClient.setQueryData(transferQuery(props.id).queryKey, transfer);
      void queryClient.invalidateQueries({ queryKey: ['data', 'transfers'] });
    },
  });
  const busy = cancel.isPending || cancel.isSuccess;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={() => cancel.mutate()}
    >
      {busy && <Spinner />}
      {t('status.cancel')}
    </Button>
  );
}

function ExportDone(props: { transfer: Transfer }) {
  const { t } = useTranslation('transfer');
  const { result } = props.transfer;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p role="status" className="text-sm">
        {t('export.done', { count: result?.rows ?? 0 })}
      </p>
      {result?.url && (
        // A signed link (30 minutes) that names the file itself.
        <a
          href={result.url}
          download
          className={buttonVariants({ variant: 'default', size: 'sm' })}
        >
          <DownloadIcon />
          {t('export.download', { format: props.transfer.format })}
        </a>
      )}
    </div>
  );
}

function ImportReport(props: { transfer: Transfer }) {
  const { t } = useTranslation('transfer');
  const { result } = props.transfer;
  const stopped = result?.stopped;
  const children = result?.childrenImported ?? 0;
  const hasChildren = children > 0;
  const counts = {
    rows: result?.rows ?? 0,
    created: result?.created ?? 0,
    updated: result?.updated ?? 0,
    children,
    // The row it stopped at is one of the API's failed ones: told apart here.
    failed: (result?.failed ?? 0) - (stopped ? 1 : 0),
  };
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="text-sm font-medium">
        {result?.dryRun
          ? t(
              hasChildren ? 'import.checkedWithChildren' : 'import.checked',
              counts,
            )
          : t(
              hasChildren ? 'import.importedWithChildren' : 'import.imported',
              counts,
            )}
      </p>
      {stopped && (
        <Alert variant="destructive" role="alert">
          <CircleAlertIcon />
          <AlertDescription>{t('import.stopped', stopped)}</AlertDescription>
        </Alert>
      )}
      {result?.errorsUrl && (
        <RowErrors url={result.errorsUrl} id={props.transfer.id} />
      )}
    </div>
  );
}

/**
 * The refused rows: row, field, message. The report is a file in storage
 * behind a signed link; reading it here needs the storage to allow this
 * origin (CORS), else only the download link is shown.
 */
function RowErrors(props: { url: string; id: string }) {
  const { t } = useTranslation('transfer');
  const query = useQuery({
    queryKey: ['data', 'transfer', props.id, 'errors'],
    queryFn: async () => {
      const response = await fetch(props.url);
      if (!response.ok) throw new Error(String(response.status));
      return parseRowErrors(await response.text());
    },
    retry: false,
    meta: { errorToast: false },
  });
  const rows = query.data ?? [];
  return (
    <div className="flex flex-col gap-2">
      {query.isPending && <Skeleton className="h-16 w-full" aria-busy />}
      {rows.length > 0 && (
        <div className="overflow-hidden rounded-md border">
          <Table aria-label={t('import.errorsTitle')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('import.row')}</TableHead>
                <TableHead>{t('import.field')}</TableHead>
                <TableHead>{t('import.message')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.slice(0, SHOWN_ERRORS).map((error, index) => (
                <TableRow key={`${error.row}-${error.field}-${index}`}>
                  <TableCell className="tabular-nums">{error.row}</TableCell>
                  <TableCell>{error.field}</TableCell>
                  <TableCell>{error.message}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {rows.length > SHOWN_ERRORS && (
        <p className="text-xs text-muted-foreground">
          {t('import.moreErrors', { count: rows.length - SHOWN_ERRORS })}
        </p>
      )}
      <a
        href={props.url}
        download
        className={buttonVariants({
          variant: 'outline',
          size: 'sm',
          className: 'self-start',
        })}
      >
        <DownloadIcon />
        {t('import.downloadErrors')}
      </a>
    </div>
  );
}
